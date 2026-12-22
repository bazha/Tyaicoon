// SPDX-License-Identifier: GPL-3.0-or-later
// Trimmed tiles (harness/tile_trim.py) as the viewer reads them: terrain blocks left out of a file, and parcels a parent
// joins from the pieces its leaves carry.
import test from 'node:test';
import assert from 'node:assert/strict';
import {parseTile} from '../src/tile-file.js';
import {joinParcels} from '../src/parcel-pieces.js';
import {mosaicSampler, terrainSampler} from '../src/geometry.js';
import {mergeTiles} from '../src/hlod.js';
import {BLOCK_SAMPLES, blockAt, heightReader} from '../src/terrain-blocks.js';

const bytes = value => new TextEncoder().encode(JSON.stringify(value));

// 20 rows x 40 columns: blocks of 16 samples, 3 across and 2 down. Heights are 1000 * row + column.
function window({runs, columns = 40, rows = 20}) {
  const present = runs.flatMap((run, i) => Array(run).fill(i % 2 === 1)), across = Math.ceil(columns / 16), elevations = [];
  for (let r = 0; r < rows; r++) for (let c = 0; c < columns; c++) {
    if (present[Math.floor(r / 16) * across + Math.floor(c / 16)]) elevations.push(1000 * r + c);
  }
  return {bbox: [0, 0, columns - 1, rows - 1], rows, columns, datum_m: 0, absent: rows * columns - elevations.length, blocks: runs, elevations};
}

test('an absent terrain block repeats its western neighbour, in the first column the northern one', () => {
  const {terrain} = parseTile(bytes({terrain: window({runs: [0, 1, 1, 1, 1, 2]})}));
  assert.equal(terrain.blocks, undefined);
  // Only the present blocks take memory.
  assert.equal(terrain.elevations, undefined);
  assert.equal(terrain.samples.length, 4 * BLOCK_SAMPLES);
  const at = heightReader(terrain);
  assert.deepEqual([at(3, 7), at(3, 15), at(3, 16), at(3, 31), at(3, 32)], [3007, 3015, 3015, 3015, 3032]);
  assert.deepEqual([at(17, 0), at(17, 15), at(17, 16)], [15000, 15000, 17016]);
  assert.deepEqual([...terrain.present.slots], [0, -1, 1, -1, 2, 3]);
  // Bytes, a view into a larger buffer and text are read alike; a file with all its terrain is not touched.
  const plain = {terrain: {rows: 2, columns: 2, elevations: [1, null, 3, 4]}}, data = bytes(plain);
  const larger = new Uint8Array(data.length + 9);
  larger.set(data, 5);
  for (const form of [data, data.buffer, larger.subarray(5, 5 + data.length), JSON.stringify(plain)]) assert.deepEqual(parseTile(form), plain);
});

test('a window with gaps reads as the whole window with the gaps filled', () => {
  const next = random(11);
  for (let round = 0; round < 80; round++) {
    const rows = 2 + Math.floor(next() * 70), columns = 2 + Math.floor(next() * 70), across = Math.ceil(columns / 16), count = across * Math.ceil(rows / 16);
    const present = Array.from({length: count}, () => next() < 0.4), runs = [];
    if (present.every(Boolean)) present[count - 1] = false;
    for (let i = 0, last = false; i < count; i++) { if (present[i] !== last || !runs.length && present[i]) runs.push(...(runs.length || !present[i] ? [] : [0]), 0); else if (!runs.length) runs.push(0); runs[runs.length - 1]++; last = present[i]; }
    const packed = window({runs, rows, columns}), {terrain} = parseTile(bytes({terrain: packed})), at = heightReader(terrain), whole = [];
    let read = 0;
    for (let row = 0; row < rows; row++) for (let column = 0; column < columns; column++) {
      const here = present[Math.floor(row / 16) * across + Math.floor(column / 16)];
      whole.push(here ? packed.elevations[read++] : column ? whole.at(-1) : row ? whole[(row - 1) * columns] : 0);
      assert.equal(at(row, column), whole.at(-1), `${rows}x${columns} ${row},${column}`);
      assert.equal(blockAt(terrain.present, row, column), here);
    }
  }
  // Fields of a later version do not change how a window is read.
  for (const extra of [{scale: 100}, {samples: [9]}, {present: true}]) {
    assert.equal(heightReader(parseTile(bytes({terrain: {...window({runs: [0, 1, 1, 1, 1, 2]}), ...extra}})).terrain)(3, 7), 3007);
    assert.equal(heightReader(parseTile(bytes({terrain: {rows: 2, columns: 2, elevations: [1, 2, 3, 4], ...extra}})).terrain)(1, 0), 3);
  }
});

