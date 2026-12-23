// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {createRailDmu} from '../src/rail-dmu.js';

const pose = z => ({x: 0, y: z * .05, z, yaw: 0});

test('single double-ended unit follows the bogies and scales to the profile', () => {
  const scene = new THREE.Scene();
  const train = createRailDmu({scene, profile: {consist: {length_m: 26.4, width_m: 3, height_m: 4.2}}});
  const offsets = [];
  train.update(z => { offsets.push(z); return pose(z); });
  assert.deepEqual(offsets, [-8.4, 8.4]);
  const dir = new THREE.Vector3(0, 0, 1).transformDirection(train.group.matrix);
  assert.ok(Math.abs(dir.y / dir.z - .05) < 1e-6);
  assert.ok(train.group.children.every(m => m.isInstancedMesh));
  assert.ok(train.group.children.length < 20);
  train.update(() => { throw Error('hidden'); }, 0, false);
  assert.equal(train.group.visible, false);
  train.dispose();
  assert.equal(scene.children.length, 0);
});

test('only platform-side door leaves move and unchanged parts stay uploaded', () => {
  const train = createRailDmu({scene: new THREE.Scene(), profile: {side: -1}});
  train.update(pose);
  const closed = train.group.children.map(m => Array.from(m.instanceMatrix.array));
  train.update(pose, 1);
  let moved = 0;
  train.group.children.forEach((m, j) => {
    const a = m.instanceMatrix.array;
    for (let i = 0; i < a.length; i += 16) {
      if (Math.abs(a[i + 14] - closed[j][i + 14]) > 1e-5) {
        moved++;
        assert.ok(a[i + 12] < 0);
      }
    }
  });
  assert.equal(moved, 8);
  const versions = train.group.children.map(m => m.instanceMatrix.version);
  train.update(pose, 1);
  assert.deepEqual(train.group.children.map(m => m.instanceMatrix.version), versions);
  train.dispose();
});

test('reversing swaps the illuminated ends', () => {
  const train = createRailDmu({scene: new THREE.Scene()});
  train.update(pose, 0, true, 1);
  const before = train.group.children.map(m => Array.from(m.instanceMatrix.array));
  train.update(pose, 0, true, -1);
  let changed = 0;
  train.group.children.forEach((m, j) => {
    const a = m.instanceMatrix.array;
    for (let i = 0; i < a.length; i += 16) {
      if (Math.abs(a[i] - before[j][i]) > 1e-4) changed++;
    }
  });
  assert.equal(changed, 18);  // Sixteen marker lights plus two cab displays.
  train.dispose();
});
