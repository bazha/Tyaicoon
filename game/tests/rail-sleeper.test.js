// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {createSleeperTrain, sleeperLength} from '../src/rail-sleeper.js';

test('sleeper length includes coupled coaches', () => {
  assert.equal(sleeperLength(), 20 + 8 * 24.45);
  assert.throws(() => sleeperLength(0), RangeError);
  assert.throws(() => sleeperLength(1.5), RangeError);
});

test('sleeper follows railhead poses and releases instanced resources', () => {
  const scene = new THREE.Scene();
  const train = createSleeperTrain(scene);
  const offsets = [];
  train.update(s => {
    offsets.push(s);
    return {x: 10, y: 3, z: s, yaw: 0};
  }, 1);
  assert.equal(train.length, sleeperLength());
  assert.equal(offsets.length, 18);
  assert.ok(offsets.every(s => Math.abs(s) <= train.length / 2));
  assert.ok(train.group.children.every(mesh => mesh.isInstancedMesh));
  assert.ok(train.group.children.length < 20);
  const matrix = new THREE.Matrix4();
  const engine = train.group.getObjectByName('engine:blue');
  engine.getMatrixAt(0, matrix);
  assert.equal(matrix.elements[12], 10);
  assert.equal(matrix.elements[13], 3);
  assert.ok(matrix.elements[14] > 0);
  train.update(s => ({x: s, y: 0, z: 0, yaw: Math.PI / 2}));
  engine.getMatrixAt(0, matrix);
  assert.ok(Math.abs(matrix.elements[8] - 1) < 1e-6);
  train.dispose();
  assert.equal(scene.children.length, 0);
});
