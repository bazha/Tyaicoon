// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {appendOrdinaryBuilding} from '../src/building-fabric.js';
import {validRoofCapRows, validRoofHousingRows} from '../src/fabric-roofs.js';
import {computeTile} from '../src/geometry.js';
import {wrapV1} from '../src/tile-build.js';

const block = [[10, 20], [50, 20], [50, 44], [10, 44]];
const units = [[1, 2, 1.4, .8, 0], [-3, 1, 1.6, 1, 30]];
function build(roof_fixtures, {outer = block, holes = [], family = 'panel-balcony', roof = 'flat',
  height_m = 15, roof_plan, roof_caps, roof_housings, roof_muted_lids, ...detail} = {}) {
  const ring = points => points.map(p => new THREE.Vector2(...p));
  const shape = new THREE.Shape(ring(outer));
  shape.holes = holes.map(hole => new THREE.Path(ring(hole)));
  const properties = {height_m, roof_plan, fabric: {family, roof, roof_fixtures, roof_caps, roof_housings, roof_muted_lids}};
  const out = {positions: [], uvs: [], colors: []};
  const part = appendOrdinaryBuilding({id: 'block', properties}, shape, 5, () => 5, out, [6, 4], detail);
  return {...out, part};
}

test('flat roof units share the roof surface batch and preserve the deck and height budget', () => {
  const plain = build();
  const {part, positions, colors, uvs} = build(units);
  assert.equal(plain.part.end - plain.part.surfaceStart, 6 + 54);
  assert.equal(part.end - part.surfaceStart, 6 + 2 * 30);
  assert.equal(part.roofDeckY, plain.part.roofDeckY);
  assert.equal(part.roofFinish, plain.part.roofFinish);
  const start = part.surfaceStart + 6;
  for (const [actual, baseline, stride] of [[positions, plain.positions, 3], [colors, plain.colors, 3], [uvs, plain.uvs, 2]]) {
    assert.deepEqual(actual.slice(0, start * stride), baseline.slice(0, start * stride));
    assert.equal(actual.length, part.end * stride);
    assert.ok(actual.every(Number.isFinite));
  }
  for (const [index, [east, north, width, depth, angle]] of units.entries()) {
    const first = (start + index * 30) * 3;
    const points = Array.from({length: 30}, (_, i) => new THREE.Vector3().fromArray(positions, first + i * 3));
    const [a, b, c] = points.slice(-6);
    const middle = a.clone().lerp(c, .5);
    assert.ok(Math.abs(middle.x - (30 + east)) < 1e-8);
    assert.ok(Math.abs(middle.z + (32 + north)) < 1e-8);
    assert.ok(Math.abs(a.distanceTo(b) - width) < 1e-8);
    assert.ok(Math.abs(b.distanceTo(c) - depth) < 1e-8);
    assert.ok(Math.abs(Math.atan2(a.z - b.z, b.x - a.x) - angle * Math.PI / 180) < 1e-8);
    assert.ok(new THREE.Triangle(a, b, c).getNormal(new THREE.Vector3()).y > .99);
    assert.equal(Math.min(...points.map(p => p.y)), part.roofDeckY);
    assert.ok(a.y > part.roofDeckY && a.y <= 20);
    assert.ok(colors[first] < colors[first + 24 * 3]);
  }
});

test('distance filters each reviewed unit by width and never brings back generic plant', () => {
  for (const [options, count] of [[{dropBelow: 1.6}, 1], [{dropBelow: 2}, 0], [{roofGrid: 4}, 0]]) {
    const {part} = build(units, options);
    assert.equal(part.end - part.surfaceStart, 6 + 30 * count);
    assert.equal(part.roofDeckY, build(undefined, options).part.roofDeckY);
    assert.deepEqual(build([units[0], units[0]], options), build(undefined, options));
  }
});

test('parallel diagonal units can share bounding boxes without overlapping', () => {
  const rows = [[0, 0, 4, .4, 45], [0, 1, 4, .4, 45]];
  const {part} = build(rows, {outer: [...block].reverse()});
  assert.equal(part.end - part.surfaceStart, 6 + 2 * 30);
});

