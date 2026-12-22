// The window of the ground texture a tile paints, against the one the build expects (harness/tile_memory.py): a phone decides
// by the build's estimate whether a tile fits, so the estimate must not be the smaller one.
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {computeTile} from '../src/geometry.js';
import {tileInfo} from '../src/tile-build.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const python = ['.venv/bin/python', 'python3'].map(p => p.startsWith('.') ? root + p : p).find(p => !p.includes('/') || existsSync(p));
const LAT = 111132, LON = 111320;

// A flat scene [x0, z0, x1, z1] in metres around `origin`, on one terrain grid of about `step` metres.
function scene([x0, z0, x1, z1], size, step, {origin = [0, 0], merged = false} = {}) {
  const lon = LON * Math.cos(origin[1] * Math.PI / 180), columns = Math.round((x1 - x0) / step) + 1, rows = Math.round((z1 - z0) / step) + 1;
  const tiles = [];
  for (let column = Math.floor(x0 / size); column * size < x1; column++) for (let row = Math.floor(z0 / size); row * size < z1; row++) tiles.push({column, row});
  return {version: 3, origin, tile_size_m: size, tiles,
    bbox: [origin[0] + x0 / lon, origin[1] - z1 / LAT, origin[0] + x1 / lon, origin[1] - z0 / LAT],
    terrain: {datum_m: 0, lattices: [{columns, rows}], ...(merged && {city_lattice: {step_m: step}})}};
}
const painted = (manifest, {column, row}) => computeTile({version: 3, column, row, bbox: manifest.bbox, buildings: [],
  geography: [], context: [], vegetation: [], architecture: [], land_cover: null, street_lighting: [], street_lighting_context: []}, tileInfo(manifest)).landCover.crop.slice(2);
function predicted(manifests) {
  const script = `import json, sys
from harness.tile_memory import Ground
answer = []
for manifest in json.load(sys.stdin):
    ground = Ground.of(manifest)
    answer.append([ground.window(ground.frame.square(t["column"], t["row"])) for t in manifest["tiles"]])
print(json.dumps(answer))`;
  return JSON.parse(execFileSync(python, ['-c', script], {cwd: root, input: JSON.stringify(manifests), maxBuffer: 1 << 26}));
}

test('a coarse terrain grid does not widen the window beyond the one the build expects', {skip: !python}, () => {
  const manifest = scene([-500, -500, 500, 500], 125, 40);
  assert.equal(manifest.terrain.lattices[0].columns, 26);
  const [sizes] = predicted([{...manifest, tiles: [{column: 0, row: 0}]}]);
  assert.deepEqual(sizes, [[240, 240]]);
  assert.deepEqual(painted(manifest, {column: 0, row: 0}), [240, 240]);
});

test('the build expects the window that is painted, for any grid, tile size, offset and edge', {skip: !python}, () => {
  const manifests = [];
  for (const step of [7.3, 40, 333]) for (const size of [60, 125, 500]) for (const [x, z] of [[0, 0], [-500, -500], [13.7, -871.3]]) {
    for (const [width, depth] of [[1000, 1000], [1710.4, 905.9]]) for (const merged of [false, true]) {
      const manifest = scene([x, z, x + width, z + depth], size, step, {merged, origin: merged ? [25.3, 54.7] : [0, 0]});
      // Every corner and edge has its tiles in here, and some from the middle.
      manifest.tiles = manifest.tiles.filter((_, k, {length}) => k < 3 || k >= length - 3 || k % 17 === 0);
      manifests.push(manifest);
    }
  }
  const sizes = predicted(manifests);
  let tiles = 0;
  manifests.forEach((manifest, i) => manifest.tiles.forEach((tile, k) => {
    tiles++;
    assert.deepEqual(painted(manifest, tile), sizes[i][k], JSON.stringify([manifest.bbox, manifest.tile_size_m, manifest.terrain, tile]));
  }));
  assert.ok(tiles > 800, `${tiles}`);
});
