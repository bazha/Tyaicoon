// SPDX-License-Identifier: GPL-3.0-or-later
// Tile packs on and off (harness/tile_packs.py) at the same views on the phone profile: cold load time, bytes
// downloaded and peak memory. The bundles take turns (a, b, a, b, ...), so a busy machine slows them alike.
//   node game/scripts/check-tile-packs.mjs --bundles "off=<preview url>;on=<preview url>" [--cam lon,lat,dist,heading,tilt]
//     [--tour "cam;cam"] [--runs 5] [--mbit 20] [--latency 40] [--encoding cf|zstd|br|gzip|none] [--profile low]
//     [--width 393 --height 852 --dpr 3] [--timeout 180] [--gpu metal|default|swiftshader] [--out report.json]
// Each run is a fresh browser (empty HTTP cache, new renderer process) behind the shared throttled link of
// lib/throttle.mjs. --tour then flies through more views in the same page, waiting at each until its tiles are
// built; its figures are the totals of the visit. Reported per bundle as median [min, max]:
//   ready_ms       the scene-ready mark of the first view, playable_ms the playable mark before it
//   tour_ms        the time of the flights, with --tour
//   tile_requests, tile_bytes, tile_raw_bytes   leaf render files and packs: requests, bytes on the wire, uncompressed
//   repeated       files downloaded in full more than once in this visit (the HTTP cache is on)
//   cancelled      requests the viewer dropped before they were complete, as the camera moved on
//   total_bytes    everything on the wire
//   pack_peak_bytes   the most pack bytes held at once by the download worker (tile-pack.js)
//   renderer_peak_mb  the largest resident size of a renderer process, sampled with ps every 50 ms: the page, its
//                  workers and their garbage; it stands in for a phone's memory only as a comparison
//   js_heap_mb     the page's JS heap at the end (workers not included)
import {execFile} from 'node:child_process';
import {writeFileSync} from 'node:fs';
import {loadavg} from 'node:os';
import {promisify} from 'node:util';
import {launch, parseArgs, watchConsole, withParams} from './lib/browser.mjs';
import {requestGroup, startThrottle} from './lib/throttle.mjs';

const opts = parseArgs(process.argv.slice(2), {runs: '5', mbit: '20', latency: '40', encoding: 'cf', profile: 'low',
  width: '393', height: '852', dpr: '3', timeout: '180', gpu: 'metal', browser: 'chrome'});
if (!opts.bundles) throw new Error('--bundles "name=url;name=url" is required');
const bundles = String(opts.bundles).split(';').map(item => {
  const at = item.indexOf('=');
  return {name: item.slice(0, at), url: item.slice(at + 1)};
});
const run = promisify(execFile);
const timeout = +opts.timeout * 1000;