test('checked units can cross triangulation seams on a broad stepped roof', () => {
  const outer = Array.from({length: 11}, (_, i) => [i * 4, i % 2])
    .concat(Array.from({length: 11}, (_, i) => [40 - i * 4, 12 + i % 2]));
  const plain = build(undefined, {outer});
  const near = build(units, {outer});
  assert.equal(near.part.end - near.part.surfaceStart, 20 * 3 + units.length * 30);
  assert.equal(plain.part.end - plain.part.surfaceStart, 20 * 3);
  assert.equal(near.part.roofDeckY, plain.part.roofDeckY - .8);
  const far = build(units, {outer, dropBelow: 6, roofGrid: 8});
  assert.equal(far.part.roofDeckY, near.part.roofDeckY);
  assert.equal(far.part.end - far.part.surfaceStart, 20 * 3);
  assert.deepEqual(build([units[0], units[0]], {outer}), plain);
  assert.deepEqual(build(units, {outer, roof_plan: {runs: []}}), build(undefined, {outer, roof_plan: {runs: []}}));
});

test('roof plans, pitched roofs, short, narrow and ineligible buildings keep their original fittings', () => {
  for (const options of [{roof_plan: {runs: [{rise_m: .45}]}}, {roof: 'gabled', family: 'brick'},
    {height_m: 7}, {outer: [[0, 0], [20, 0], [20, 5], [0, 5]]}, {family: 'service'}]) {
    assert.deepEqual(build([[0, 0, 1, 1, 0]], options), build(undefined, options));
  }
});

test('malformed, overlapping or overhanging groups fall back as a whole', () => {
  const plain = build();
  const grid = Array.from({length: 49}, (_, i) => [i % 7 - 3, Math.floor(i / 7) - 3, .4, .4, 0]);
  assert.equal(build(grid.slice(0, 48)).part.end - plain.part.surfaceStart, 6 + 48 * 30);
  for (const rows of [null, [], {}, grid, [units[0], null], [[0, 0, 1, 1]], [[0, 0, 1, 1, 0, 0]],
    [[0, '0', 1, 1, 0]], [[0, 0, 1, .39, 0]], [[0, 0, 1, 1, Infinity]], [[0, 0, 1, NaN, 0]],
    [[0, 0, 5.1, 1, 0]], [[0, 0, 1, 2, 0]], [units[0], [19, 0, 2, 2, 45]],
    [[0, 0, 4, .4, 45], [0, 0, 4, .4, -45]], [units[0], units[0]]]) {
    assert.deepEqual(build(rows), plain);
  }
});

const caps = [[-6, -2, .4], [4, -3, 1]];

test('round caps have narrow stems, a shaded underside and a flat snow-bearing lid', () => {
  const before = build(units);
  const added = build(units, {roof_caps: caps});
  const {part, positions, colors} = added;
  assert.deepEqual({...part, end: before.part.end}, before.part);
  for (const key of ['positions', 'colors', 'uvs']) {
    assert.deepEqual(added[key].slice(0, before[key].length), before[key]);
    assert.ok(added[key].every(Number.isFinite));
  }
  assert.equal(part.end - before.part.end, caps.length * 210);
  for (const [i, [east, north, diameter]] of caps.entries()) {
    const first = (before.part.end + 210 * i) * 3;
    const points = Array.from({length: 210}, (_, j) => new THREE.Vector3().fromArray(positions, first + j * 3));
    const top = 20 - .8 + Math.min(.8, diameter);
    let up = 0, down = 0;
    for (const p of points) {
      const radius = Math.hypot(p.x - 30 - east, p.z + 32 + north);
      assert.ok(radius <= diameter / 2 + 1e-8);
      if (p.y === part.roofDeckY) assert.ok(Math.abs(radius - diameter / 4) < 1e-8);
    }
    assert.equal(Math.max(...points.map(p => p.y)), top);
    assert.equal(Math.min(...points.map(p => p.y)), part.roofDeckY);
    for (let j = 0; j < points.length; j += 3) {
      const triangle = new THREE.Triangle(...points.slice(j, j + 3));
      const normal = triangle.getNormal(new THREE.Vector3());
      assert.ok(triangle.getArea() > 0);
      if (normal.y > .28) {
        assert.equal(triangle.a.y, top);
        assert.ok(normal.y > .99);
        up++;
      } else if (normal.y < -.99) {
        assert.ok(colors[first + 3 * j] < colors[first]);
        down++;
      } else assert.equal(Math.abs(normal.y), 0);
    }
    assert.equal(up, 10);
    assert.equal(down, 20);
  }
});

