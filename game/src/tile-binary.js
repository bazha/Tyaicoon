// SPDX-License-Identifier: GPL-3.0-or-later
// Binary tiles (harness/tile_binary.py, docs/TILE-FORMAT.md, area option `binary_tiles`): a JSON head with everything
// irregular, then streams of LEB128 whole numbers for meshes, ground parcels, terrain, trees and other geometry.
// decodeTile gives the record a JSON tile parses to, with two heavy parts in typed arrays:
//   mesh parts   `grid` (Int32Array, x y z per vertex in whole units), `units` (per metre), `index` and, where the part has
//                them, `sampleGrid`, instead of vertices, faces and samples (mesh-arrays.js reads both forms)
//   terrain      `samples` and `scale` instead of elevations, and `present` for a trimmed window (terrain-blocks.js)
// Every length and index is checked before it is used, so a damaged or cut file throws and never gives a broken tile.
// No three.js here: the workers, Node scripts and tests share it.
import {BLOCK_SAMPLES, TERRAIN_BLOCK, checkWindow, expandTerrain, presentBlocks, windowBytes} from './terrain-blocks.js';

const VERSION = 1, HEAD_BYTES = 8, ENTRY_BYTES = 12;
// tag -> signed (zigzag), in the fixed order of the streams after the head.
const STREAMS = {MESH: false, FACE: true, VREF: false, VERX: true, VERY: true, VERZ: true, SREF: false, SAMP: true, TBLK: false,
  TERR: true, GEOM: false, GPOS: true, LAND: false, LPOS: true, TREE: false, TNUM: true};
const ORDER = ['HEAD', ...Object.keys(STREAMS)];
const GEOMETRY_SECTIONS = ['buildings', 'geography', 'street_lighting', 'outdoor_advertising', 'context', 'street_lighting_context'];
const TYPES = ['Point', 'LineString', 'Polygon', 'MultiPolygon', 'MultiPoint', 'MultiLineString'];
const [POINT, LINE, POLYGON, MULTI_POLYGON, MULTI_POINT] = [0, 1, 2, 3, 4];
const TRIMMED = 8, DEGREE_UNITS = 1e7;
const TREE_SCALES = [0, 10, 100, 1000, 10000], MAX_MESH_UNITS = 1e6;
// Terrain samples lie within this many units of zero, so that a prediction fits 32 bits.
const SAMPLE_LIMIT = Math.floor((2 ** 31 - 1) / 16);
const NONE = new Int32Array(0);
// What a decoded tile takes in memory. A file says little about it: a repeated corner is one byte and becomes twelve, a
// position is two to eight bytes and becomes a list of two numbers. The arrays of meshes and terrain are counted as they are.
// The rest is counted per number of a stream, as large as Chrome's heap showed it: 44 bytes per position, up to 72 per ring.
// The estimate of the build (harness/tile_binary.py decoded_bytes) is the same sum.
const HEAD_RECORD = 3, RECORD_BYTES = {GEOM: 60, GPOS: 22, LAND: 60, LPOS: 22, TREE: 160, TNUM: 12};
const memoryOf = new WeakMap();
// The memory of the record of a binary tile, in bytes; undefined for any other record.
export const recordBytes = tile => memoryOf.get(tile);
// As Python reads the head: a byte that is no UTF-8 is refused, and so is a byte order mark (JSON.parse).
const utf8 = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});

function fail(reason) { throw new Error(`Binary tile: ${reason}`); }
const isRecord = value => typeof value === 'object' && value !== null && !Array.isArray(value);

// The numbers of one stream. A read past the end gives undefined, which ends a number and leaves `at` beyond `end`.
function numbers(bytes, start, end, count, signed, tag) {
  if (count > end - start) fail(`damaged stream ${tag}`);
  const out = signed ? new Int32Array(count) : new Uint32Array(count);
  let at = start;
  for (let i = 0; i < count; i++) {
    let byte = bytes[at++], value = byte & 127;
    if (byte > 127) {
      byte = bytes[at++]; value |= (byte & 127) << 7;
      if (byte > 127) {
        byte = bytes[at++]; value |= (byte & 127) << 14;
        if (byte > 127) {
          byte = bytes[at++]; value |= (byte & 127) << 21;
          if (byte > 127) {
            byte = bytes[at++]; value |= byte << 28;
            if (byte > 15) fail(`damaged stream ${tag}`);
          }
        }
      }
    }
    out[i] = signed ? (value >>> 1) ^ -(value & 1) : value;
  }
  if (at !== end) fail(`damaged stream ${tag}`);
  return out;
}

