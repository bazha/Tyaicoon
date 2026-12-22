// SPDX-License-Identifier: GPL-3.0-or-later
// Faces that flicker (docs/QUALITY.md): overlapping faces of different finishes in one model, in one plane or closer together
// than the depth buffer tells apart, with both in view. This lists them in a built bundle, before or
// after the build has settled them (the area option settle_overlaps, harness/model_overlaps.py).
//   node game/scripts/check-flicker.mjs --scene <bundle dir or scene.json> [--gap mm] [--width m] [--limit N]
//        [--only text] [--out report.json] [--workers N] [--max N]
// --gap: faces farther apart than this pass (10). --width: narrower overlaps pass (0.05). --max: exit 1 when more models than this
// are found. Prints a summary as JSON, the widest overlaps first; each row says where to stand and where to look.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Worker, isMainThread, parentPort, workerData} from 'node:worker_threads';
import {fileURLToPath} from 'node:url';
import {modelFlicker} from '../src/flicker-audit.js';
import {parseArgs} from './lib/browser.mjs';
import {readTile} from './lib/bundle-tiles.mjs';

if (!isMainThread) {
  const {dir, gap, width, only} = workerData;
  parentPort.on('message', entry => {
    try {
      const tile = readTile(dir, entry);
      const models = (tile.architecture ?? []).filter(spec => !only || `${spec.target} ${spec.name}`.includes(only));
      parentPort.postMessage({models: models.length, found: models.flatMap(spec => {
        const rows = modelFlicker(spec, {gap, minWidth: width});
        return rows.length ? [{target: spec.target, name: spec.name, origin: spec.origin, rows}] : [];
      })});
    } catch (error) { parentPort.postMessage({models: 0, found: [], error: `${entry.file}: ${error?.stack ?? error}`}); }
  });
} else {
  const opts = parseArgs(process.argv.slice(2), {gap: 10, width: 0.05, limit: 20, workers: Math.min(6, os.availableParallelism())});
  if (!opts.scene) throw new Error('--scene needs a bundle directory or its scene.json');
  const file = fs.statSync(opts.scene).isDirectory() ? path.join(opts.scene, 'scene.json') : opts.scene;
  const leaves = JSON.parse(fs.readFileSync(file, 'utf8')).tiles.filter(tile => tile.counts?.architecture !== 0);
  const found = [], errors = [];
  let next = 0, models = 0;
  await Promise.all(Array.from({length: Math.min(Number(opts.workers), leaves.length)}, () => new Promise((resolve, reject) => {
    const worker = new Worker(fileURLToPath(import.meta.url), {workerData: {dir: path.dirname(file), gap: opts.gap / 1000, width: Number(opts.width), only: opts.only}});
    const feed = () => { if (next < leaves.length) worker.postMessage(leaves[next++]); else { worker.terminate(); resolve(); } };
    worker.on('message', result => {
      models += result.models;
      found.push(...result.found);
      if (result.error) errors.push(result.error);
      feed();
    });
    worker.on('error', reject);
    feed();
  })));
  const widest = model => Math.max(...model.rows.map(row => row.width));
  found.sort((a, b) => widest(b) - widest(a) || (a.target < b.target ? -1 : 1));
  if (opts.out) fs.writeFileSync(opts.out, JSON.stringify(found, null, 1));
  const round = (value, digits) => Number(value.toFixed(digits));
  console.log(JSON.stringify({models, flickering: found.length, pairs: found.reduce((sum, model) => sum + model.rows.length, 0), errors,
    widest: found.slice(0, Number(opts.limit)).map(({target, name, origin, rows}) => {
      const row = rows.reduce((a, b) => (b.width > a.width ? b : a));
      return {target, name, origin, pairs: rows.length, colours: row.paints, gap_mm: round(row.gap * 1000, 2), width_m: round(row.width, 2),
        at: row.at.map(v => round(v, 2)), look_from: row.sight.map(v => round(v, 2))};
    })}, null, 1));
  if (errors.length || (opts.max !== undefined && found.length > Number(opts.max))) process.exitCode = 1;
}
