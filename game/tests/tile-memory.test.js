// SPDX-License-Identifier: GPL-3.0-or-later
// What a phone expects a tile to cost before it is built: the build's estimate (`memory_bytes`, harness/tile_memory.py), and
// for a bundle without it the size of the file, as before.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {LEAF_MEMORY_MARGIN, createTileManager, leafCost, parentCostModel, parentEnvelope, parentGroundBytes} from '../src/tiles.js';
import {dropSize, groundWindow} from '../src/hlod.js';

const MB = 1048576;

test('a leaf costs its estimate with a margin, or twenty bytes per byte of its file without one', () => {
  assert.equal(leafCost({bytes: 5 * MB, memory_bytes: 4 * MB}), 4 * MB * LEAF_MEMORY_MARGIN);
  for (const memory_bytes of [undefined, null, 0, -1, NaN, Infinity, 'much']) assert.equal(leafCost({bytes: 100, memory_bytes}), 2000);
  assert.equal(leafCost({}), null);
});

test('a parent sums the estimates of its leaves only when all have one', () => {
  const leaves = [1, 2, 3, 4].map(n => ({bytes: 100000 * n, memory_bytes: n * MB}));
  assert.equal(parentEnvelope(1, leaves, 500), parentGroundBytes(1, 500) + 6 * MB);
  for (const level of [1, 2, 3]) {
    assert.equal(parentEnvelope(level, [...leaves, {bytes: 5}], 500), parentCostModel(level, 1000005));
    assert.equal(parentEnvelope(level, leaves.map(({bytes}) => ({bytes})), 500), parentCostModel(level, 1000000));
  }
  assert.equal(parentEnvelope(1, [], 500), parentCostModel(1, 0));
  // Its ground and light field alone: 1024 texels and 0.8 m on a phone at 500 m tiles, much less at 125 m.
  assert.equal(Math.round(parentGroundBytes(1, 500) / MB), 12);
  assert.equal(Math.round(parentGroundBytes(2, 500) / MB), 21);
  assert.ok(parentGroundBytes(2, 125) < 4 * MB);
});

// Four leaves of 500 m in view under a ceiling of 2000 bytes.
function phone(entry, options = {}) {
  const tiles = [0, 1, 2, 3].map(column => ({column, row: 0, file: column + '.json', ...entry(column)}));
  const manager = createTileManager({
    manifest: {version: 3, origin: [0, 0], bbox: [-.02, -.02, .02, .02], tile_size_m: 500, tiles}, now: () => 0,
    fetchJson: () => new Promise(() => {}),
    builder: {build: async () => ({group: new THREE.Group(), bytes: 500}), buildParent() { throw new Error('unexpected parent'); }},
    maxParentLevel: 0, budgetBytes: 1500, ceilingBytes: 2000, ...options});
  const camera = new THREE.PerspectiveCamera(80, 4, 1, 8000), target = new THREE.Vector3(1000, 0, 250);
  camera.position.set(1000, 1500, 251);
  camera.lookAt(target);
  camera.updateMatrixWorld(true);
  manager.update(camera, target, 1500);
  const started = [...manager.records.values()].filter(record => record.state === 'fetching').length;
  manager.dispose();
  return started;
}

test('the first tiles a phone starts follow the estimate, whatever the size of the files', () => {
  // The mean cost is unknown until a tile is built, so each counts at its own: 625 with the margin.
  for (const bytes of [1, 5000]) {
    assert.equal(phone(() => ({bytes, memory_bytes: 500})), 4);
    assert.equal(phone(() => ({bytes, memory_bytes: 700})), 3);
  }
  // The last tile may end above the ceiling, but not by more than half of it. The nearest one always starts.
  assert.equal(phone(() => ({bytes: 1, memory_bytes: 1200})), 2);
  assert.equal(phone(() => ({bytes: 1, memory_bytes: 1300})), 1);
  assert.equal(phone(() => ({bytes: 1, memory_bytes: 1e6})), 1);
  // Without estimates as before: twenty bytes per byte, and the last may end above.
  assert.equal(phone(() => ({bytes: 80})), 2);
  assert.equal(phone(() => ({bytes: 5000})), 1);
  assert.equal(phone(column => ({bytes: 80, ...(column ? {memory_bytes: 1} : {})})), 4);
});

test('at the opening only parents with room beyond the nearer tiles download their inputs', () => {
  // A row of 40 leaves of 125 m looked at from its west end: leaves near the eye, then parents.
  const row = extra => Array.from({length: 40}, (_, column) => ({column, row: 0, file: column + '.json', bytes: 100000, ...extra}));
  const inputs = (tiles, options = {}) => {
    let urls = null;
    const manager = createTileManager({manifest: {version: 3, origin: [0, 0], bbox: [-.05, -.05, .05, .05], tile_size_m: 125, tiles},
      now: () => 0, maxParentLevel: 2, budgetBytes: 136 * MB, ceilingBytes: 192 * MB, startAllowanceBytes: 40 * MB,
      builder: {build() {}, buildParent() {}, prefetch(parents) { urls = parents.flatMap(parent => parent.urls).length; }}, ...options});
    const camera = new THREE.PerspectiveCamera(42, 1, 1, 9000), target = new THREE.Vector3(1500, 0, 62);
    camera.position.set(-200, 150, 63);
    camera.lookAt(target);
    camera.updateMatrixWorld(true);
    camera.userData.viewportHeight = 1500;
    manager.prefetchFor(camera, target, 4000);
    manager.dispose();
    return urls;
  };
  const all = inputs(row({memory_bytes: MB}));
  assert.ok(all >= 20, String(all));
  const heavy = inputs(row({memory_bytes: 14 * MB}));
  assert.ok(heavy < all / 2, String(heavy));
  // Without a ceiling, and for a bundle without estimates, nothing is held back by what is nearer.
  assert.equal(inputs(row({memory_bytes: 14 * MB}), {ceilingBytes: Infinity}), all);
  assert.equal(inputs(row({})), all);
});

test('the ground texture of a parent is never wider than its envelope allows', () => {
  for (const tileSize of [60, 125, 250, 500]) for (const level of [1, 2, 3]) {
    const size = tileSize * 2 ** level, scale = Math.min(1.6, 1 / dropSize(level), 1024 / size), extent = 9000;
    const allowed = Math.sqrt((parentGroundBytes(level, tileSize) - Math.min(2048, size / Math.max(0.8, dropSize(level))) ** 2 * 4) * 3 / 16);
    for (let x = 1000; x < 1100; x += .37) {
      const [, painted] = groundWindow(x / extent, (x + size) / extent, Math.ceil(extent * scale));
      assert.ok(painted <= allowed, `${tileSize} m, level ${level}: ${painted} of ${allowed}`);
    }
  }
});