test('invalid caps cannot remove existing units or place fittings on an unreviewed roof', () => {
  const base = build(units);
  assert.deepEqual(build(undefined, {roof_caps: caps}), build());
  assert.deepEqual(build([], {roof_caps: caps}), build());
  const eight = Array.from({length: 8}, (_, i) => [i - 4, -6, .5]);
  assert.ok(validRoofCapRows(eight));
  assert.equal(build(units, {roof_caps: eight}).part.end - base.part.end, 8 * 210);
  for (const rows of [[], null, {}, [null], [...eight, caps[0]], [[0, 0, .39]], [[0, 0, 1.01]],
    [[0, 0]], [[0, 0, 1, 0]], [[NaN, 0, 1]], [[0, Infinity, .7]], [[0, 0, '1']]]) {
    assert.equal(validRoofCapRows(rows), false);
    assert.deepEqual(build(units, {roof_caps: rows}), base);
  }
  for (const other of [[1, 2, .6], [-3, 1, .6], [19.5, 0, 1], [4.6, -2.4, .5]]) {
    assert.deepEqual(build(units, {roof_caps: [caps[1], other]}), base);
  }
  const holes = [[[34.2, 29], [34.3, 29], [34.3, 29.1], [34.2, 29.1]]];
  assert.deepEqual(build(units, {roof_caps: caps, holes}), build(units, {holes}));
});

test('parent views filter caps by diameter after checking the whole group', () => {
  for (const [options, count] of [[{dropBelow: .5}, 1], [{dropBelow: 1}, 1], [{dropBelow: 1.5}, 0], [{roofGrid: 4}, 0]]) {
    const before = build(units, options);
    const after = build(units, {...options, roof_caps: caps});
    assert.equal(after.part.end - before.part.end, 210 * count);
    if (!count) assert.deepEqual(after, before);
    assert.deepEqual(build(units, {...options, roof_caps: [caps[1], [4, -3, .4]]}), before);
  }
});

const housings = [[10, 4, 8, 3, 30], [-10, 4, 4, 2, -15]];

test('only selected fixture lids change colour and their indices survive distance filtering', () => {
  const grey = new THREE.Color('#989e9b');
  for (const [detail, indices, visible] of [
    [{}, [1], [1]], [{}, [0, 1], [0, 1]], [{dropBelow: 1.5}, [1], [0]],
    [{dropBelow: 1.5}, [0], []], [{dropBelow: 2}, [0, 1], []], [{roofGrid: 4}, [0, 1], []],
  ]) {
    const options = {roof_caps: caps, roof_housings: housings, ...detail};
    const expected = build(units, options);
    for (const i of visible) {
      const start = expected.part.surfaceStart + 6 + 30 * i + 24;
      for (let j = 0; j < 6; j++) grey.toArray(expected.colors, (start + j) * 3);
    }
    assert.deepEqual(build(units, {...options, roof_muted_lids: indices}), expected);
  }
});

test('malformed lid lists and ineligible roofs keep every original colour', () => {
  const before = build(units);
  for (const rows of [null, [], {}, 0, '0', [-1, 0], [1, 0], [0, 0], [0, 2], [0, 1, 2],
    [0, null], [0, '1'], [0, .5], [0, NaN], [0, Infinity], [0, true], [0, ,]]) {
    assert.deepEqual(build(units, {roof_muted_lids: rows}), before);
  }
  for (const options of [{family: 'office'}, {family: 'panel'}, {family: 'rendered'}, {roof_plan: {runs: []}}]) {
    assert.deepEqual(build(units, {...options, roof_muted_lids: [0]}), build(units, options));
  }
  assert.deepEqual(build(undefined, {roof_muted_lids: [0]}), build());
  assert.deepEqual(build([units[0], units[0]], {roof_muted_lids: [0]}), build());
});