// The streams of a file, each read from front to back. A count or an index is checked against the values that are there
// before memory of that size is taken.
function open(bytes) {
  if (bytes.length < HEAD_BYTES) fail('truncated');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (!isBinaryTile(bytes)) fail('not a binary tile');
  if (bytes[4] !== VERSION) fail(`version ${bytes[4]} is not supported (this viewer knows ${VERSION})`);
  const count = bytes[5];
  let offset = HEAD_BYTES + count * ENTRY_BYTES, previous = -1, head = null, memory = 0;
  if (view.getUint16(6) || offset > bytes.length) fail('truncated');
  const values = {}, at = {};
  for (let n = 0; n < count; n++) {
    const entry = HEAD_BYTES + n * ENTRY_BYTES;
    const tag = String.fromCharCode(...bytes.subarray(entry, entry + 4)), size = view.getUint32(entry + 4, true), length = view.getUint32(entry + 8, true);
    const place = ORDER.indexOf(tag);
    if (place <= previous || offset + size > bytes.length) fail('truncated or damaged directory');
    previous = place;
    memory += tag === 'HEAD' ? HEAD_RECORD * size : (RECORD_BYTES[tag] ?? 0) * length;
    if (tag === 'HEAD') head = JSON.parse(utf8.decode(bytes.subarray(offset, offset + size)));
    else { values[tag] = numbers(bytes, offset, offset + size, length, STREAMS[tag], tag); at[tag] = 0; }
    offset += size;
  }
  if (offset !== bytes.length || !isRecord(head)) fail('truncated or damaged directory');
  return {
    head, memory,
    length: tag => values[tag]?.length ?? 0,
    one(tag) {
      const list = values[tag];
      if (!list || at[tag] >= list.length) fail(`stream ${tag} ends early`);
      return list[at[tag]++];
    },
    peek: tag => values[tag]?.[at[tag]],
    take(tag, n) {
      const list = values[tag] ?? NONE, from = at[tag] ?? 0;
      if (!Number.isInteger(n) || n < 0 || from + n > list.length) fail(`stream ${tag} ends early`);
      if (n) at[tag] = from + n;
      return list.subarray(from, from + n);
    },
    finish() { for (const tag in values) if (at[tag] !== values[tag].length) fail('numbers left over'); },
  };
}

// ------------------------------------------------------------------------------------------------ meshes

