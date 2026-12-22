// SPDX-License-Identifier: GPL-3.0-or-later
// Binary tiles: tile-binary.js reads what harness/tile_binary.py writes (tests/test_tile_binary.py keeps the fixture), and
// a tile built from the binary file is the tile built from the JSON it stands for.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {decodeTile, isBinaryTile, recordBytes} from '../src/tile-binary.js';
import {parseTile} from '../src/tile-file.js';
import {blockAt, heightReader} from '../src/terrain-blocks.js';
import {meshArrays} from '../src/mesh-arrays.js';
import {computeTile} from '../src/geometry.js';
import {mergeTiles} from '../src/hlod.js';
import {createPackSource, tileFileUrl} from '../src/tile-pack.js';
import * as THREE from 'three';
import {HEAP_PER_RENDER_BYTE, LEAF_MEMORY_MARGIN, createTileManager, recordHeap} from '../src/tiles.js';

const bytes = new Uint8Array(readFileSync(new URL('fixtures/tile.ctb', import.meta.url)));
const plain = () => parseTile(readFileSync(new URL('fixtures/tile.json', import.meta.url)));

// Every height of a window, absent samples too.
function heights(terrain) {
  const read = heightReader(terrain);
  return Array.from({length: terrain.rows * terrain.columns}, (_, i) => read(Math.floor(i / terrain.columns), i % terrain.columns));
}
function sameTerrain(a, b) {
  const {samples: _, scale: __, ...window} = a, {samples: ___, scale: ____, ...expected} = b;
  assert.deepEqual(window, expected);
  assert.deepEqual(heights(a), heights(b));
}

test('a binary tile gives the numbers of its JSON form', () => {
  const tile = decodeTile(bytes), json = plain();
  assert.ok(isBinaryTile(bytes));
  assert.deepEqual(Object.keys(tile).sort(), Object.keys(json).sort());
  for (const name of Object.keys(json)) if (!['architecture', 'terrain'].includes(name)) assert.deepEqual(tile[name], json[name], name);
  // Meshes, nested ones too, as whole numbers and a unit.
  const compare = (parts, expected) => parts.forEach((part, i) => {
    const {grid, units, index, sampleGrid, ...rest} = part, {vertices, faces, samples, ...other} = expected[i];
    if (part.parts) return compare(part.parts, expected[i].parts);
    if (!grid) return assert.deepEqual(part, expected[i]);
    assert.deepEqual(rest, other);
    const a = meshArrays(part), b = meshArrays(expected[i]);
    for (const name of ['xyz', 'index', 'samples']) assert.deepEqual(a[name] && [...a[name]], b[name] && [...b[name]], name);
  });
  tile.architecture.forEach((spec, i) => compare(spec.parts, json.architecture[i].parts));
  assert.equal(tile.architecture[0].parts.filter(part => part.grid).length, 4);
  assert.ok(tile.terrain.present.slots.includes(-1) && tile.terrain.absent > 2000);
  assert.ok(tile.terrain.samples instanceof Int32Array && json.terrain.samples instanceof Float64Array);
  sameTerrain(tile.terrain, json.terrain);
});

test('a tile file is read from any buffer', () => {
  const shifted = new Uint8Array(bytes.length + 3);
  shifted.set(bytes, 3);
  assert.deepEqual(parseTile(shifted.subarray(3)), decodeTile(bytes));
  assert.deepEqual(parseTile(bytes.slice().buffer), decodeTile(bytes));
});

