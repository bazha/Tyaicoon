// landmarkGeometry writes into typed arrays of the final size. What comes out is, bit for bit, what the plain loops of
// landmark-reference.js give: vertices, colours, normals, light, texture coordinates, index, groups, finishes and tiers.
import assert from 'node:assert/strict';
import test from 'node:test';
import {landmarkGeometry} from '../src/architecture.js';
import {meshElements, orientedSecondExtent} from '../src/landmark-elements.js';
import {LANDMARK_TIER_SIZES} from '../src/landmark-tiers.js';
import {PARTS, modelSpec, texturedSpec} from './landmark-fixtures.js';
import * as plain from './landmark-reference.js';

const project = ([x, z]) => [x, z], slope = (x, z) => 0.013 * x - 0.021 * z;
const bits = array => `${array.constructor.name}:${Buffer.from(array.buffer, array.byteOffset, array.byteLength).toString('hex')}`;

function packed({geometry, finishes, tiers}) {
  const attributes = Object.entries(geometry.attributes).map(([name, {array, itemSize, normalized}]) => [name, itemSize, normalized, bits(array)]);
  return {attributes, index: bits(geometry.index.array), groups: geometry.groups, range: geometry.drawRange, finishes, tiers};
}
function same(parts, message, origin = [12.25, -340.7]) {
  const spec = {target: 'm', origin, parts};
  for (const options of [{}, {tiers: true}, {tiers: [3, 1]}, {dropBelow: 0.5}, {dropBelow: 0.5, tiers: true}, {dropBelow: 1e6}]) {
    const args = [spec, project, slope, [7.5, -3.25], options];
    assert.deepEqual(packed(landmarkGeometry(...args)), packed(plain.landmarkGeometry(...args)), `${message} ${JSON.stringify(options)}`);
  }
}

// A repeatable random number below `n`.
function randomFrom(seed) {
  let state = seed >>> 0;
  return n => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 2 ** 32 * n);
  };
}
const mesh = (vertices, faces, more = {}) => ({kind: 'mesh', color: '#a0522d', vertices, faces, ...more});
const quad = (x, y, z, w, h) => [[x, y, z], [x + w, y, z], [x + w, y + h, z], [x, y + h, z]];

test('every kind of part, alone and together, turned and moved', () => {
  for (const [name, part] of Object.entries(PARTS)) same([part], name);
  same(modelSpec('m').parts, 'all parts');
  same(texturedSpec('t').parts, 'a finish and none');
  same([PARTS.panels, {...PARTS.hall, yaw: 0.7}, {...PARTS.panels, yaw: -2.1, center: [3, 1, -4]}], 'turned');
  same([{kind: 'fascia-letters', text: 'ŠILAS 8', height: 1.2, color: '#ffffff', center: [0, 4, 2], yaw: 0.4}, PARTS.rail], 'letters');
});

test('meshes with shared vertices, holes, degenerate and repeated faces', () => {
  const box = [0, 1].flatMap(z => [[0, 0, z], [2, 0, z], [2, 3, z], [0, 3, z]]);
  const shared = mesh(box, [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [3, 7, 6], [3, 6, 2]]);
  same([shared], 'corners shared by faces of different directions');
  // A wall with a window: the ring between an outer and an inner square.
  const ring = [...quad(0, 0, 0, 4, 3), ...quad(1, 1, 0, 1, 1)];
  same([mesh(ring, [0, 1, 2, 3].flatMap(i => [[i, (i + 1) % 4, 4 + (i + 1) % 4], [i, 4 + (i + 1) % 4, 4 + i]]))], 'a hole');
  same([mesh(quad(0, 0, 0, 1, 1), [[0, 0, 1], [1, 2, 2], [3, 1, 3], [2, 2, 2], [0, 1, 2], [0, 1, 2], [2, 1, 0]])], 'corners used twice');
  same([mesh([[0, 0, 0], [1, 0, 0], [2, 0, 0], [0, 0, 0]], [[0, 1, 2], [0, 1, 3]])], 'no area');
  same([mesh([...quad(0, 0, 0, 1, 1), [50, 50, 50]], [[0, 1, 2]])], 'vertices of no face');
  same([mesh([[-0, 0, -0], [0.0004, 0, 0], [0, 1, 0], [1, 0, -0.0004]], [[0, 2, 3], [1, 2, 3]])], 'vertices within a millimetre');
});