function meshReader(streams, units) {
  // One buffer for the vertices of the whole tile, one list of the vertices that brought a new position.
  const grid = new Int32Array(3 * streams.length('VREF')), fresh = new Int32Array(streams.length('VERX'));
  let used = 0, freshUsed = 0;
  return function readMesh(part) {
    const count = streams.one('MESH'), code = streams.one('MESH');
    if (!count) fail('empty mesh');
    if (3 * (used + count) > grid.length) fail('stream VREF ends early');
    let sizes = null;
    if (code === 1) { if (count % 4) fail('quads need a multiple of 4 vertices'); }
    else if (code & 1) {
      sizes = streams.take('MESH', code >>> 1);
      let sum = 0;
      for (const size of sizes) { if (size < 3) fail('fans do not match the vertices'); sum += size; }
      if (sum !== count) fail('fans do not match the vertices');
    }
    const Index = count > 65535 ? Uint32Array : Uint16Array;
    let index;
    if (code & 1) {
      const fans = sizes ? sizes.length : count / 4;
      index = new Index(3 * (count - 2 * fans));
      for (let fan = 0, first = 0, i = 0; fan < fans; fan++) {
        const size = sizes ? sizes[fan] : 4;
        for (let k = 2; k < size; k++) { index[i++] = first; index[i++] = first + k - 1; index[i++] = first + k; }
        first += size;
      }
    } else {
      const deltas = streams.take('FACE', 3 * (code >>> 1));
      if (!deltas.length) fail('faces out of range');
      index = new Index(deltas.length);
      for (let i = 0, value = 0; i < deltas.length; i++) {
        value += deltas[i];
        if (!(value >= 0 && value < count)) fail('faces out of range');
        index[i] = value;
      }
    }
    const sampled = streams.one('MESH');
    if (sampled !== 0 && sampled !== 1) fail('unknown sample code');
    const back = streams.take('VREF', count);
    let news = 0;
    for (let i = 0; i < count; i++) if (back[i] === 0) news++;
    const dx = streams.take('VERX', news), dy = streams.take('VERY', news), dz = streams.take('VERZ', news);
    const out = grid.subarray(3 * used, 3 * (used + count));
    used += count;
    // `fan` counts down the vertices of the current fan; a part with listed faces is one run without corners to predict.
    for (let i = 0, n = 0, fan = 0, size = 0, place = 0; i < count; i++, place++) {
      if (code & 1 && place === size) { size = sizes ? sizes[fan++] : 4; place = 0; }
      const at = 3 * i, step = back[i];
      if (step) {
        if (step > n) fail('vertex reference out of range');
        const from = 3 * fresh[freshUsed + n - step];
        out[at] = out[from]; out[at + 1] = out[from + 1]; out[at + 2] = out[from + 2];
        continue;
      }
      if (size === 4 && place === 3) {
        for (let k = 0; k < 3; k++) out[at + k] = out[at - 9 + k] - out[at - 6 + k] + out[at - 3 + k];
      } else if (i) {
        const from = code & 1 && place === 0 ? 3 * fresh[freshUsed + n - 1] : at - 3;
        out[at] = out[from]; out[at + 1] = out[from + 1]; out[at + 2] = out[from + 2];
      }
      out[at] += dx[n]; out[at + 1] += dy[n]; out[at + 2] += dz[n];
      fresh[freshUsed + n++] = i;
    }
    freshUsed += news;
    part.grid = out;
    part.units = units;
    part.index = index;
    streams.memory += out.byteLength + index.byteLength;
    if (!sampled) return;
    const refs = streams.take('SREF', count), samples = part.sampleGrid = new Int32Array(3 * count);
    streams.memory += samples.byteLength;
    let known = 0;
    for (let i = 0; i < count; i++) if (refs[i] === 0) known++;
    const deltas = streams.take('SAMP', 3 * known), table = new Int32Array(3 * known);
    for (let i = 0; i < table.length; i++) table[i] = (i < 3 ? 0 : table[i - 3]) + deltas[i];
    for (let i = 0, n = 0; i < count; i++) {
      const row = refs[i] ? n - refs[i] : n++;
      if (!(row >= 0 && row < n)) fail('sample reference out of range');
      samples[3 * i] = table[3 * row]; samples[3 * i + 1] = table[3 * row + 1]; samples[3 * i + 2] = table[3 * row + 2];
    }
  };
}

function readParts(parts, readMesh) {
  for (const part of parts) {
    if (Array.isArray(part.parts)) readParts(part.parts, readMesh);
    else if ('mesh' in part) {
      if (part.mesh !== 1) fail('unknown mesh code');
      delete part.mesh;
      readMesh(part);
    }
  }
}

// ------------------------------------------------------------------------------------------------ geometry

// GeoJSON geometries with ordinary coordinate arrays; positions run on from one geometry to the next.
function geometryReader(streams, counts, positions) {
  const steps = streams.take(positions, streams.length(positions));
  if (steps.length % 2) fail('odd number of coordinates');
  let at = 0, lon = 0, lat = 0;
  const one = () => streams.one(counts);
  function line(count, closed) {
    if (!(count > 0) || at + 2 * count > steps.length) fail('coordinates end early');
    const out = new Array(count + (closed ? 1 : 0));
    for (let i = 0; i < count; i++) {
      lon = lon + steps[at++] | 0; lat = lat + steps[at++] | 0;
      out[i] = [lon / DEGREE_UNITS, lat / DEGREE_UNITS];
    }
    if (closed) out[count] = [out[0][0], out[0][1]];
    return out;
  }
  function list(read) {
    const out = [];
    for (let n = one(); n > 0; n--) out.push(read());
    return out;
  }
  // A geometry; `flags` are bits of its type to ignore.
  function read(flags = 0) {
    const kind = one() & ~flags;
    const coordinates = kind === POINT ? line(1)[0] : kind === LINE || kind === MULTI_POINT ? line(one())
      : kind === MULTI_POLYGON ? list(() => list(() => line(one(), true))) : list(() => line(one(), kind === POLYGON));
    return {type: TYPES[kind] ?? fail('unknown geometry type'), coordinates};
  }
  return {
    read,
    finish() { if (at !== steps.length) fail('coordinates left over'); },
  };
}