// `tile-decimals` has the same tile with heights of more decimals than the streams hold: its terrain is in the head.
for (const name of ['tile', 'tile-decimals']) test(`a tile and a parent are built the same from both forms: ${name}`, () => {
  const info = {origin: [-2, 39], tile_size_m: 125, datum_m: 122.87, land_cover: true, lean: true, landmarkTiers: true};
  const [binary, json] = ['ctb', 'json'].map(form => parseTile(readFileSync(new URL(`fixtures/${name}.${form}`, import.meta.url))));
  assert.ok(json.terrain.present.slots.includes(-1) && heights(json.terrain).every(Number.isFinite));
  sameTerrain(binary.terrain, json.terrain);
  // The fixture also has a mesh with a missing corner, which no build draws, and a part that holds parts.
  json.architecture = [{...json.architecture[0], parts: json.architecture[0].parts.filter(part => !part.faces?.flat().some(v => v >= part.vertices.length))}];
  binary.architecture = [{...binary.architecture[0], parts: binary.architecture[0].parts.filter(part => !part.vertices)}];
  for (const tile of [json, binary]) { tile.column = tile.row = 0; tile.geography = tile.geography.filter(f => f.geometry); }
  assert.ok(json.architecture[0].parts.length === binary.architecture[0].parts.length && json.architecture[0].parts.length === 5);
  assert.deepEqual(computeTile(binary, info), computeTile(json, info));
  // The street of the leaf to the west runs over ground nearest to this one, which leaves it out. The other has it.
  const sibling = {version: 3, column: 0, row: 0, bbox: [-2, 39, -1.9981, 39.0011], buildings: [], context: [], land_cover: [],
    geography: [{id: 'far', order: 9, geometry: {type: 'LineString', coordinates: [[-1.998, 39.0004], [-1.951, 39.0004], [-1.945, 39.0006]]}, properties: {kind: 'road', highway: 'residential', width: 6}}],
    terrain: {bbox: json.terrain.bbox, rows: json.terrain.rows, columns: json.terrain.columns, elevations: heights(json.terrain).map(z => z + 5)}};
  const parent = child => computeTile(mergeTiles([structuredClone(sibling), {...child, column: 1}], {level: 1, column: 0, row: 0}), {...info, level: 1, dropBelow: 0.5, leafSize: 125, tile_size_m: 250, landmarkTiers: false});
  assert.deepEqual(parent(binary), parent(json));
});

const file = (head, streams) => {
  const text = new TextEncoder().encode(typeof head === 'string' ? head : JSON.stringify(head));
  const varint = value => { const out = []; for (; value > 127; value = Math.floor(value / 128)) out.push(value % 128 | 128); return [...out, value]; };
  // A pair [value, times] is that many of the value.
  const all = [['HEAD', text, 0], ...TAGS.filter(tag => streams[tag]).map(tag => {
    const values = streams[tag].flatMap(item => Array.isArray(item) ? Array(item[1]).fill(item[0]) : [item]);
    return [tag, Uint8Array.from(values.flatMap(varint)), values.length];
  })];
  const out = [67, 84, 73, 76, 1, all.length, 0, 0], u32 = n => [n & 255, n >>> 8 & 255, n >>> 16 & 255, n >>> 24];
  for (const [tag, body, count] of all) out.push(...tag.split('').map(c => c.charCodeAt()), ...u32(body.length), ...u32(count));
  return new Uint8Array(Buffer.concat([Buffer.from(out), ...all.map(([, body]) => body)]));
};
const TAGS = 'MESH FACE VREF VERX VERY VERZ SREF SAMP TBLK TERR GEOM GPOS LAND LPOS TREE TNUM'.split(' ');

// The record as the harness has it: a mesh as lists, null for an absent sample.
function asWritten(tile) {
  const triples = (values, map = v => v) => Array.from({length: values.length / 3}, (_, i) => [0, 1, 2].map(k => map(values[3 * i + k])));
  for (const spec of tile.architecture ?? []) spec.parts = spec.parts.map(({grid, index, units, ...part}) => grid ? {...part, vertices: triples(grid, v => v / units), faces: triples(index)} : part);
  if (tile.terrain) {
    const {present, samples, scale, ...terrain} = tile.terrain;
    tile.terrain = {...terrain, elevations: heights(tile.terrain).map((value, i) => !present || blockAt(present, Math.floor(i / terrain.columns), i % terrain.columns) ? value : null)};
  }
  return tile;
}

test('the cases shared with tests/test_tile_binary.py are taken or refused as there', () => {
  const {valid, invalid} = JSON.parse(readFileSync(new URL('fixtures/tile-cases.json', import.meta.url)));
  for (const {name, head, streams, record} of valid) assert.deepEqual(asWritten(parseTile(file(head, streams))), record, name);
  for (const {name, head, streams} of invalid) assert.throws(() => parseTile(file(head, streams)), Error, name);
});

