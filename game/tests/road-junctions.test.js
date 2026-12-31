import assert from 'node:assert/strict';
import test from 'node:test';
import {computeStreetSpace} from '../src/street-space.js';

const road = (id, coordinates, properties = {}) => ({id, geometry: {type: 'LineString', coordinates},
  properties: {kind: 'road', highway: 'residential', surface: 'asphalt', width: 6, ...properties}});
const bumpy = (x, z) => 0.3 * Math.sin(x * 0.9) + 0.2 * Math.cos(z * 1.3 + x * 0.4);
const build = (features, ground = bumpy) => computeStreetSpace(features, point => point, ground);
const kinds = ['asphalt', 'stone', 'earth', 'gravel', 'pavement'];

// Heights of each carriageway finish over a point in plan. A point on an edge counts.
function over(result, x, z) {
  const found = {};
  for (const {kind, geometry} of result.surfaces) {
    if (!kinds.includes(kind)) continue;
    const p = geometry.attributes.position.array;
    for (let i = 0; i < p.length; i += 9) {
      const [ax, ay, az, bx, by, bz, cx, cy, cz] = p.subarray(i, i + 9);
      const whole = (bx - ax) * (cz - az) - (bz - az) * (cx - ax);
      if (Math.abs(whole) < 1e-7) continue;
      const u = ((bx - x) * (cz - z) - (bz - z) * (cx - x)) / whole, v = ((cx - x) * (az - z) - (cz - z) * (ax - x)) / whole;
      if (Math.min(u, v, 1 - u - v) >= -1e-5) (found[kind] ??= []).push(u * ay + v * by + (1 - u - v) * cy);
    }
  }
  return found;
}
const finishes = (result, x, z) => Object.keys(over(result, x, z)).sort();
const main = [[-20, 0], [0, 0], [20, 0]];

test('a side road ends at the edge of the main one, at its height and without a gap', () => {
  const result = build([road('side', [[0, 0], [3, 20]], {surface: 'dirt'}), road('main', main, {highway: 'tertiary', surface: 'cobblestone'})]);
  for (let x = -3.05; x < 4; x += 0.31) for (const z of [-2.9, -1, 0.3, 1.7, 2.95]) assert.deepEqual(finishes(result, x, z), ['stone']);
  assert.deepEqual(finishes(result, 1, 3.05), ['earth']);
  for (let x = -2; x < 3; x += 0.17) {
    const {stone, earth} = over(result, x, 3);
    assert.ok(stone && earth, `both finishes reach the edge at ${x}`);
    assert.ok(Math.abs(stone[0] - earth[0]) < 1e-3, `no step at ${x}`);
  }
});

test('a crossing leaves the main road whole and resumes behind it', () => {
  const whole = road('main', main, {highway: 'secondary', surface: 'cobblestone'});
  const result = build([whole, road('side', [[0, -20], [0, 0], [0, 20]], {surface: 'dirt'})]);
  for (const x of [-2.8, 0.1, 2.7]) {
    for (const z of [-2.9, 0.1, 2.9]) assert.deepEqual(finishes(result, x, z), ['stone']);
    for (const z of [-3.1, 3.1, 12]) assert.deepEqual(finishes(result, x, z), ['earth']);
  }
  const strip = features => build(features).surfaces.find(s => s.kind === 'stone').geometry.attributes.position.array;
  const alone = strip([whole]);
  assert.deepEqual(strip([whole, road('side', [[0, -20], [0, 0], [0, 20]], {surface: 'dirt'})]).subarray(0, alone.length), alone);
});

test('at a crossing the higher class goes on whatever its finish', () => {
  const result = build([road('main', main, {highway: 'tertiary', surface: 'dirt'}), road('side', [[0, -20], [0, 0], [0, 20]], {surface: 'cobblestone'})]);
  assert.deepEqual(finishes(result, 0.1, 2.9), ['earth']);
  assert.deepEqual(finishes(result, 0.1, 3.1), ['stone']);
});

test('a road that ends on one running through stops at its edge, whatever their classes', () => {
  const result = build([road('main', main, {highway: 'service', width: 4}), road('end', [[0, 0], [0, 20]], {surface: 'dirt'})]);
  for (const x of [-2.9, 0.1, 2.9]) {
    assert.deepEqual(finishes(result, x, 0.1), ['asphalt']);
    assert.deepEqual(finishes(result, x, 2.1), ['earth']);
    assert.deepEqual(finishes(result, x, -2.1), []);
  }
  // A street whose finish changes at the node of a side road does not end there.
  const changed = build([road('stone', [[-20, 0], [0, 0]], {highway: 'primary', surface: 'cobblestone'}),
    road('dirt', [[0, 0], [20, 0]], {highway: 'primary', surface: 'dirt'}), road('side', [[0, 0], [0, 20]], {surface: 'dirt'})]);
  assert.deepEqual(finishes(changed, -0.5, 2.5), ['stone']);
});