// Ground parcels are in streams of their own. A trimmed one has the runs of its kept vertices after its counts, per ring as
// parcel-pieces.js takes them.
function readParcels(streams, features) {
  const positions = geometryReader(streams, 'LAND', 'LPOS');
  for (const feature of features) {
    if ('geometry' in feature) continue;
    const trimmed = streams.peek('LAND') & TRIMMED, geometry = feature.geometry = positions.read(TRIMMED);
    if (!trimmed) continue;
    if (geometry.type !== 'Polygon' && geometry.type !== 'MultiPolygon') fail('a parcel is not an area');
    feature.kept = (geometry.type === 'Polygon' ? geometry.coordinates : geometry.coordinates.flat()).map(ring => {
      const whole = streams.one('LAND');
      if (whole === 0) return null;
      const runs = [whole];
      for (let here = 0, at = 0; ;) {
        const take = streams.one('LAND');
        if (!(take > 0) || (here += take) > ring.length - 1 || (at += take) > whole) fail('bad runs of kept vertices');
        runs.push(take);
        if (here === ring.length - 1) return runs;
        const skip = streams.one('LAND');
        if (!(skip > 0)) fail('bad runs of kept vertices');
        runs.push(skip);
        at += skip;
      }
    });
  }
  positions.finish();
}

// ------------------------------------------------------------------------------------------------ trees and terrain

const isTemplate = ({properties, numbers, scales, id}) => isRecord(properties) && Array.isArray(numbers) && Array.isArray(scales)
  && numbers.length === scales.length && numbers.every(name => typeof name === 'string') && scales.every(scale => TREE_SCALES.includes(scale))
  && (id === null || typeof id === 'string');

function readTrees(streams, {count, templates, ids}, positions) {
  if (!templates.every(isTemplate)) fail('bad tree table');
  const kinds = streams.take('TREE', count), orders = streams.take('TNUM', count);
  const members = new Int32Array(templates.length);
  for (const kind of kinds) { if (kind >= templates.length) fail('unknown tree template'); members[kind]++; }
  const columns = templates.map((template, t) => template.scales.map(scale => {
    const steps = streams.take('TNUM', members[t]), out = new Float64Array(steps.length);
    for (let i = 0, value = 0; i < steps.length; i++) { value += steps[i]; out[i] = scale ? value / scale : value; }
    return out;
  }));
  const row = new Int32Array(templates.length), trees = new Array(count);
  let order = 0, id = 0;
  for (let i = 0; i < count; i++) {
    const kind = kinds[i], template = templates[kind], geometry = positions.read(), at = row[kind]++;
    if (geometry.type !== 'Point') fail('a tree is not a point');
    const properties = {...template.properties}, [lon, lat] = geometry.coordinates;
    template.numbers.forEach((name, k) => { properties[name] = columns[kind][k][at]; });
    order += orders[i];
    trees[i] = {type: 'Feature', id: template.id === null ? ids[id++] : `${template.id}-${round(lon)}-${round(lat)}`, order, geometry, properties};
  }
  if (id !== ids.length) fail('tree identifiers do not match');
  return trees;
}

// Millionths of a degree, as Python rounds them: a half goes to the even neighbour.
function round(degrees) {
  const value = degrees * 1e6, low = Math.floor(value), rest = value - low;
  return rest > 0.5 || (rest === 0.5 && low % 2 !== 0) ? low + 1 : low;
}