// The bytes of the arrays made while `make` runs.
function allocated(make) {
  const kinds = ['Int32Array', 'Uint32Array', 'Uint16Array', 'Uint8Array', 'Float64Array'], own = kinds.map(name => globalThis[name]);
  let sum = 0;
  kinds.forEach((name, i) => {
    globalThis[name] = new Proxy(own[i], {construct(kind, args) {
      const made = new kind(...args);
      if (!(args[0] instanceof ArrayBuffer)) sum += made.byteLength;
      return made;
    }});
  });
  try { return {value: make(), bytes: sum}; } finally { kinds.forEach((name, i) => { globalThis[name] = own[i]; }); }
}
// The lists and objects of a record in Chrome's heap: a list has 16 bytes and 8 and a place of 4 or 8 for each item.
function listBytes(value) {
  if (Array.isArray(value)) {
    return value.length && value.every(item => typeof item === 'number') ? 24 + 8 * value.length : value.reduce((sum, item) => sum + 4 + listBytes(item), 24);
  }
  if (typeof value === 'string') return 12 + value.length;
  if (!value || typeof value !== 'object' || ArrayBuffer.isView(value)) return 0;
  return Object.values(value).reduce((sum, item) => sum + 4 + (typeof item === 'number' ? 12 : listBytes(item)), 12);
}

test('reading a tile takes no more memory than the build counted for it', () => {
  // Tiles that are small as files and large when read. The estimate of a tile contains these numbers (tests/test_tile_binary.py),
  // and a phone adds its margin.
  const {extreme} = JSON.parse(readFileSync(new URL('fixtures/tile-cases.json', import.meta.url)));
  assert.ok(extreme.length > 9);
  for (const {name, head, streams, memory: [record, work]} of extreme) {
    const data = file(head, streams), {value, bytes: arrays} = allocated(() => parseTile(data));
    assert.equal(recordBytes(value), record, name);
    assert.equal(recordHeap(value, data.length), record, name);
    const peak = arrays + listBytes(value);
    assert.ok(peak <= (record + work) * LEAF_MEMORY_MARGIN, `${name}: ${peak} bytes, ${record + work} counted`);
    // Nor is it counted many times over.
    assert.ok(peak > (record + work) / 3, `${name}: ${peak} bytes, ${record + work} counted`);
  }
  // The same window from a JSON tile.
  const runs = [700, 1, 59 * 75 - 701], terrain = {rows: 944, columns: 1194, absent: 944 * 1194 - 256, blocks: runs, elevations: Array(256).fill(20)};
  const text = JSON.stringify({terrain}), {value, bytes: arrays} = allocated(() => parseTile(text));
  assert.equal(recordHeap(value, text.length), HEAP_PER_RENDER_BYTE * text.length + 256 * 8 + 59 * 75 * 4);
  assert.ok(arrays <= recordHeap(value, text.length));
  // A plain tile counts by its file, as before.
  assert.equal(recordHeap(parseTile('{"terrain": {"rows": 2, "columns": 2, "elevations": [1, 2, 3, 4]}}'), 100), 300);
});

test('a damaged file throws and never hangs or takes memory', () => {
  for (let end = 0; end < bytes.length; end += end < 260 ? 1 : 61) assert.throws(() => decodeTile(bytes.subarray(0, end)), undefined, `cut at ${end}`);
  assert.throws(() => decodeTile(new Uint8Array([...bytes, 0])), /truncated or damaged/);
  const other = bytes.slice();
  other[4] = 2;
  assert.throws(() => decodeTile(other), /version 2 is not supported/);
  let seed = 7;
  const random = n => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n;
  for (let i = 0; i < 1500; i++) {
    const broken = bytes.slice();
    for (let k = random(3); k >= 0; k--) broken[random(broken.length)] ^= 1 << random(8);
    let tile = null;
    try { tile = decodeTile(broken); } catch { continue; }
    // What still decodes has every index in range.
    for (const {parts} of tile.architecture ?? []) for (const part of parts ?? []) if (part.index) assert.ok(part.index.every(v => v < part.grid.length / 3));
  }
  // A directory that promises more numbers than there are bytes.
  const greedy = bytes.slice(), view = new DataView(greedy.buffer);
  view.setUint32(8 + 12 + 8, 0xffffffff, true);
  assert.throws(() => decodeTile(greedy), /damaged stream/);
});

