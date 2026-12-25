// SPDX-License-Identifier: GPL-3.0-or-later
import {chromium} from 'playwright-core';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import {createInterface} from 'node:readline';

const [site, output = 'output/smoke', ...options] = process.argv.slice(2);
const software = process.platform !== 'darwin' || options.includes('--software');
if (!site) throw Error('Pass the packaged site directory followed by an optional screenshot directory.');
const server = spawn('python3', ['-u','-m','http.server','0','--bind','127.0.0.1','--directory',resolve(site)],
  {stdio:['ignore','pipe','ignore']});
let browser;
try {
  const [line] = await once(createInterface({input:server.stdout}), 'line');
  const origin = 'http://127.0.0.1:'+line.match(/port (\d+)/)[1];
  browser = await chromium.launch({channel:process.env.CHROME_CHANNEL || 'chrome', headless:true,
    args:!software ? ['--enable-gpu','--use-angle=metal','--ignore-gpu-blocklist'] : ['--use-angle=swiftshader','--enable-unsafe-swiftshader']});
  const page = await browser.newPage({viewport:{width:1050,height:690},deviceScaleFactor:software ? 0.65 : 1});
  page.setDefaultTimeout(90000);
  const errors = [], loaded = [];
  page.on('pageerror', e => {console.error(e.message); errors.push(e.message);});
  page.on('console', m => {if (['warning','error'].includes(m.type())) console.log(m.text().slice(0,200));});
  page.on('response', r => r.status() >= 400 ? errors.push(r.url()) : loaded.push(r.url()));
  await page.route('**/*', route => {
    if (new URL(route.request().url()).origin===origin) return route.continue();
    errors.push(route.request().url());
    return route.abort();
  });
  await mkdir(output,{recursive:true});
  await page.exposeFunction('reportLoadStep',text=>console.log('Loading',text));
  await page.addInitScript(()=>document.addEventListener('DOMContentLoaded',()=>{
    const status=document.getElementById('scene-status-step');
    if(status) new MutationObserver(()=>window.reportLoadStep(status.textContent)).observe(status,{childList:true,subtree:true});
  }));
  // Software rendering has no GPU for the tree texture bake. Use the existing two-level tree renderer.
  const query = software ? '&trees=two&profile=low' : '';
  const intro = options.includes('--intro');
  await page.goto(origin+'/?intro='+(intro?'3':'0')+'&perf=1&time=13:30&season=summer'+query,{waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>window.__sceneReady && window.__viewer?.camera,null,{timeout:180000});
  await page.evaluate(()=>window.__sceneReady);
  if (intro) {
    await page.waitForFunction(()=>!window.__postcard);
    for (const phase of ['tower','lift','scan']) {
      assert(await page.evaluate(p=>performance.getEntriesByName('postcard-'+p).length>0,phase),
        'Opening did not reach '+phase);
    }
    console.log('Opening reached the landmark, lift and neighbourhood reveal');
  }
  if (options.includes('--traffic')) {
    await page.waitForFunction(()=>window.__viewer.debug.traffic.snapshot().length > 0);
  }
  if (options.includes('--harbor')) {
    await page.waitForFunction(()=>window.__viewer.debug.traffic.transitStats()?.candidates > 0);
  }
  const shot = name => page.screenshot({path:resolve(output,name+'.png')});
  const snapshot = () => page.evaluate(()=>({pose:window.__viewer.camera.pose().distance,
    cars:window.__viewer.debug.traffic.snapshot().slice(0,3),
    count:document.getElementById('traffic-state')?.textContent}));
  const start = await snapshot();
  if (options.includes('--harbor')) {
    const transit = await page.evaluate(()=>window.__viewer.debug.traffic.transitStats());
    console.log("Shuttle service",JSON.stringify(transit)?.slice(0,320));
    assert(transit?.candidates > 0, 'No shuttle at the demonstration time');
    assert(loaded.some(url=>url.includes('/transit-')), 'Missing timetable request');
  }
  console.log('Initial view',JSON.stringify(start).slice(0,500));
  if (options.includes('--traffic')) {
    // Keep the clock fixed through startup so the shuttle is present even on slow machines.
    await page.locator('#clock-speed').selectOption('1',{force:true});
    await page.waitForFunction(cars=>window.__viewer.debug.traffic.snapshot().some(car=>
      cars.some(first=>first.id===car.id && Math.hypot(first.x-car.x,first.z-car.z)>0.1)),start.cars);
    console.log('Observed a car moving on the road network');
  }
  await shot('home');
  if (options.includes('--harbor')) {
    await page.mouse.click(471,295);
    await page.getByText(/square to an octagon/).first().waitFor({state:'visible'});
    await shot('card');
    assert.equal(await page.evaluate(()=>window.__viewer.camera.selected()?.id),'building-osm-way-1');
    assert((await page.locator('body').innerText()).includes("square to an octagon"), 'Missing tower story');
    await page.keyboard.press('Escape');
    await page.waitForFunction(()=>window.__viewer.camera.selected() == null);
    await page.locator('#credits-open').click();
    const film=page.getByRole('dialog',{name:'Who made it?'});
    await film.getByRole('button',{name:'Next credit'}).click();
    await film.getByText('Beacon Tower',{exact:true}).waitFor();
    await shot('credits');
    await film.getByRole('button',{name:'Data & licences'}).click();
    await film.getByText('Alder Harbor · Original city artwork',{exact:true}).waitFor();
    await film.getByText(/Map & survey data/).waitFor();
    await film.getByRole('button',{name:'Back to map'}).click();
    await film.waitFor({state:'hidden'});
    console.log('Verified credit reel and source register');
  }
  const beforeZoom = await snapshot();
  await page.locator('#zoom-in').click();
  await page.waitForFunction(distance=>window.__viewer.camera.pose().distance < distance - 0.1, beforeZoom.pose);
  await page.evaluate(()=>window.__viewer.camera.settle());
  const end = await snapshot();
  assert(end.pose < beforeZoom.pose, 'Zoom button did not move the camera closer');
  console.log('Zoomed from',beforeZoom.pose,'to',end.pose);
  await page.mouse.click(450,305);
  await page.waitForTimeout(950);
  const selection=await page.evaluate(()=>window.__viewer.camera.selected()?.id);
  console.log('Selected',selection);
  await shot('detail');
  await page.setViewportSize({width:390,height:780});
  await page.waitForTimeout(650);
  await shot('mobile');
  if (options.includes('--harbor')) {
    await page.setViewportSize({width:1050,height:690});
    await page.keyboard.press('Escape');
    const locateFerry = () => {
      let position = null;
      window.__viewer.debug.scene.traverseVisible(node => {
        if (node.userData.feature?.properties?.role === 'route' && node.parent?.userData.inspectMoving) {
          const {x,z} = node.parent.position;
          position = {x,z};
        }
      });
      return position;
    };
    const first = await page.evaluate(locateFerry);
    assert(first, 'Expected the summer ferry');
    await page.evaluate(async ({x,z}) => {
      const cam = window.__viewer.camera;
      await cam.flyTo({target:{x,z,y:cam.elevation(x,z)+1},distance:40,azimuth:0,polar:1.18},{instant:true});
      await cam.settle();
    }, first);
    // Wait for the movement itself: software rendering may draw no frame at all within a fixed pause.
    await page.waitForFunction(({x,z}) => {
      let moved = false;
      window.__viewer.debug.scene.traverseVisible(node => {
        if (node.userData.feature?.properties?.role === 'route' && node.parent?.userData.inspectMoving) {
          const at = node.parent.position;
          moved ||= Math.hypot(at.x-x,at.z-z) > 0.1;
        }
      });
      return moved;
    }, first, {polling:100,timeout:20000}).catch(() => assert.fail('Expected ferry movement'));
    await page.addStyleTag({content:'body * {visibility:hidden!important} #viewport canvas {visibility:visible!important}'});
    await shot('ferry');
    await page.goto(origin+'/?intro=0&perf=1&time=13:30'+query,{waitUntil:'domcontentloaded'});
    await page.waitForFunction(()=>!!window.__viewer?.camera);
    await page.evaluate(()=>window.__sceneReady);
    assert.equal(await page.evaluate(locateFerry),null,'Unexpected ferry outside summer');
    console.log('Verified seasonal ferry movement and absence outside summer');
  }
  assert(loaded.some(url=>url.includes('-tiles/tile-')));
  assert.deepEqual(errors,[]);
  console.log('Rendered',loaded.length,'requests on loopback.');
} finally {
  await browser?.close();
  server.kill();
}