function readTerrain(streams, terrain) {
  const {rows, columns, scale, absent = 0} = terrain;
  checkWindow(terrain);
  if ((scale !== 100 && scale !== 1000) || 'blocks' in terrain || 'elevations' in terrain) fail('bad terrain window');
  const present = absent !== 0 ? presentBlocks(terrain, [...streams.take('TBLK', streams.length('TBLK'))]) : null;
  const steps = streams.take('TERR', streams.length('TERR'));
  if (steps.length !== rows * columns - absent) fail('terrain ends early');
  // The samples stay in whole units (terrain-blocks.js heightReader). The prediction needs this row and the one before with
  // the gaps filled, so those two are kept beside them.
  const samples = new Int32Array(present ? present.count * BLOCK_SAMPLES : steps.length);
  let above = new Int32Array(columns), line = new Int32Array(columns);
  for (let row = 0, read = 0; row < rows; row++) {
    const inBlock = row % TERRAIN_BLOCK * TERRAIN_BLOCK, blocks = present ? Math.floor(row / TERRAIN_BLOCK) * present.across : 0;
    for (let from = 0, k = 0; from < columns; from += TERRAIN_BLOCK, k++) {
      const slot = present ? present.slots[blocks + k] : 0, end = Math.min(columns, from + TERRAIN_BLOCK);
      if (slot < 0) {
        line.fill(from ? line[from - 1] : row ? above[0] : 0, from, end);
        continue;
      }
      let at = present ? slot * BLOCK_SAMPLES + inBlock : row * columns + from;
      for (let column = from; column < end; column++) {
        const guess = !row ? (column ? line[column - 1] : 0) : !column ? above[0]
          : 3 * line[column - 1] + 3 * above[column] - 2 * above[column - 1] + 2 >> 2;
        const value = guess + steps[read++];
        if (!(value > -SAMPLE_LIMIT && value < SAMPLE_LIMIT)) fail('terrain sample out of range');
        samples[at++] = line[column] = value;
      }
    }
    [above, line] = [line, above];
  }
  terrain.samples = samples;
  if (present) terrain.present = present;
}

// ------------------------------------------------------------------------------------------------ tiles

export const isBinaryTile = bytes => bytes.length >= 4 && bytes[0] === 67 && bytes[1] === 84 && bytes[2] === 73 && bytes[3] === 76;  // CTIL

// The kinds of the sections the streams belong to (harness/tile_binary.py _check_head).
function checkHead(head) {
  const absent = value => value === undefined || value === null;
  const records = value => absent(value) || (Array.isArray(value) && value.every(isRecord));
  const parts = value => records(value) && (value ?? []).every(part => !Array.isArray(part.parts) || parts(part.parts));
  const {architecture, shorelines, vegetation: trees, terrain} = head;
  if (!(['architecture', ...GEOMETRY_SECTIONS, 'land_cover'].every(name => records(head[name]))
    && (architecture ?? []).every(spec => parts(spec.parts))
    && (absent(shorelines) || (Array.isArray(shorelines) && shorelines.every(shape => shape === 0 || isRecord(shape))))
    && (records(trees) || (isRecord(trees) && Array.isArray(trees.ids) && trees.templates?.length > 0 && records(trees.templates)))
    && (absent(terrain) || isRecord(terrain)))) fail('a section of the head has another form');
}

export function decodeTile(bytes) {
  const streams = open(bytes), tile = streams.head;
  checkHead(tile);
  const units = tile.mesh_units_per_m;
  delete tile.mesh_units_per_m;
  if (tile.architecture?.length) {
    if (!(Number.isInteger(units) && units >= 1 && units <= MAX_MESH_UNITS)) fail('bad mesh unit');
    const readMesh = meshReader(streams, units);
    for (const spec of tile.architecture) if (spec.parts) readParts(spec.parts, readMesh);
  }
  if (tile.terrain?.scale !== undefined) readTerrain(streams, tile.terrain);
  else if (tile.terrain) tile.terrain = expandTerrain(tile.terrain);
  streams.memory += windowBytes(tile.terrain);
  const positions = geometryReader(streams, 'GEOM', 'GPOS');
  if (tile.vegetation && !Array.isArray(tile.vegetation)) tile.vegetation = readTrees(streams, tile.vegetation, positions);
  for (const section of GEOMETRY_SECTIONS) {
    for (const feature of tile[section] ?? []) if (!('geometry' in feature)) feature.geometry = positions.read();
  }
  if (tile.shorelines) tile.shorelines = tile.shorelines.map(shape => shape || positions.read());
  positions.finish();
  if (tile.land_cover?.length) readParcels(streams, tile.land_cover);
  streams.finish();
  memoryOf.set(tile, streams.memory);
  return tile;
}
