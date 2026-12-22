// SPDX-License-Identifier: GPL-3.0-or-later
// Builds every HLOD parent of a bundle on the phone page and compares its cost with its level's envelope
// (tiles.js parentEnvelope). The ceiling is lifted so every parent may start; the
// camera flies over each parent at a distance where its level is selected and waits until it is built.
//
//   node game/scripts/check-parent-costs.mjs --url "<preview URL>" [--levels 1,2] [--out parents.jsonl] [--limit N]
//
// Prints one JSON line per parent (key, leaves, leaf file MB, MB at build time and resident after upload, GPU / heap
// MB, its largest texture with mipmaps, envelope MB, cost / envelope) and a summary per level: built, the cost range and the largest cost / envelope. Exit code 1
// when a parent costs more than its envelope: the constants need measuring again (a new district, a new device).
import {writeFileSync} from 'node:fs';
import {launch, parseArgs} from './lib/browser.mjs';
import {parentEnvelope} from '../src/tiles.js';

const args = parseArgs(process.argv.slice(2), {levels: '1,2', limit: '9999'});
if (!args.url) { console.error('--url is required'); process.exit(2); }
// A distance at which the level is selected on the phone page (420 × 746, DPR 3).
const DISTANCE = {1: 1500, 2: 3500};
const MB = bytes => +(bytes / 1048576).toFixed(1);
const {instance} = await launch();
const context = await instance.newContext({viewport: {width: 420, height: 746}, deviceScaleFactor: 3, isMobile: true, hasTouch: true});
const page = await context.newPage();
const url = args.url;
await page.goto(`${url}${url.includes('?') ? '&' : '?'}survey=0&perf=1&profile=low&tileCeilingMb=4000&tileBudgetMb=3000`);
await page.waitForFunction(() => window.__viewer?.debug?.streaming?.manager, null, {timeout: 120000});
await page.waitForTimeout(15000);
const rows = [], summary = {};
let over = 0;
for (const level of String(args.levels).split(',').map(Number)) {
  const keys = await page.evaluate(level => [...window.__viewer.debug.streaming.manager.records.values()]
    .filter(record => record.level === level).map(record => record.key), level);
  for (const key of keys.slice(0, Number(args.limit))) {
    await page.evaluate(([key, distance]) => {
      const debug = window.__viewer.debug, [x0, z0, x1, z1] = debug.streaming.manager.records.get(key).square;
      debug.controls.flyTo({target: {x: (x0 + x1) / 2, z: (z0 + z1) / 2}, distance}, {duration: 0.5});
    }, [key, DISTANCE[level] ?? 3500]);
    const started = Date.now();
    let state;
    while (Date.now() - started < 40000) {
      state = await page.evaluate(key => { const r = window.__viewer.debug.streaming.manager.records.get(key); return {state: r.state, wanted: r.wanted}; }, key);
      if (state.state === 'built' || state.state === 'failed') break;
      if (Date.now() - started > 4000 && state.state === 'idle' && !state.wanted) break;
      await page.waitForTimeout(50);
    }
    // Resident cost: once the tile is uploaded and its CPU copies are released (measured again when prepared).
    if (state.state === 'built') await page.waitForFunction(key => window.__viewer.debug.streaming.manager.records.get(key).prepared, key, {timeout: 15000}).catch(() => {});
    const info = await page.evaluate(key => {
      const r = window.__viewer.debug.streaming.manager.records.get(key);
      // The largest texture of the tile's own materials: the ground (parcel raster) for a parent.
      let texture = null;
      r.result?.group?.traverse(o => { for (const m of [o.material].flat()) for (const v of Object.values(m ?? {})) {
        const w = v?.isTexture ? (v.image?.width ?? 0) : 0, h = v?.isTexture ? (v.image?.height ?? 0) : 0;
        if (w * h > (texture?.w ?? 0) * (texture?.h ?? 0)) texture = {w, h};
      } });
      return {state: r.state, leaves: r.entry.leaves?.length ?? 0, files: (r.entry.leaves ?? []).reduce((s, l) => s + (l.bytes ?? 0), 0),
        tileSize: window.__viewer.debug.streaming.sceneFrame?.tileSize, estimates: (r.entry.leaves ?? []).map(({bytes, memory_bytes}) => ({bytes, memory_bytes})), bytes: r.peakBytes ?? r.bytes, resident: r.bytes, gpu: r.gpuBytes, heap: r.heapBytes, texture};
    }, key);
    if (info.state !== 'built') continue;
    const envelope = parentEnvelope(level, info.estimates, info.tileSize);
    const row = {key, level, leaves: info.leaves, filesMB: MB(info.files), MB: MB(info.bytes), residentMB: MB(info.resident), gpuMB: MB(info.gpu), heapMB: MB(info.heap),
      texture: info.texture && `${info.texture.w}×${info.texture.h}`, textureMB: info.texture ? MB(info.texture.w * info.texture.h * 4 * 4 / 3) : 0,
      envelopeMB: MB(envelope), ratio: +(info.bytes / envelope).toFixed(2), seconds: (Date.now() - started) / 1000};
    rows.push(row);
    console.log(JSON.stringify(row));
    const s = summary[level] ??= {built: 0, of: keys.length, minMB: Infinity, maxMB: 0, maxRatio: 0};
    s.built++; s.minMB = Math.min(s.minMB, row.MB); s.maxMB = Math.max(s.maxMB, row.MB); s.maxRatio = Math.max(s.maxRatio, row.ratio);
    if (row.ratio > 1) over++;
  }
}
await instance.close();
if (args.out) writeFileSync(args.out, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
console.log(JSON.stringify({summary, overEnvelope: over}));
process.exit(over ? 1 : 0);
