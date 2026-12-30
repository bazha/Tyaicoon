// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import {Scene, PerspectiveCamera} from 'three';
import {rainTarget, createRain} from '../src/rainfall.js';
import {streetWetness, overcast} from '../src/rain.js';
import {setManualWeather, setLiveWeather} from '../src/weather.js';

const camera = new PerspectiveCamera(42, 1, 1, 2000);
const rain = {conditions: {value: 'rain', intensity: 'light'}, cloud: {cover: 1},
  precipitation: {rate: 0, period: 3600, time: 100}};
const cleared = {conditions: {value: 'clear'}, precipitation: {rate: 1, type: 'rain', period: 3600, time: 200}};
function setup(t, options = {}) {
  const scene = new Scene();
  const view = createRain({scene, phone: true, ...options});
  t.after(() => {
    view.dispose();
    assert.equal(scene.children.length, 0);
    setLiveWeather(null);
    setManualWeather(null);
  });
  return {scene, view};
}

test('current light rain despite a dry hour, clearing after a wet hour and no rain from snow', () => {
  assert.deepEqual(rainTarget(null, 100), {cloud: 0, wet: 0, drops: 0});
  assert.deepEqual(rainTarget(rain, 100), {cloud: 1, wet: 0.7, drops: 0.4});
  const after = rainTarget(cleared, 200);
  assert.equal(after.drops, 0);
  assert.ok(after.wet > 0);
  assert.equal(rainTarget(cleared, 1500).wet, 0);
  for (const type of ['snow', 'sleet', 'hail']) {
    assert.equal(rainTarget({precipitation: {type, time: 100, rate: 3}}, 100).drops, 0);
  }
  assert.equal(rainTarget({conditions: {value: 'drizzle'}, cloud: {cover: 0}}, 100).cloud, 0);
});

test('one live shower, hourly repeat, drying without more reports and expiry', t => {
  let now = 100;
  const {scene, view} = setup(t, {now: () => now});
  view.tick(0, camera, 100);
  assert.equal(scene.children.length, 0);
  setLiveWeather(rain);
  view.tick(2000, camera, 100);
  assert.equal(overcast.value, 1);
  assert.equal(scene.children[0].visible, true);
  now = 200;
  setLiveWeather(cleared);
  view.tick(3000, camera, 100);
  assert.equal(scene.children[0].visible, false);
  assert.ok(streetWetness.value > 0.6);
  now += 600;
  view.tick(603000, camera, 100);
  const mid = streetWetness.value;
  assert.ok(mid > 0 && mid < 0.5);
  setLiveWeather(cleared);
  view.tick(603000, camera, 100);
  assert.ok(streetWetness.value <= mid + 0.01);
  view.tick(1300000, camera, 100);
  assert.equal(streetWetness.value, 0);
  setLiveWeather(rain);
  view.tick(1310000, camera, 100);
  setLiveWeather(null);
  view.tick(1315000, camera, 100);
  assert.equal(scene.children[0].visible, false);
  assert.equal(overcast.value, 0);
  assert.equal(streetWetness.value, 0);
});

test('phone preview reuses one buffer, disappears at overview and gives way to current weather', t => {
  const {view, scene} = setup(t, {preview: 'heavy'});
  view.tick(0, camera, 100);
  const drops = scene.children[0];
  assert.equal(drops.geometry.drawRange.count, 1440);
  assert.equal(drops.geometry.attributes.position.array.byteLength, 17280);
  view.tick(50, camera, 2000);
  assert.equal(drops.visible, false);
  for (let i = 1; i <= 5; i++) {
    view.choose('dry');
    view.tick(i * 5000, camera, 100);
    assert.equal(drops.visible, false);
    view.choose('heavy');
    view.tick(i * 5000 + 2500, camera, 100);
    assert.equal(scene.children.length, 1);
    assert.equal(scene.children[0], drops);
  }
  setManualWeather({snow: 0.5});
  setLiveWeather(rain);
  view.choose('');
  view.tick(30000, camera, 100);
  assert.equal(drops.visible, false);
  setManualWeather(null);
  view.tick(33000, camera, 100);
  assert.equal(drops.visible, true);
  assert.equal(drops.geometry.drawRange.count, 576);
});

test('reduced motion retains lighting and wet streets but allocates no streaks', t => {
  const {view, scene} = setup(t, {preview: 'heavy', reducedMotion: true});
  view.tick(1, camera, 100);
  assert.equal(scene.children.length, 0);
  assert.equal(streetWetness.value, 1);
  assert.equal(overcast.value, 1);
});

test('opening a clearing view estimates remaining wetness only for a recent liquid total', () => {
  const opening = rainTarget(cleared, 200);
  assert.ok(Math.abs(rainTarget(cleared, 500).wet - (opening.wet - 0.25)) < 1e-8);
  assert.equal(rainTarget({...cleared, precipitation: {rate: 2, time: 200}}, 200).wet, 0);
  assert.equal(rainTarget({conditions: {value: 'snow'}, precipitation: {rate: 3, type: 'snow', time: 200}}, 200).wet, 0);
  assert.equal(rainTarget({conditions: {value: 'rain', type: 'freezing-rain'}}, 200).drops, 0.68);
});

test('the offline example cycles from overcast to downpour to dry in a single view', t => {
  const {scene, view} = setup(t, {preview: 'cloudy'});
  view.tick(1000, camera, 100);
  assert.equal(overcast.value, 1);
  assert.equal(streetWetness.value, 0);
  view.choose('heavy');
  view.tick(2000, camera, 100);
  assert.equal(streetWetness.value, 1);
  view.choose('drying');
  view.tick(3000, camera, 100);
  assert.equal(scene.children[0].visible, false);
  assert.ok(overcast.value > 0.32 && overcast.value < 1);
  assert.ok(streetWetness.value > 0);
  view.tick(30000, camera, 100);
  assert.equal(streetWetness.value, 0);
  assert.equal(view.tick(31000, camera, 100), false);
});

test('turning the camera after a long session changes direction without a position jump', t => {
  const {scene, view} = setup(t, {preview: 'heavy'});
  const eye = camera.clone();
  view.tick(3600000, eye, 100);
  view.tick(3600040, eye, 100);
  const {phase, fall} = scene.children[0].material.uniforms;
  const before = phase.value.clone();
  eye.rotation.x = -1;
  view.tick(3600080, eye, 100);
  assert.ok(Math.abs(fall.value.z) > 5);
  assert.ok(before.distanceTo(phase.value) < 0.03);
});