test('panel housings keep their roof lip inside the footprint and only the lid faces the snow', () => {
  const options = {roof_caps: caps, height_m: 16.5};
  const before = build(units, options);
  const {part, positions, colors, uvs} = build(units, {...options, roof_housings: housings});
  assert.equal(part.end - before.part.end, 78 * housings.length);
  assert.equal(part.roofDeckY, 21.5 - 2.3);
  assert.equal(part.wallEnd, before.part.wallEnd);
  assert.equal(part.surfaceStart, before.part.surfaceStart);
  assert.deepEqual(uvs.slice(0, before.uvs.length), before.uvs);
  assert.deepEqual(colors.slice(0, before.colors.length), before.colors);
  assert.ok([positions, colors, uvs].every(array => array.every(Number.isFinite)));
  for (const [i, [east, north, width, depth, angle]] of housings.entries()) {
    const first = (before.part.end + 78 * i) * 3;
    const points = Array.from({length: 78}, (_, j) => new THREE.Vector3().fromArray(positions, first + j * 3));
    const [a, b, c] = points.slice(-6);
    const centre = a.clone().lerp(c, .5);
    assert.ok(centre.distanceTo(new THREE.Vector3(30 + east, 21.5, -32 - north)) < 1e-8);
    assert.ok(Math.abs(a.distanceTo(b) - width) < 1e-8);
    assert.ok(Math.abs(b.distanceTo(c) - depth) < 1e-8);
    assert.ok(Math.abs(Math.atan2(a.z - b.z, b.x - a.x) - angle * Math.PI / 180) < 1e-8);
    assert.ok(Math.abs(points[0].distanceTo(points[1]) - (width - .2)) < 1e-8);
    assert.ok(Math.abs(points[18].distanceTo(points[19]) - (depth - .2)) < 1e-8);
    assert.equal(Math.max(...points.map(p => p.y)), 21.5);
    assert.equal(Math.min(...points.map(p => p.y)), part.roofDeckY);
    let up = 0, down = 0;
    for (let j = 0; j < points.length; j += 3) {
      const triangle = new THREE.Triangle(...points.slice(j, j + 3));
      const normal = triangle.getNormal(new THREE.Vector3());
      assert.ok(triangle.getArea() > 0);
      if (normal.y > .99) {
        assert.equal(triangle.a.y, 21.5);
        up++;
      } else if (normal.y < -.99) {
        assert.equal(triangle.a.y, 21.5 - .16);
        down++;
      } else assert.equal(Math.abs(normal.y), 0);
    }
    assert.equal(up, 2);
    assert.equal(down, 8);
  }
});

test('housings require a valid panel layout and leave all other buildings and fittings untouched', () => {
  for (const fixtures of [undefined, [], [units[0], units[0]]]) {
    assert.deepEqual(build(fixtures, {roof_housings: housings}), build(fixtures));
  }
  for (const options of [{family: 'office'}, {family: 'panel'}, {family: 'hall'}, {family: 'rendered'},
    {height_m: 7}, {roof: 'gabled'}, {roof_plan: {runs: []}}]) {
    assert.deepEqual(build(units, {...options, roof_housings: housings}), build(units, options));
  }
  const eight = Array.from({length: 8}, (_, i) => [4.8 * i - 16.8, 7, 4, 2, 0]);
  assert.ok(validRoofHousingRows(eight));
  assert.equal(build(units, {roof_housings: eight}).part.end, build(units).part.end + 8 * 78);
  assert.equal(build(units, {roof_housings: [[0, 7, 12, 5, 0]]}).part.end, build(units).part.end + 78);
  const before = build(units, {roof_caps: caps});
  for (const rows of [[], null, {}, [null], [...eight, housings[0]], [[0, 0, 4, 2]], [[0, 0, 4, 2, 0, 0]],
    [[0, 0, 3.99, 2, 0]], [[0, 0, 12.01, 2, 0]], [[0, 0, 6, 1.99, 0]], [[0, 0, 6, 5.01, 0]],
    [[0, 0, 4, 5, 0]], [[0, 0, 4, '2', 0]], [[NaN, 0, 5, 2, 0]], [[0, 0, 4, 2, Infinity]]]) {
    assert.equal(validRoofHousingRows(rows), false);
    assert.deepEqual(build(units, {roof_caps: caps, roof_housings: rows}), before);
  }
});

test('housings cannot touch a unit, cap, neighbour, courtyard or the perimeter upstand at any LOD', () => {
  for (const detail of [{}, {dropBelow: 2}, {dropBelow: 6}, {dropBelow: 8, roofGrid: 32}]) {
    const options = {...detail, roof_caps: caps};
    const before = build(units, options);
    for (const row of [housings[0], [10, 4, 5, 2, -30], [1, 2, 4, 2, 0], [4, -4.5, 4, 2, 0],
      [-17.9, 0, 4, 2, 0], [-19, 0, 4, 2, 45]]) {
      assert.deepEqual(build(units, {...options, roof_housings: [housings[0], row]}), before);
    }
    const holes = [[[40, 36], [40, 36.1], [40.1, 36.1], [40.1, 36]]];
    assert.deepEqual(build(units, {...options, holes, roof_housings: housings}), build(units, {...options, holes}));
  }
});