async function sampleMemory(instance) {
  const browser = await instance.newBrowserCDPSession();
  let peakKb = 0, running = true;
  const done = (async () => {
    while (running) {
      try {
        const {processInfo} = await browser.send('SystemInfo.getProcessInfo');
        const pids = processInfo.filter(p => p.type === 'renderer').map(p => p.id);
        const {stdout} = pids.length ? await run('ps', ['-o', 'rss=', '-p', pids.join(',')]) : {stdout: ''};
        for (const line of stdout.trim().split('\n')) peakKb = Math.max(peakKb, Number(line) || 0);
      } catch { /* a renderer that has just gone */ }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  })();
  return async () => { running = false; await done; return Math.round(peakKb / 1024); };
}

async function visit(bundle) {
  const proxy = await startThrottle(bundle.url, {mbit: +opts.mbit, latencyMs: +opts.latency, encoding: opts.encoding});
  const {instance} = await launch(opts);
  const load = loadavg()[0];
  try {
    const context = await instance.newContext({viewport: {width: +opts.width, height: +opts.height},
      deviceScaleFactor: +opts.dpr, isMobile: true, hasTouch: true});
    const page = await context.newPage();
    const messages = watchConsole(page);
    const stopMemory = await sampleMemory(instance);
    await page.goto(withParams(proxy.url, {survey: '0', perf: '1', intro: '0', time: '12:00', profile: opts.profile,
      ...(opts.cam ? {cam: opts.cam} : {})}), {waitUntil: 'commit', timeout});
    await page.waitForFunction(() => performance.getEntriesByName('scene-ready', 'mark').length > 0, null, {timeout, polling: 50});
    const settled = () => page.waitForFunction(() => window.__viewer?.debug?.streaming.settled(), null, {timeout, polling: 50});
    await settled();
    const marks = await page.evaluate(() => Object.fromEntries(['playable', 'scene-ready'].map(name =>
      [name, Math.round(performance.getEntriesByName(name, 'mark')[0]?.startTime ?? -1)])));
    const started = Date.now();
    for (const cam of opts.tour ? String(opts.tour).split(';') : []) {
      await page.evaluate(async cam => {
        const [lon, lat, distance, heading = 0, tilt = 0] = cam.split(',').map(Number);
        const {camera} = window.__viewer, [x, z] = camera.projectLonLat(lon, lat);
        await camera.flyTo({target: {x, y: camera.elevation(x, z), z}, distance, azimuth: -heading * Math.PI / 180,
          polar: tilt * Math.PI / 180});
        await camera.settle();
      }, cam);
      await settled();
    }
    const tourMs = Date.now() - started;
    const wanted = await page.evaluate(() => window.__viewer.debug.streaming.manager.stats().wanted);
    let packs = null;
    for (const worker of page.workers()) packs ??= await worker.evaluate(() => self.__packs?.stats ?? null).catch(() => null);
    const cdp = await context.newCDPSession(page);
    await cdp.send('Performance.enable');
    const heap = (await cdp.send('Performance.getMetrics')).metrics.find(m => m.name === 'JSHeapUsedSize').value;
    const memory = await stopMemory();
    const tiles = proxy.requests.filter(r => ['leaf render', 'tile pack'].includes(requestGroup(r.url)));
    const whole = tiles.filter(r => r.end);
    const sum = key => tiles.reduce((total, r) => total + (r[key] ?? 0), 0);
    return {
      playable_ms: marks.playable, ready_ms: marks['scene-ready'], ...(opts.tour ? {tour_ms: tourMs} : {}), wanted_tiles: wanted,
      tile_requests: tiles.length, tile_bytes: sum('wireBytes'), tile_raw_bytes: sum('decodedBytes'),
      repeated: whole.length - new Set(whole.map(r => r.url)).size, cancelled: tiles.length - whole.length, total_bytes: proxy.bytesBefore(Infinity),
      pack_peak_bytes: packs?.peakBytes ?? 0, renderer_peak_mb: memory, js_heap_mb: Math.round(heap / 1048576),
      load_average: Math.round(load * 10) / 10, errors: messages.filter(m => /^(error|pageerror)/.test(m)),
      files: tiles.map(r => r.url.split('/').pop()),
    };
  } finally {
    await instance.close();
    await proxy.close();
  }
}

const runs = Object.fromEntries(bundles.map(({name}) => [name, []]));
for (let i = 0; i < +opts.runs; i++) {
  // Every other round goes the other way, so no bundle always follows the same one.
  for (const bundle of i % 2 ? [...bundles].reverse() : bundles) {
    const result = await visit(bundle);
    runs[bundle.name].push(result);
    process.stderr.write(`${bundle.name} ${i + 1}: ${JSON.stringify({...result, files: undefined})}\n`);
  }
}
const spread = values => {
  const sorted = [...values].sort((a, b) => a - b), mid = sorted.length >> 1;
  return {median: sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2, min: sorted[0], max: sorted.at(-1)};
};
const summary = Object.fromEntries(Object.entries(runs).map(([name, list]) => [name,
  Object.fromEntries(Object.keys(list[0]).filter(key => typeof list[0][key] === 'number').map(key => [key, spread(list.map(r => r[key]))]))]));
const report = {kind: 'tile-packs', cam: opts.cam ?? null, tour: opts.tour ?? null, profile: opts.profile, runs: +opts.runs,
  link: {mbit: +opts.mbit, latency_ms: +opts.latency, encoding: opts.encoding}, bundles, summary, visits: runs};
if (opts.out) writeFileSync(String(opts.out), `${JSON.stringify(report, null, 2)}\n`);
for (const [name, figures] of Object.entries(summary)) {
  process.stdout.write(`${name}\n${Object.entries(figures).map(([key, {median, min, max}]) => `  ${key} ${median} [${min}, ${max}]`).join('\n')}\n`);
}
// Requests cancelled on a tour leave sockets of the throttling proxy open: do not wait for them.
process.exit(Object.values(runs).flat().some(r => r.errors.length) ? 1 : 0);
