// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {createRailTrain} from '../src/rail-train.js';

test('train follows two railhead poses and releases its resources', () => {
  const scene = new THREE.Scene();
  const train = createRailTrain({scene, profile: {color: '#127799', side: 1}});
  const offsets = [];
  train.update(offset => {
    offsets.push(offset);
    return {x: 100 + offset, y: 3, z: 20, yaw: Math.PI / 2};
  }, 0, true);
  assert.deepEqual(offsets, [-16, -4, 4, 16]);
  assert.equal(train.group.visible, true);
  assert.ok(train.group.children.length < 20);
  assert.ok(train.group.children.every(mesh => mesh.isInstancedMesh));
  for (const mesh of train.group.children) {
    for (const value of mesh.instanceMatrix.array) assert.ok(Number.isFinite(value));
  }
  train.update(() => { throw Error('hidden train must not sample'); }, 0, false);
  assert.equal(train.group.visible, false);
  train.dispose();
  assert.equal(scene.children.length, 0);
});

test('doors slide only on the platform side', () => {
  const scene = new THREE.Scene();
  const train = createRailTrain({scene, profile: {side: 1}});
  const pose = offset => ({x: 0, y: 0, z: offset, yaw: 0});
  train.update(pose, 0);
  const closed = train.group.children.map(mesh => Array.from(mesh.instanceMatrix.array));
  train.update(pose, 1);
  let moved = 0;
  train.group.children.forEach((mesh, n) => {
    const current = mesh.instanceMatrix.array;
    for (let i = 0; i < current.length; i += 16) {
      if (current[i + 14] !== closed[n][i + 14]) {
        moved++;
        // On this straight track local +X is world +X for both cars.
        assert.ok(current[i + 12] > 0);
      }
    }
  });
  assert.equal(moved, 16);
  train.dispose();
});

test('bogies determine pitch and unchanged poses do not upload matrices', () => {
  const train = createRailTrain({scene: new THREE.Scene(), profile: {side: -1}});
  const pose = offset => ({x: 0, y: offset * .1, z: offset, yaw: 0});
  train.update(pose);
  const body = train.group.children[0];
  const m = new THREE.Matrix4();
  body.getMatrixAt(1, m);
  const forward = new THREE.Vector3(0, 0, 1).transformDirection(m);
  assert.ok(Math.abs(forward.y / forward.z - .1) < 1e-6);
  const versions = train.group.children.map(mesh => mesh.instanceMatrix.version);
  train.update(pose);
  assert.deepEqual(train.group.children.map(mesh => mesh.instanceMatrix.version), versions);
  train.dispose();
});

test('headlights and tail lights exchange ends when reversing', () => {
  const train = createRailTrain({scene: new THREE.Scene()});
  const pose = offset => ({x: 0, y: 0, z: offset, yaw: 0});
  train.update(pose, 0, true, 1);
  const before = train.group.children.map(mesh => Array.from(mesh.instanceMatrix.array));
  train.update(pose, 0, true, -1);
  let changed = 0;
  train.group.children.forEach((mesh, n) => {
    const a = mesh.instanceMatrix.array;
    for (let i = 0; i < a.length; i += 16) {
      if (Math.abs(a[i] - before[n][i]) > 1e-4 ||
          Math.abs(a[i + 2] - before[n][i + 2]) > 1e-4) changed++;
    }
  });
  assert.equal(changed, 8);
  train.dispose();
});

test('cab glazing follows the sloping roof and wraps both sides', () => {
  const train = createRailTrain({scene: new THREE.Scene()});
  const glass = train.group.children.find(mesh => mesh.name === 'windshield:cab');
  const band = train.group.children.find(mesh => mesh.name === 'noseBand:accent');
  assert.ok(glass && band);
  assert.equal(glass.count, 2);
  const p = glass.geometry.getAttribute('position');
  let left = false, right = false, top = false, nose = false;
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    if (x < -1.3) left = true;
    if (x > 1.3) right = true;
    if (y > 3.8) top = true;
    if (z > 9.4 && y < 3) nose = true;
  }
  assert.ok(left && right && top && nose);
  train.dispose();
});