test('tree identifiers follow from the position as Python rounds it', () => {
  // -0.5, 0.5, 1.5 and 2.5 millionths go to the even neighbour.
  const zigzag = v => v < 0 ? -2 * v - 1 : 2 * v, points = [-5, 5, 15, 25, -15].map(v => [v, -v]);
  const steps = points.flatMap(([x, y], i) => [x - (points[i - 1]?.[0] ?? 0), y - (points[i - 1]?.[1] ?? 0)]).map(zigzag);
  const head = new TextEncoder().encode(JSON.stringify({vegetation: {count: 5, ids: [], templates: [{properties: {}, numbers: [], scales: [], id: 't'}]}}));
  const streams = [['HEAD', head, 0], ['GEOM', [0, 0, 0, 0, 0], 5], ['GPOS', steps, 10], ['TREE', [0, 0, 0, 0, 0], 5], ['TNUM', [0, 2, 2, 2, 2], 5]];
  const file = new Uint8Array(8 + 12 * streams.length + streams.reduce((sum, [, body]) => sum + body.length, 0)), view = new DataView(file.buffer);
  file.set([67, 84, 73, 76, 1, streams.length]);
  let at = 8 + 12 * streams.length;
  streams.forEach(([tag, body, count], n) => {
    file.set([...tag].map(c => c.charCodeAt()), 8 + 12 * n);
    view.setUint32(12 + 12 * n, body.length, true);
    view.setUint32(16 + 12 * n, count, true);
    file.set(body, at);
    at += body.length;
  });
  assert.deepEqual(decodeTile(file).vegetation.map(tree => tree.id), ['t-0-0', 't-0-0', 't-2--2', 't-2--2', 't--2-2']);
});

test('the members of a binary pack are cut out as their own bytes', async () => {
  const pack = new Uint8Array(8 + 2 * bytes.length);
  pack.set([67, 84, 80, 75, 1]);
  pack.set(bytes, 8);
  pack.set(bytes, 8 + bytes.length);
  const source = createPackSource({fetch: async () => new Response(pack)});
  const get = async offset => parseTile(await source.fetchMember(tileFileUrl(
    {file: 'tile.ctb', pack: {file: ['pack.ctb', offset, bytes.length]}}, 'file', name => `https://x/${name}`)));
  assert.deepEqual(await Promise.all([get(8), get(8 + bytes.length)]), [decodeTile(bytes), decodeTile(bytes)]);
  assert.equal(source.stats.downloads, 1);
  source.dispose();
});

test('a loaded tile counts what its record holds, a JSON one three bytes per byte of its file', async () => {
  const records = {'a.json': {version: 3}, 'b.ctb': decodeTile(bytes)};
  const tiles = ['a.json', 'b.ctb'].map((file, column) => ({column, row: 0, file, bytes: 1000}));
  const manager = createTileManager({manifest: {version: 3, origin: [0, 0], bbox: [-.02, -.02, .02, .02], tile_size_m: 500, tiles},
    fetchJson: async url => records[url.split('/').at(-1)], builder: {build: async () => ({group: new THREE.Group(), bytes: 10}), buildParent() {}}, hlod: false});
  const camera = new THREE.PerspectiveCamera(80, 2, 1, 4000), target = new THREE.Vector3(500, 0, 250);
  camera.position.set(500, 900, 251);
  camera.lookAt(target);
  camera.updateMatrixWorld(true);
  manager.update(camera, target, 2000);
  await manager.ready();
  assert.deepEqual([...manager.records.values()].map(record => record.bytes), [3000, recordBytes(records['b.ctb'])]);
  assert.ok(recordBytes(records['b.ctb']) > 5000);
  manager.dispose();
});
