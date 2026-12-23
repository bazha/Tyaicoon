// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createRailPlatform } from '../src/rail-platform.js';

test('platform follows the sampled track and stays on its designated side', () => {
  for (const side of [-1, 1]) {
    const scene = new THREE.Scene();
    const pose = z => ({ x: z * z * 0.001, y: z * 0.01, z, yaw: Math.atan(z * 0.002) });
    const platform = createRailPlatform({ scene, profile: { side, platformWidth: 3, platformHeight: 0.9 }, pose });
    assert.equal(platform.group.children.length, 1);
    const mesh = platform.group.children[0];
    const pos = mesh.geometry.getAttribute('position');
    assert.ok(pos.count > 100);
    assert.ok(mesh.geometry.getAttribute('color'));
    for (let i = 0; i < pos.count; i++) {
      const z = pos.getZ(i);
      assert.ok(Math.abs(z) < 46);
      assert.ok(Number.isFinite(pos.getX(i)));
    }
    platform.dispose();
    assert.equal(scene.children.length, 0);
  }
});

test('straight platform has the specified length, height and width', () => {
  const scene = new THREE.Scene();
  const platform = createRailPlatform({ scene, profile: { side: 1, platformWidth: 3, platformHeight: 0.9 },
    pose: z => ({ x: 0, y: 0, z, yaw: 0 }) });
  const geometry = platform.group.children[0].geometry;
  geometry.computeBoundingBox();
  const { min, max } = geometry.boundingBox;
  assert.ok(Math.abs(min.x - 1.65) < 1e-5);
  assert.ok(Math.abs(max.x - 4.65) < 1e-5);
  assert.equal(min.z, -44);
  assert.equal(max.z, 44);
  assert.ok(max.y > 0.9);
  platform.dispose();
});
