// SPDX-License-Identifier: GPL-3.0-or-later
import {checkProfile} from './lib/check-profile.mjs';
const {host, required} = checkProfile('advertising');
import assert from 'node:assert/strict';
import {mkdir, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {PNG} from 'pngjs';
import {launch, parseArgs} from './lib/browser.mjs';
import {parseTile} from '../src/tile-file.js';

const options = parseArgs(process.argv.slice(2), {
  url: 'http://127.0.0.1:8765',
  area: host.area,
  ads: host.ads,
  output: 'output/playwright/outdoor-advertising',
});
required(options, 'area');
required(options, 'ads');

const {instance} = await launch({browser: options.browser, gpu: options.gpu});
const errors = [], externalRequests = [], results = [];
const nightPower = {external: 0.26, backlit: 0.72, digital: 1.05};
try {
  const page = await instance.newPage({viewport: {width: 1280, height: 800}, deviceScaleFactor: 1});
  page.setDefaultTimeout(90000);
  page.on('pageerror', err => errors.push(err.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  const url = new URL(options.url);
  await page.route(/^https?:/, route => {
    if (new URL(route.request().url()).origin === url.origin) return route.continue();
    externalRequests.push(route.request().url());
    return route.abort();
  });
  const areaPath = `/generated/${options.area}/scene.json`;
  url.search = new URLSearchParams({scene: areaPath, survey: '0', time: '12:00', perf: '1',
    ...(options.street ? {street: '1', lon: options.lon, lat: options.lat} : {})});
  await page.goto(url.href, {waitUntil: 'domcontentloaded'});
  await page.waitForFunction(() => window.__viewer?.debug);
  await page.evaluate(() => window.__sceneReady);
  await page.addStyleTag({content: '#control-goals, pre[aria-hidden] { visibility: hidden }'});
  const reference = options.reference ? `/generated/${options.reference}/scene.json` : areaPath;
  const sceneData = await (await page.request.get(new URL(reference, url).href)).json();
  const ids = options.ads.split(',');
  const supplied = (sceneData.outdoor_advertising?.features ?? []).filter(feature => ids.includes(feature.id));
  const suppliedIds = new Set(supplied.map(feature => feature.id));
  for (const id of ids) {
    if (suppliedIds.has(id)) continue;
    for (const tile of sceneData.tiles ?? []) {
      if (!tile.counts?.outdoor_advertising) continue;
      const response = await page.request.get(new URL(tile.pack?.file[0] ?? tile.file, new URL(areaPath, url)).href);
      if (!response.ok()) throw new Error(`Could not load ${tile.file}`);
      const body = await response.body(), [, offset, length] = tile.pack?.file ?? [null, 0, body.length];
      const render = parseTile(body.subarray(offset, offset + length));
      const feature = render.outdoor_advertising?.find(feature => feature.id === id);
      if (feature) { supplied.push(feature); break; }
    }
  }
  await mkdir(options.output, {recursive: true});
  for (const id of ids) {
    const feature = supplied.find(feature => feature.id === id);
    assert.ok(feature?.properties.renderable, id + ' is a renderable sourced ad');
    const target = await page.evaluate(({point, properties, distance, angle, polar}) => {
      const {streaming} = window.__viewer.debug;
      const [x, z] = streaming.model.project(point);
      const {base_height_m: base, height_m: h, rotation_deg: direction} = properties;
      return {x, z, y: streaming.model.elevation(x, z) + base + h / 2,
        distance: distance ?? Math.max(12, h * 2.4), azimuth: Math.PI - (direction || 0) * Math.PI / 180 + angle,
        polar};
    }, {point: feature.geometry.coordinates, properties: feature.properties,
      distance: options.distance && Number(options.distance), angle: Number(options.angle ?? 0),
      polar: Number(options.polar ?? 1.41)});
    // Start the streaming request before placing the final elevation-relative camera.
    await page.evaluate(async ({x, y, z, ...camera}) => {
      const viewer = window.__viewer.camera;
      await viewer.flyTo({target: {x, y, z}, ...camera}, {instant: true});
      await viewer.settle();
    }, target);
    let at;
    for (const [label, time] of [['day', '12:00'], ['night', '22:00']]) {
      await page.evaluate(async ({id, target, time, properties}) => {
        const {camera, debug: {streaming}} = window.__viewer;
        const {x, z, ...pose} = target;
        const lift = streaming.manager.loaded().map(record => record.result.adPaving?.get(id)?.lift).find(value => value != null) ?? 0;
        const y = streaming.model.elevation(x, z) + lift + properties.base_height_m + properties.height_m / 2;
        await camera.flyTo({target: {x, y, z}, ...pose}, {instant: true});
        await streaming.advertising.ready();
        const field = document.getElementById('city-time');
        field.value = time;
        field.dispatchEvent(new Event('change'));
        await camera.settle();
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      }, {id, target, time, properties: feature.properties});
      at = await page.evaluate(({id, x, z, properties}) => {
        const {camera, debug: {scene, streaming}} = window.__viewer;
        const found = [];
        scene.traverseVisible(mesh => {
          if (!mesh.isInstancedMesh || mesh.parent?.name !== 'Outdoor advertising') return;
          for (let i = 0; i < mesh.count; i++) {
            if (mesh.userData.featureAt({instanceId: i}).id !== id) continue;
            const material = mesh.material;
            if (material.map) found.push({path: new URL(material.map.image.src).pathname,
              size: [material.map.image.width, material.map.image.height],
              emissive: material.emissiveMap ? material.emissiveIntensity : 0,
              drawEnabled: mesh.geometry.drawRange.count > 0});
          }
        });
        const lift = streaming.manager.loaded().map(record => record.result.adPaving?.get(id)?.lift).find(value => value != null) ?? 0;
        const y = streaming.model.elevation(x, z) + lift + properties.base_height_m + properties.height_m / 2;
        return {found, screen: camera.project({x, y, z})};
      }, {id, x: target.x, z: target.z, properties: feature.properties});
      assert.ok(at.found.length, `${id} drawn by a tile leaf`);
      const lighting = feature.properties.lighting;
      const expected = label === 'day' ? (lighting === 'digital' ? 0.20 : 0) : nightPower[lighting] ?? 0;
      for (const {emissive, path, drawEnabled} of at.found) {
        assert.ok(Math.abs(emissive - expected) < 0.001, `${id} emissive power at ${time}`);
        assert.ok(path.startsWith('/ad-creatives/'), `${id} uses a packaged creative`);
        assert.ok(drawEnabled, `${id} is not left with a zero draw range after tile pre-upload`);
      }
      const file = join(options.output, `${options.area}-${id}-${label}.png`);
      const {width, height, data} = PNG.sync.read(await page.locator('#viewport canvas').screenshot({path: file}));
      const px = Math.round(at.screen.x), py = Math.round(at.screen.y);
      let nonBlack = 0;
      for (let y = py - 12; y <= py + 12; y++) {
        for (let x = px - 12; x <= px + 12; x++) {
          if (x < 0 || y < 0 || x >= width || y >= height) continue;
          const i = (y * width + x) * 4;
          if (data[i] + data[i + 1] + data[i + 2] > 28) nonBlack++;
        }
      }
      results.push({id, time, file, center_non_black_pixels: nonBlack, ...at});
      if (label === 'day' || expected > 0) assert.ok(nonBlack > 312, `${id} visible output pixels at ${time}`);
    }
    await page.mouse.click(at.screen.x, at.screen.y);
    const inspection = page.locator('#inspection');
    await inspection.getByText(id, {exact: true}).waitFor({state: 'attached', timeout: 5000});
    await inspection.getByText('Source record', {exact: true}).waitFor({state: 'attached', timeout: 5000});
    results.at(-1).selection = await page.locator('#inspection').innerText();
  }
} finally {
  await instance.close();
  await mkdir(options.output, {recursive: true});
  await writeFile(join(options.output, `${options.area}.json`), JSON.stringify({externalRequests, errors, results}, null, 2));
}
assert.deepEqual(errors, []);
assert.deepEqual(externalRequests, []);
