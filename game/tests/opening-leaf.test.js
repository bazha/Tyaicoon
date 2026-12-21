import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {createTileManager} from '../src/tiles.js';

// A fictional 4 x 4 grid of 125 m leaves seen from 1800 m up: on a short viewport every leaf is merged into a parent.
function rig() {
  const lon = metres => metres / 111320;
  const tiles = [];
  for (let column = 0; column < 4; column++) for (let row = 0; row < 4; row++) tiles.push({column, row,
    file: `${column}-${row}.json`, bytes: 10, bbox: [lon(125 * column), -lon(125 * (row + 1)), lon(125 * (column + 1)), -lon(125 * row)]});
  const built = async () => ({group: new THREE.Group(), bytes: 10});
  const manager = createTileManager({now: () => 0,
    manifest: {version: 3, kind: 'city-tiles', origin: [0, 0], bbox: [0, -lon(500), lon(500), 0], tile_size_m: 125, tiles},
    fetchJson: async () => ({version: 3, buildings: []}), builder: {build: built, buildParent: built}});
  const camera = new THREE.PerspectiveCamera(42, 1, 1, 5000);
  camera.userData.viewportHeight = 900;
  const target = new THREE.Vector3();
  camera.position.set(0, 1800, 1);
  camera.lookAt(target);
  camera.updateMatrixWorld(true);
  return {manager, wanted() { manager.update(camera, target, 5000); return manager.wanted().map(record => record.key); }};
}

test('the opening leaf is held inside a merged home view until the shot ends', () => {
  const {manager, wanted} = rig();
  const before = wanted();
  assert.ok(before.length && before.every(key => key.startsWith('L')), 'the home view is all parents');
  manager.prioritizeOpening(['1,2']);
  const during = wanted();
  assert.equal(during[0], '1,2');
  // Its siblings replace the split parent, so the view has no hole and nothing is drawn twice.
  assert.ok(during.includes('0,2') && during.includes('0,3') && during.includes('1,3'));
  assert.ok(!during.includes('L1:0,1'));
  manager.prioritizeOpening([]);
  assert.deepEqual(wanted(), before);
  manager.dispose();
});

test('an opening leaf outside the district is ignored', () => {
  const {manager, wanted} = rig();
  const before = wanted();
  manager.prioritizeOpening(['40,40']);
  assert.deepEqual(wanted(), before);
  manager.dispose();
});