test('at equal class the road that runs through goes on, else the better paved one', () => {
  const dirt = {surface: 'dirt'}, stone = {surface: 'cobblestone'};
  const joined = [road('west', [[-20, 0], [0, 0]], dirt), road('east', [[0, 0], [20, 0]], dirt)];
  for (const through of [[road('main', main, dirt)], joined]) {
    const result = build([road('side', [[0, 0], [0, 20]], stone), ...through]);
    assert.deepEqual(finishes(result, 0.1, 2.9), ['earth']);
    assert.deepEqual(finishes(result, 0.1, 3.1), ['stone']);
  }
  const crossing = build([road('main', main, dirt), road('side', [[0, -20], [0, 0], [0, 20]], stone)]);
  for (const z of [-3.1, 0.1, 3.1]) assert.deepEqual(finishes(crossing, 0.1, z), ['stone']);
  assert.deepEqual(finishes(crossing, 3.1, 0.1), ['earth']);
});

test('roads of one finish and a road that merely ends keep every triangle', () => {
  const side = [[0, 0], [3, 20]];
  // Without a cut each road is its own strip, and the junction disc follows the first widest road.
  const same = build([road('main', main, {highway: 'tertiary'}), road('side', side)]).surfaces.find(s => s.kind === 'asphalt');
  const count = coordinates => build([road('one', coordinates)]).surfaces.find(s => s.kind === 'asphalt').geometry.attributes.position.count;
  assert.equal(same.geometry.attributes.position.count, count(main) + count(side) + 36);
  const end = [[40, 9], [60, 9]];
  const positions = features => build(features).surfaces.find(s => s.kind === 'earth').geometry.attributes.position.array;
  assert.deepEqual(positions([road('main', main), road('end', end, {surface: 'dirt'})]), positions([road('end', end, {surface: 'dirt'})]));
});

test('a road on another level is not cut', () => {
  const lower = road('lower', [[0, -20], [0, 20]], {surface: 'dirt', highway: 'service'});
  const kept = build([lower]).surfaces.find(s => s.kind === 'earth').geometry.attributes.position.array;
  for (const properties of [{bridge: true, layer: '1'}, {bridge: true}, {layer: '1'}]) {
    const result = build([lower, road('bridge', main, {highway: 'primary', ...properties})]);
    assert.deepEqual(result.surfaces.find(s => s.kind === 'earth').geometry.attributes.position.array, kept);
  }
});

test('a neighbouring tile draws the same cut from its context copy', () => {
  const side = {...road('side', [[0, 0], [3, 20]], {surface: 'dirt'}), order: 2};
  const strong = {...road('main', main, {highway: 'tertiary', surface: 'cobblestone'}), order: 1};
  const earth = features => build(features).surfaces.find(s => s.kind === 'earth').geometry.attributes.position.array;
  const alone = build([side, {...strong, context: true}]);
  assert.equal(alone.surfaces.some(s => s.kind === 'stone'), false);
  assert.deepEqual(earth([side, {...strong, context: true}]), earth([strong, side]));
});

test('on flat ground a cut road keeps the street height', () => {
  const side = road('side', [[0, 0], [0, 20]], {surface: 'gravel'}), flat = () => 0;
  const height = features => over(build(features, flat), 0.1, 5).gravel[0];
  assert.ok(Math.abs(height([road('main', main, {highway: 'tertiary'}), side]) - height([side])) < 1e-6);
});

test('the paving pattern of a cut road follows the way as before', () => {
  const side = road('side', [[0, 0], [3, 20]], {surface: 'sett'});
  const result = build([road('main', main, {highway: 'tertiary'}), side]);
  const {geometry, features, ends} = result.surfaces.find(s => s.kind === 'stone');
  assert.deepEqual(features.map(f => f.id), ['side']);
  const p = geometry.attributes.position.array, uv = geometry.attributes.uv.array, long = Math.hypot(3, 20);
  for (let i = 0; i < ends[0] * 3; i++) {
    const x = p[i * 3], z = p[i * 3 + 2];
    assert.ok(Math.abs(uv[i * 2] - (3 * z - 20 * x) / long / 1.5) < 1e-4);
    assert.ok(Math.abs(uv[i * 2 + 1] - (3 * x + 20 * z) / long / 1.5) < 1e-4);
  }
});

test('a loose track comes down to the edge of any road, a cycleway stays above it', () => {
  const path = properties => road('path', [[0, 0], [0, 20]], {kind: 'path', width: 3, ...properties});
  const street = road('main', main, {highway: 'service'});
  const track = build([path({highway: 'track', surface: 'ground'}), street]);
  for (const z of [0.1, 1.5, 2.9]) assert.deepEqual(finishes(track, 0.1, z), ['asphalt']);
  const {asphalt, earth} = over(track, 0.1, 3);
  assert.ok(Math.abs(asphalt[0] - earth[0]) < 1e-3);
  const cycle = features => build(features).surfaces.find(s => s.kind === 'cycle').geometry.attributes.position.array;
  assert.deepEqual(cycle([path({highway: 'cycleway'}), street]), cycle([path({highway: 'cycleway'})]));
});
