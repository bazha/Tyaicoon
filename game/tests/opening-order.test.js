// SPDX-License-Identifier: GPL-3.0-or-later
// The order in which the tiles of a view load, and what the opening waits for.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {createTileManager} from '../src/tiles.js';

function field(options = {}) {
  const tiles = [];
  for (let column = -10; column < 10; column++) for (let row = -10; row < 10; row++) tiles.push({column, row, file: `${column},${row}.json`, bytes: 1000});
  const built = new Map();
  const manager = createTileManager({
    manifest: {version: 3, origin: [0, 0], bbox: [-.02, -.02, .02, .02], tile_size_m: 125, tiles}, now: () => 0, maxParentLevel: 2,
    fetchJson: async url => ({url}),
    builder: {build: ({url}) => new Promise(resolve => built.set(url.split('/').pop(), () => resolve({group: new THREE.Group(), bytes: 500}))),
      buildParent: () => new Promise(() => {})},
    baseUrl: 'https://example.test/', maxFetches: 100, ...options});
  const camera = new THREE.PerspectiveCamera(42, 0.6, 1, 8000), target = new THREE.Vector3(0, 0, 0);
  camera.position.set(0, 300, 300);
  camera.lookAt(target);
  camera.updateMatrixWorld(true);
  camera.userData.viewportHeight = 1100;
  return {manager, built, camera, target};
}

test('tiles whose ground is in view load before those that only a tall box brings in', () => {
  const {manager, camera, target} = field();
  manager.update(camera, target, 900);
  const frustum = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
  const seen = manager.wanted().map(({square: [x0, z0, x1, z1]}) => frustum.intersectsBox(new THREE.Box3(new THREE.Vector3(x0, -15, z0), new THREE.Vector3(x1, 25, z1))));
  const first = seen.indexOf(false);
  assert.ok(first > 4 && first < seen.length, `${first} of ${seen.length}`);
  assert.ok(seen.slice(first).every(visible => !visible));
  // Within each part the nearest comes first, and nothing is left out.
  const near = manager.wanted().map(record => record.box.distanceToPoint(camera.position));
  for (const part of [near.slice(0, first), near.slice(first)]) assert.deepEqual(part, [...part].sort((a, b) => a - b));
  manager.dispose();
});

test('the opening goes on with the first tile that is ready, whichever it is', async () => {
  const {manager, built, camera, target} = field();
  manager.update(camera, target, 900);
  const wave = manager.wanted().slice(0, 4).map(record => record.key);
  let any = false, all = false;
  manager.whenBuilt(wave, {any: true}).then(() => { any = true; });
  manager.whenBuilt(wave).then(() => { all = true; });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  await settle();
  assert.deepEqual([any, all], [false, false]);
  built.get(wave[2] + '.json')();
  for (let i = 0; i < 5; i++) await settle();
  assert.deepEqual([any, all], [true, false]);
  for (const key of wave) built.get(key + '.json')();
  for (let i = 0; i < 5; i++) await settle();
  assert.equal(all, true);
  assert.equal(manager.whenBuilt(wave, {any: true}), null);
  manager.dispose();
});

test('a tile that failed does not open the viewer on nothing, unless they all did', async t => {
  t.mock.method(console, 'error', () => {});
  const fail = new Map();
  const {manager, camera, target} = field({retryFailedMs: 1e6,
    builder: {build: ({url}) => new Promise((resolve, reject) => { fail.set(url.split('/').pop(), () => reject(new Error('gone'))); }),
      buildParent: () => new Promise(() => {})}});
  manager.update(camera, target, 900);
  const wave = manager.wanted().slice(0, 3).map(record => record.key);
  let any = false;
  manager.whenBuilt(wave, {any: true}).then(() => { any = true; });
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };
  await settle();
  fail.get(wave[0] + '.json')();
  await settle();
  assert.equal(any, false);
  for (const key of wave.slice(1)) fail.get(key + '.json')();
  await settle();
  assert.equal(any, true);
  manager.dispose();
});
