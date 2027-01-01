// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import test from 'node:test';
import {Color, Fog, PerspectiveCamera, Scene} from 'three';
import {createThunderstorm} from '../src/thunderstorm.js';

function setup(t, options = {}) {
  const scene = new Scene(), camera = new PerspectiveCamera(42, 0.6, 1, 2000);
  scene.background = new Color(0xb4bdc4);
  camera.position.set(0, 70, 145);
  camera.lookAt(0, 0, 0);
  const storm = createThunderstorm({scene, phone: true, ...options});
  t.after(() => {
    storm.dispose();
    assert.equal(scene.children.length, 0);
  });
  const tick = (dt, active = true, distance = 160) => storm.tick(dt, camera, distance, active);
  const strike = () => {
    tick(1.5);
    tick(0.12);
    return scene.getObjectByName('Lightning');
  };
  return {scene, camera, storm, tick, strike};
}

test('lightning uses a single bounded mesh and a single soft pulse, then asks for one clearing frame', t => {
  const {scene, camera, tick, storm} = setup(t);
  assert.equal(tick(1000, false), false);
  assert.equal(tick(1), false);
  assert.equal(scene.children.length, 0);
  tick(0.5);
  const bolt = scene.getObjectByName('Lightning');
  assert.equal(scene.children.length, 1);
  assert.ok(bolt.visible && bolt.material.depthTest && !bolt.material.depthWrite);
  assert.equal(bolt.geometry.attributes.position.count, 6 * (24 + 3 * 8 + 1));
  assert.ok(bolt.geometry.attributes.position.array.every(Number.isFinite));
  const {opacity} = bolt.material.uniforms;
  assert.equal(opacity.value, 0);
  const anchor = bolt.position.clone();
  camera.position.y += 15;
  tick(0.06);
  const rising = opacity.value;
  tick(0.06);
  const peak = opacity.value;
  assert.ok(rising > 0 && rising < peak && peak < 1);
  tick(0.3);
  assert.ok(opacity.value < peak && opacity.value > 0);
  assert.ok(anchor.equals(bolt.position));
  assert.ok(tick(0.4));
  assert.equal(bolt.visible, false);
  assert.equal(tick(10), false);
  assert.ok(tick(12));
  assert.equal(scene.children.length, 1);
  assert.equal(scene.children[0], bolt);
  assert.equal(bolt.geometry.attributes.position.version, 2);
  assert.equal(tick(0, false), true);
  assert.equal(tick(1), false);
  let released = 0;
  for (const resource of [bolt.geometry, bolt.material]) resource.addEventListener('dispose', () => released++);
  storm.dispose();
  assert.equal(released, 2);
  assert.equal(tick(3), false);
});

test('night, fog and the overview limit light, without modifying city lighting', t => {
  const {scene, camera, strike, tick} = setup(t, {phone: false});
  camera.position.set(0, 160, 0);
  camera.lookAt(0, 0, 0);
  const bolt = strike();
  const day = bolt.material.uniforms.opacity.value;
  assert.equal(bolt.geometry.attributes.position.count, 6 * (36 + 5 * 8 + 1));
  assert.ok(bolt.position.y > 0);
  tick(0, false);
  scene.background.setHex(0x142230);
  const night = strike().material.uniforms.opacity.value;
  assert.ok(night > 0 && night < day);
  assert.equal(scene.background.getHex(), 0x142230);
  tick(0, false);
  scene.fog = new Fog(0xffffff, 40, 200);
  assert.ok(strike().material.uniforms.opacity.value < night);
  tick(0, false);
  scene.fog.near = -240;
  assert.ok(strike().material.uniforms.opacity.value < night);
  tick(0, false);
  assert.equal(tick(1.5, true, 1800), false);
  assert.equal(bolt.visible, false);
});

test('reduced motion never allocates a bolt, even during a prolonged storm', t => {
  const {scene, tick} = setup(t, {reducedMotion: true});
  for (let n = 0; n < 180; n++) assert.equal(tick(0.5), false);
  assert.equal(scene.children.length, 0);
});

test('zooming out during a discharge clears it and zooming in cannot trigger an immediate flash', t => {
  const {strike, tick} = setup(t);
  const bolt = strike();
  assert.ok(bolt.visible);
  assert.equal(tick(0.1, true, 1700), true);
  assert.equal(bolt.visible, false);
  assert.equal(tick(0.1), false);
  assert.equal(bolt.visible, false);
});