test('all panel families keep the same deck through parent culling and stepped roof triangulation', () => {
  for (const family of ['panel-balcony', 'panel-relief', 'panel-loggia', 'panel-tower', 'panel-renovated']) {
    for (const [detail, extra] of [[{}, 156], [{dropBelow: 1}, 60], [{dropBelow: 5}, 30],
      [{dropBelow: 8}, 30], [{dropBelow: 9}, 0], [{dropBelow: 2, roofGrid: 8}, 0]]) {
      const options = {family, roof_caps: caps, ...detail};
      const near = build(units, {...options, roof_housings: housings});
      assert.equal(near.part.roofDeckY, 20 - 2.3);
      assert.equal(near.part.end - build(units, options).part.end, extra);
      assert.equal(near.positions[3 * near.part.surfaceStart + 1], near.part.roofDeckY);
    }
  }
  const outer = Array.from({length: 11}, (_, i) => [i * 4, i % 2])
    .concat(Array.from({length: 11}, (_, i) => [40 - i * 4, 12 + i % 2]));
  const options = {outer, roof_housings: [[10, 0, 8, 3, 0]]};
  assert.equal(build(units, options).part.roofDeckY, 20 - 2.3);
  assert.equal(build(units, {...options, dropBelow: 6, roofGrid: 24}).part.roofDeckY, 20 - 2.3);
});

test('a tile keeps the same material batches and upward normals on the caps and housing covers for snow', () => {
  function tile(roof_fixtures, roof_caps, roof_housings, roof_muted_lids) {
    const ring = [...block, block[0]].map(([x, y]) => [x / 111320, y / 111132]);
    const feature = {id: 'block', type: 'Feature', geometry: {type: 'Polygon', coordinates: [ring]},
      properties: {height_m: 15, floors: 5, fabric: {family: 'panel-balcony', roof: 'flat', roof_fixtures,
        roof_caps, roof_housings, roof_muted_lids}}};
    return computeTile(wrapV1({bbox: [0, 0, .001, .001], buildings: {features: [feature]}}));
  }
  const plain = tile(), reviewed = tile(units, caps);
  assert.deepEqual(reviewed.fabric, plain.fabric);
  assert.deepEqual(reviewed.items.map(i => i.material), plain.items.map(i => i.material));
  const roof = scene => scene.items.find(i => i.material === 'fabric:roof');
  assert.equal(roof(reviewed).ends[0] - roof(plain).ends[0], units.length * 10 + caps.length * 70 - 18);
  const {position, normal} = roof(reviewed).geometry.attributes;
  let up = 0;
  for (let i = 1; i < position.array.length; i += 3) {
    if (position.array[i] > 14.21 && normal.array[i] > .99) up++;
  }
  assert.equal(up, units.length * 6 + caps.length * 30);
  const housed = tile(units, caps, housings);
  assert.deepEqual(housed.fabric, reviewed.fabric);
  assert.deepEqual(housed.items.map(i => i.material), reviewed.items.map(i => i.material));
  assert.equal(roof(housed).ends[0] - roof(reviewed).ends[0], housings.length * 26);
  const attributes = roof(housed).geometry.attributes;
  let lid = 0;
  for (let i = 1; i < attributes.position.array.length; i += 3) {
    if (attributes.position.array[i] === 15 && attributes.normal.array[i] > .99) lid++;
  }
  assert.equal(lid, housings.length * 6);
  const muted = tile(units, caps, housings, [0]);
  assert.deepEqual(muted.items.map(i => i.material), housed.items.map(i => i.material));
  const tinted = roof(muted).geometry.attributes;
  assert.deepEqual(tinted.position.array, attributes.position.array);
  assert.deepEqual(tinted.normal.array, attributes.normal.array);
  assert.notDeepEqual(tinted.color.array, attributes.color.array);
});

test('units cannot cross a recess or cover courtyard edges even when all corners lie on the roof', () => {
  const rows = [[0, 0, 4, 2, 0]];
  const notch = [...block.slice(0, 3), [31, 44], [31, 32.5], [30.5, 32.5], [30.5, 44], block[3]];
  const courtyard = [[30.5, 31.7], [30.5, 32.3], [31, 32.3], [31, 31.7]];
  const opening = [[26, 28], [26, 36], [34, 36], [34, 28]];
  for (const options of [{outer: notch}, {holes: [courtyard]}, {holes: [opening]}]) {
    const plain = build(undefined, options);
    assert.deepEqual(build(rows, options), plain);
    assert.equal(build([[10, 0, 5, 2, 45]], options).part.end, plain.part.end - 54 + 30);
  }
});