test('damaged terrain blocks are refused', () => {
  const good = window({runs: [0, 1, 1, 1, 1, 2]});
  for (const change of [{blocks: [0, 1]}, {blocks: [0, 9]}, {blocks: [0, 1, -1, 6]}, {blocks: [0, 1.5, 4.5]}, {blocks: [6]},
    {elevations: good.elevations.slice(1)}, {elevations: [...good.elevations, 1]}, {rows: 40}]) {
    assert.throws(() => parseTile(bytes({terrain: {...good, ...change}})), /Bad terrain blocks/, JSON.stringify(change).slice(0, 60));
  }
});

test('a parent takes a height one leaf leaves out from a leaf that has it', () => {
  // Both windows cover the same ground: the first has its west only, the second everything.
  const half = parseTile(bytes({terrain: window({runs: [0, 1, 2, 1, 2]})})).terrain, {blocks: _, absent: __, ...whole} = window({runs: [0, 6]});
  const unproject = (x, z) => [x, 19 - z];
  const windows = [{column: 0, row: 0, terrain: half}, {column: 1, row: 0, terrain: whole}];
  const mosaic = mosaicSampler(windows, unproject, 0, [0, 0], 1000);
  assert.equal(mosaic.elevation(3, 5), 5003);
  assert.equal(mosaic.elevation(35, 5), 5035);
  // Beyond every window, and where no leaf has a height, it is the edge of the leaf's own as before.
  assert.equal(mosaic.elevation(-4, 5), 5000);
  assert.equal(mosaicSampler(windows.slice(0, 1), unproject, 0, [0, 0], 1000).elevation(35, 5), 5015);
  const {absent} = terrainSampler(half, unproject, 0);
  assert.deepEqual([absent(3, 5), absent(15.5, 5), absent(35, 5), absent(-1, 5)], [false, true, true, null]);
});

function random(seed) {
  return () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
}

test('the pieces of a parcel join in any order, and only whole parcels lose `kept`', () => {
  const next = random(7);
  for (let round = 0; round < 60; round++) {
    const count = 9 + Math.floor(next() * 30);
    const ringOf = (n, x) => { const ring = Array.from({length: n}, (_, i) => [x + i / 7, i * i / 3]); return [...ring, ring[0]]; };
    const polygons = [[ringOf(count, 0), ringOf(5, 100)], [ringOf(count + 3, 200)]];
    const pieces = Array.from({length: 4}, () => {
      const kept = [], cut = polygons.map(rings => rings.map(ring => {
        const n = ring.length - 1, here = Array.from({length: n}, (_, i) => i).filter(i => i === 0 || next() < 0.6);
        if (n < 8 || here.length === n) { kept.push(null); return ring; }
        const runs = [n];
        here.forEach((v, i) => { if (i && v === here[i - 1] + 1) runs[runs.length - 1]++; else { if (i) runs.push(v - here[i - 1] - 1); runs.push(1); } });
        kept.push(runs);
        return [...here.map(i => ring[i]), ring[0]];
      }));
      return {id: 'wood', order: 3, properties: {cover: 'woodland'}, geometry: {type: 'MultiPolygon', coordinates: cut}, ...(kept.some(Boolean) ? {kept} : {})};
    });
    const forward = pieces.reduce(joinParcels), back = [...pieces].reverse().reduce(joinParcels);
    assert.deepEqual(forward, back);
    const whole = {id: 'wood', order: 3, properties: {cover: 'woodland'}, geometry: {type: 'MultiPolygon', coordinates: polygons}};
    assert.deepEqual(joinParcels(forward, whole), whole);
    if (!forward.kept) assert.deepEqual(forward, whole);
  }
});

test('a parent merges trimmed parcels and still takes one copy of a whole one', () => {
  const ring = Array.from({length: 10}, (_, i) => [i, i % 3]);
  const parcel = (here, runs) => ({id: 'wood', order: 1, properties: {}, kept: [[10, ...runs]], geometry: {type: 'Polygon', coordinates: [[...here.map(i => ring[i]), ring[0]]]}});
  const lawn = {id: 'lawn', order: 0, properties: {}, geometry: {type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]]}};
  const leaf = (column, land_cover) => ({bbox: [column, 0, column + 1, 1], column, row: 0, land_cover});
  const merged = mergeTiles([leaf(0, [lawn, parcel([0, 1, 2, 9], [3, 6, 1])]), leaf(1, [parcel([0, 3, 4, 5, 6, 7, 8], [1, 2, 6]), lawn])], {level: 1, column: 0, row: 0});
  assert.equal(merged.land_cover[0], lawn);
  assert.deepEqual(merged.land_cover[1], {id: 'wood', order: 1, properties: {}, geometry: {type: 'Polygon', coordinates: [[...ring, ring[0]]]}});
  assert.throws(() => joinParcels(parcel([0, 1], [3]), parcel([0], [1])), /Bad runs/);
});
