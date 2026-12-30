// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import test from 'node:test';
import {PerspectiveCamera, Scene, Vector3} from 'three';
import {createSnowfall} from '../src/snowfall.js';

const calm = new Vector3();
function setup(t, options = {}) {
  const scene = new Scene(), camera = new PerspectiveCamera(42, 0.6, 1, 2000);
  const snow = createSnowfall({scene, phone: true, ...options});
  t.after(() => {
    snow.dispose();
    assert.equal(scene.children.length, 0);
  });
  return {scene, camera, snow};
}

test('phone snow uses one lazy, depth-tested point buffer across changes and disposes it', t => {
  const {scene, camera, snow} = setup(t);
  assert.equal(snow.tick(0, camera, 100, 0, calm), false);
  assert.equal(snow.tick(1, camera, 1800, 1, calm), false);
  assert.equal(scene.children.length, 0);
  assert.equal(snow.tick(0, camera, 100, 1, calm), true);
  const flakes = scene.getObjectByName('Snowfall');
  assert.ok(flakes.isPoints && flakes.material.depthTest && !flakes.material.depthWrite);
  const {geometry, material} = flakes, position = geometry.attributes.position;
  assert.equal(geometry.drawRange.count, 720);
  assert.equal(position.array.byteLength, 720 * 3 * 4);
  const opacity = material.uniforms.opacity.value;
  snow.tick(0.01, camera, 1100, 1, calm);
  assert.ok(material.uniforms.opacity.value < opacity && geometry.drawRange.count < 720);
  assert.equal(snow.tick(0.01, camera, 1700, 1, calm), true);
  assert.equal(snow.tick(0.01, camera, 1700, 1, calm), false);
  assert.equal(flakes.visible, false);
  for (let i = 0; i < 10; i++) {
    snow.tick(0.1, camera, 100, 0.5, calm);
    assert.ok(flakes.visible);
    assert.equal(geometry.drawRange.count, 360);
    assert.equal(scene.children.length, 1);
    assert.equal(geometry.attributes.position, position);
    assert.equal(position.version, 0);
    assert.equal(snow.tick(0.1, camera, 100, 0, calm), true);
  }
  let released = 0;
  for (const resource of [geometry, material]) resource.addEventListener('dispose', () => released++);
  snow.dispose();
  assert.equal(released, 2);
});

test('world wind and gravity move flakes continuously through camera and wind changes', t => {
  const {scene, camera, snow} = setup(t, {phone: false});
  const wind = new Vector3(3, 0, 0);
  snow.tick(0.1, camera, 200, 1, wind);
  const {phase, flutter, depth} = scene.children[0].material.uniforms;
  assert.ok(phase.value.x > 0 && phase.value.y < 0 && phase.value.z === 0);
  assert.deepEqual(wind.toArray(), [3, 0, 0]);
  const before = phase.value.clone();
  camera.rotation.y = Math.PI / 2;
  camera.near = 12;
  snow.tick(0, camera, 200, 1, calm);
  assert.ok(before.equals(phase.value));
  snow.tick(0.02, camera, 200, 1, wind);
  assert.ok(Math.abs(phase.value.x - before.x) < 1e-8 && phase.value.z > 0);
  assert.ok(4.5 * depth.value > camera.near);
  const turn = flutter.value;
  snow.tick(3600, camera, 200, 1, calm);
  assert.ok(flutter.value > turn && flutter.value - turn < 0.2);
});

test('reduced motion never allocates a snow layer', t => {
  const {scene, camera, snow} = setup(t, {reducedMotion: true});
  assert.equal(snow.tick(1, camera, 100, 1, calm), false);
  assert.equal(scene.children.length, 0);
});
