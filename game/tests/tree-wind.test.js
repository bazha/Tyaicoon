// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {addDitherFade} from '../src/tree-impostors.js';
import {createTreeWind} from '../src/tree-wind.js';
import {buildVegetation, vegetationResources} from '../src/vegetation.js';

function compile(material) {
  const shader = {...THREE.ShaderLib.standard, uniforms: {}};
  material.onBeforeCompile(shader);
  return shader;
}

test('leaf sprays, mid crowns and bare branches share gusts across LOD fades, trunks stay fixed', () => {
  const trees = ['lime', 'dead'].map((form, i) => ({
    id: form, geometry: {type: 'Point', coordinates: [i * 3, 0]},
    properties: {kind: 'tree', form, height_m: 10, crown_diameter_m: 4},
  }));
  const {vegetation, updateVegetation} = buildVegetation(trees, p => p, () => 0);
  const camera = new THREE.PerspectiveCamera();
  camera.position.set(1, 2, -3);
  updateVegetation(camera);
  const material = name => vegetation.getObjectByName(name).material;
  assert.equal(compile(material('Trunks')).uniforms.treeWind, undefined);
  const leaves = compile(material('lime leaf sprays'));
  assert.ok(leaves.uniforms.treeWind);
  assert.match(leaves.fragmentShader, /normal \*= faceDirection/);
  for (const name of ['lime leaf sprays', 'lime branches', 'lime overview', 'dead overview']) {
    const mesh = vegetation.getObjectByName(name);
    assert.ok(mesh.isInstancedMesh);
    const twin = mesh.material.clone();
    twin.onBeforeCompile = mesh.material.onBeforeCompile;
    addDitherFade(twin, {role: name.endsWith('overview') ? 'mid' : 'near'});
    const shader = compile(twin);
    assert.equal(shader.uniforms.treeWind, leaves.uniforms.treeWind);
    assert.match(shader.vertexShader, /transformed\.xz \+=/);
    assert.match(shader.fragmentShader, /vLodNear/);
  }
});

test('phone gusts sample at 15 Hz, fade with zoom and repaint only once on stopping', () => {
  const wind = new THREE.Vector3(3, 0, -4);
  const {tick, dispose} = createTreeWind({phone: true});
  const {value} = compile(vegetationResources().wood).uniforms.treeWind;
  assert.equal(tick(0, 40, wind), true);
  assert.ok(value.x > 0 && value.z < 0);
  assert.ok(Math.abs(value.x / value.z + 0.75) < 1e-6);
  const start = value.clone();
  for (let i = 0; i < 3; i++) assert.equal(tick(1 / 60, 40, wind), false);
  assert.deepEqual(value, start);
  assert.equal(tick(1 / 60, 180, wind), true);
  assert.ok(value.y > 0 && value.x < start.x);
  assert.equal(tick(1 / 60, 240, wind), true);
  assert.equal(value.length(), 0);
  assert.equal(tick(1, 400, wind), false);
  assert.equal(tick(0, 40, wind), true);
  assert.equal(tick(0, 40, new THREE.Vector3()), true);
  assert.equal(tick(1, 40, new THREE.Vector3()), false);
  assert.equal(tick(0, 40, wind), true);
  dispose();
  assert.equal(value.length(), 0);
  assert.equal(createTreeWind({reducedMotion: true}).tick(1, 40, wind), false);
  assert.equal(value.length(), 0);
});