test('elements at the bounds of the detail tiers', () => {
  // The size is compared in doubles, as the tile has it.
  for (const size of LANDMARK_TIER_SIZES) for (const x of [0, 3.3, -41.7]) {
    same([PARTS.hall, mesh(quad(x, 0.1, 0.7, size, size), [[0, 1, 2], [0, 2, 3]]), mesh(quad(x, 9, x, 3 * size, size), [[0, 1, 2], [0, 2, 3]])], `${size} m at ${x}`);
  }
});

test('empty models and parts', () => {
  same([], 'no parts');
  same([mesh([], [])], 'an empty mesh');
  same([mesh([], []), PARTS.hall, mesh([[1, 2, 3]], [])], 'empty meshes beside a part');
  same([{...PARTS.wire, end: PARTS.wire.start}, PARTS.slab], 'a beam of no length');
  same([{kind: 'fascia-letters', text: ' ', height: 1, color: '#ffffff'}, PARTS.slab], 'a sign of one space');
});

test('light and several finishes', () => {
  const lights = ['window', 'cool wash', 'warm wash', 'warm aperture', 'unknown', undefined];
  const parts = lights.map((illumination, i) => ({...PARTS[['panels', 'hall', 'mast', 'panels', 'ball', 'wire'][i]], illumination}));
  same(parts, 'every role');
  const finishes = ['paving', undefined, 'marking', 'asphalt', 'paving', ''];
  same(finishes.map((street_finish, i) => ({...parts[i], street_finish})), 'finishes in turn, with light');
  same([{...PARTS.panels, street_finish: ''}, {...PARTS.hall, street_finish: null}, PARTS.rail], 'finishes that are no finish');
});

test('random models', () => {
  for (let seed = 1; seed <= 150; seed++) {
    const random = randomFrom(seed), pick = list => list[random(list.length)];
    // Few distinct coordinates, so that vertices and whole faces fall together.
    const number = () => pick([random(4), random(4000) / 1000, -random(300) / 7, random(3) + 0.0004]);
    const parts = Array.from({length: 1 + random(6)}, () => {
      const more = {color: pick(['#ffffff', '#123456', '#a0522d']), ...(random(4) ? {} : {illumination: pick(['window', 'warm wash'])}),
        ...(seed % 5 || random(2) ? {} : {street_finish: pick(['paving', 'marking'])}), ...(random(3) ? {} : {yaw: random(600) / 100}), ...(random(3) ? {} : {center: [number(), number(), number()]})};
      if (!random(4)) return {...pick(Object.values(PARTS)), ...more};
      const vertices = Array.from({length: 1 + random(40)}, () => [number(), number(), number()]);
      return mesh(vertices, Array.from({length: random(60)}, () => [0, 1, 2].map(() => random(vertices.length))), more);
    });
    same(parts, `seed ${seed}`, [random(2000) - 1000.37, random(2000) - 999.1]);
  }
});

test('an index of 16 bits up to 65535 vertices and of 32 above', () => {
  const strip = count => mesh(Array.from({length: count}, (_, i) => [i >> 1, i & 1, 0]), Array.from({length: count - 2}, (_, i) => [i, i + 1, i + 2]));
  for (const counts of [[65535], [65536], [65537], [40000, 30000]]) {
    const args = [{origin: [0, 0], parts: counts.map(strip)}, project, slope, [0, 0], {tiers: true}];
    const made = landmarkGeometry(...args);
    assert.deepEqual(packed(made), packed(plain.landmarkGeometry(...args)), counts.join());
    assert.equal(made.geometry.index.array.constructor, counts.reduce((a, b) => a + b) > 65535 ? Uint32Array : Uint16Array);
  }
});

test('elements of a mesh and their sizes', () => {
  const random = randomFrom(9);
  for (let round = 0; round < 200; round++) {
    const vertices = Array.from({length: random(50)}, () => [random(8) / 2, random(3) + random(3) * 0.0004, random(5) - 2]);
    // Some triangles name a vertex the mesh does not have.
    const faces = Array.from({length: random(40)}, () => [0, 1, 2].map(() => random(vertices.length + 1)));
    const [made, expected] = [meshElements(vertices.flat(), faces.flat()), plain.meshElements(vertices, faces.flat())];
    assert.equal(made.count, expected.count);
    assert.deepEqual(made.triangleElement, expected.triangleElement);
    assert.deepEqual(made.sizes, expected.sizes);
  }
  const line = new Float64Array([0, 0, 0, 3, 0, 0, 9, 9, 9]);
  for (const [count, at] of [[0, null], [1, null], [3, null], [2, [2, 0]], [3, [1, 1, 1]]]) assert.equal(orientedSecondExtent(line, count, at), plain.orientedSecondExtent(line, count, at));
});
