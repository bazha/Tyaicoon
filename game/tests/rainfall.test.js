// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import {Scene, PerspectiveCamera} from 'three';
import {rainTarget, createRain} from '../src/rainfall.js';
import {streetWetness, overcast} from '../src/rain.js';
import {CLEAR_ROAD} from '../src/driving-weather.js';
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

test('fresh fog, clearing and reduced visibility are independent from cloud and rainfall', t => {
  const {scene, view} = setup(t);
  view.tick(0, camera, 100);
  setLiveWeather({conditions: {value: 'fog'}, cloud: {cover: 0}});
  assert.equal(view.tick(500, camera, 100), true);
  assert.equal(view.fog, 0.25);
  view.tick(2000, camera, 100);
  assert.equal(view.fog, 0.85);
  assert.equal(overcast.value, 0);
  assert.equal(scene.children.length, 0);
  setLiveWeather({visibility: {value: 0}, ...rain});
  view.tick(2500, camera, 100);
  assert.equal(view.fog, 1);
  assert.ok(scene.getObjectByName('Rain').visible);
  setLiveWeather({visibility: {value: 1100}});
  view.tick(3500, camera, 100);
  assert.equal(view.fog, 0.5);
  setLiveWeather({visibility: {value: 20000}, cloud: {cover: 1}});
  view.tick(5500, camera, 100);
  assert.equal(view.fog, 0);
  view.choose('fog');
  view.tick(7500, camera, 100);
  setLiveWeather(null);
  assert.equal(view.fog, 1);
  view.choose('');
  view.tick(9500, camera, 100);
  assert.equal(view.fog, 0);
});

test('falling snow and mixed precipitation follow current conditions even after a dry hour', t => {
  const {view, scene} = setup(t);
  const show = (value, intensity) => setLiveWeather({conditions: {value, intensity}, precipitation: {rate: 0}});
  show('snow', 'light');
  view.tick(0, camera, 100);
  const snow = scene.getObjectByName('Snowfall');
  assert.equal(snow.geometry.drawRange.count, 288);
  assert.equal(scene.getObjectByName('Rain'), undefined);
  assert.equal(streetWetness.value, 0);
  show('snow', 'heavy');
  view.tick(500, camera, 100);
  assert.equal(snow.geometry.drawRange.count, 720);
  setLiveWeather({conditions: {value: 'clear'}, precipitation: {rate: 2, type: 'snow', time: 100}});
  assert.ok(view.tick(1000, camera, 100));
  assert.equal(snow.visible, false);
  show('sleet');
  view.tick(1500, camera, 100);
  assert.equal(snow.geometry.drawRange.count, 245);
  const drops = scene.getObjectByName('Rain');
  assert.equal(drops.geometry.drawRange.count, 490);
  assert.ok(streetWetness.value > 0);
  setManualWeather({snow: 1});
  view.tick(2000, camera, 100);
  assert.ok(!snow.visible && !drops.visible);
  view.choose('flurry');
  view.tick(2500, camera, 100);
  assert.ok(snow.visible && !drops.visible);
  view.choose('');
  view.tick(3000, camera, 100);
  assert.ok(!snow.visible);
  setManualWeather(null);
  view.tick(3500, camera, 100);
  assert.ok(snow.visible && drops.visible);
  setLiveWeather(null);
  view.tick(5500, camera, 100);
  assert.ok(!snow.visible && !drops.visible);
  assert.equal(streetWetness.value, 0);
});

test('reported wind blows from its compass bearing, caps drift and forgets a missing bearing', t => {
  setLiveWeather({...rain, wind: {speed: 80, direction: 270}});
  const {view, scene} = setup(t);
  view.tick(0, camera, 100);
  const fall = scene.getObjectByName('Rain').material.uniforms.fall.value;
  assert.equal(fall.x, 6);
  assert.ok(Math.abs(fall.z) < 1e-8);
  let time = 0;
  for (const [wind, x, z] of [[{speed: 3, direction: 0}, 0, 3], [{speed: 3, direction: 90}, -3, 0],
    [{speed: 0, direction: 90}, 0, 0], [{speed: 4, direction: 180}, 0, -4], [{speed: 4}, 0, 0]]) {
    setLiveWeather({...rain, wind});
    time += 8000;
    view.tick(time, camera, 100);
    assert.ok(Math.abs(fall.x - x) < 1e-8 && Math.abs(fall.z - z) < 1e-8);
  }
  assert.equal(fall.y, -8);
});

test('reduced motion keeps the mixed surface and fog without either particle layer', t => {
  const {view, scene} = setup(t, {preview: 'sleet', reducedMotion: true});
  view.tick(0, camera, 100);
  assert.ok(streetWetness.value > 0);
  view.choose('fog');
  view.tick(2000, camera, 100);
  assert.equal(view.fog, 1);
  assert.equal(scene.children.length, 0);
});

test('a reported storm draws an occasional bolt, clears it and can be previewed offline', t => {
  const {scene, view} = setup(t);
  setLiveWeather({conditions: {value: 'thunderstorm'}});
  for (const time of [0, 1500, 1650]) view.tick(time, camera, 125);
  const bolt = scene.getObjectByName('Lightning');
  assert.ok(bolt.visible && bolt.material.uniforms.opacity.value > 0);
  setLiveWeather(null);
  view.tick(1700, camera, 125);
  assert.equal(bolt.visible, false);
  view.choose('storm');
  view.tick(3300, camera, 125);
  assert.equal(bolt.visible, true);
  view.choose('breeze');
  view.tick(3400, camera, 125);
  assert.equal(bolt.visible, false);
  assert.equal(scene.getObjectByName('Rain').visible, false);
});

test('thunder with hail gets an overcast fallback without inventing rain or overriding measured cloud', t => {
  const {scene, view} = setup(t);
  const conditions = {value: 'thunderstorm', type: 'hail'};
  setLiveWeather({conditions});
  view.tick(0, camera, 150);
  assert.equal(overcast.value, 0.9);
  assert.equal(scene.getObjectByName('Rain'), undefined);
  setLiveWeather({conditions, cloud: {cover: 0}});
  view.tick(2100, camera, 150);
  assert.equal(overcast.value, 0);
});

test('the weather shown tells the drivers how the road is, and the snow beside it does not count', t => {
  const {view} = setup(t, {now: () => 100});
  const minutes = n => n * 60000, snow = {conditions: {value: 'snow', intensity: 'heavy'}};
  view.tick(0, camera, 100);
  assert.deepEqual(view.road, CLEAR_ROAD);
  setLiveWeather({conditions: {value: 'clear'}, snow: {depth: 20, cover: 1, state: 'snow', time: 100, from: 's'}});
  setManualWeather({snow: 1});
  view.tick(1000, camera, 100);
  assert.deepEqual(view.road, CLEAR_ROAD, 'snow on the ground only');
  setManualWeather(null);
  setLiveWeather(snow);
  view.tick(2000, camera, 100);
  const first = view.road.speed;
  view.tick(minutes(1), camera, 100);
  const later = view.road.speed;
  view.tick(minutes(4), camera, 100);
  assert.ok(first > .99 && later < .95 && later > .8 && view.road.speed === .7, `${first}, ${later}, ${view.road.speed}`);
  setLiveWeather({conditions: {value: 'cloudy'}});
  view.tick(minutes(14), camera, 100);
  assert.ok(view.road.speed > .8 && view.road.speed < .9, `half gone after ten minutes: ${view.road.speed}`);
  view.tick(minutes(25), camera, 100);
  assert.deepEqual(view.road, CLEAR_ROAD);
  setLiveWeather(snow);
  view.tick(minutes(29), camera, 100);
  setLiveWeather(null);
  view.tick(minutes(29) + 3000, camera, 100);
  assert.deepEqual(view.road, CLEAR_ROAD, 'no report, no weather');
});

test('rain, fog and freezing rain reach the drivers, and a preview does at once', t => {
  const {view} = setup(t, {preview: 'snow'});
  const after = choice => { view.choose(choice); view.tick(last += 5000, camera, 100); return view.road; };
  let last = 0;
  view.tick(0, camera, 100);
  assert.ok(view.road.speed < .85);
  assert.deepEqual(after('dry'), CLEAR_ROAD);
  const heavy = after('heavy'), light = after('light'), fog = after('fog');
  assert.ok(heavy.speed < light.speed && light.speed < 1);
  assert.ok(fog.speed < 1 && fog.power === 1, 'fog takes sight, not grip');
  assert.deepEqual(after('dry'), CLEAR_ROAD);
  setLiveWeather({conditions: {value: 'rain', type: 'freezing-rain'}});
  after('');
  assert.ok(view.road.brake < heavy.brake, 'ice is worse than water');
});

test('the first report sets the road at once, before the first frame or after it, and later snow builds up', t => {
  const snow = {conditions: {value: 'snow', intensity: 'heavy'}}, sky = value => ({conditions: {value}});
  // What the road asks of the drivers 50 ms, one minute and three minutes after the last of the reports.
  const speeds = (reports, late) => {
    setLiveWeather(null);
    const {view} = setup(t);
    if (late) view.tick(0, camera, 150);
    for (const report of reports) setLiveWeather(report);
    return [50, 60050, 180050].map(time => { view.tick(time, camera, 150); return view.road.speed; });
  };
  const builds = ([first, minute, later]) => first > .99 && minute > .85 && minute < .95 && later === .7;
  for (const late of [false, true]) {
    const order = late ? 'after the first frame' : 'before the first frame';
    assert.deepEqual(speeds([snow], late), [.7, .7, .7], order);
    assert.deepEqual(speeds([{conditions: {value: 'rain', type: 'freezing-rain'}}], late), speeds([{conditions: {value: 'rain', type: 'freezing-rain'}}], !late), order);
    // A report that does not know the sky is not the first one in this sense.
    assert.deepEqual(speeds([{temperature: {value: -3}}, snow], late), [.7, .7, .7], `${order}, temperature first`);
    // After a real report of clear sky the snow has only begun.
    assert.ok(builds(speeds([sky('clear'), snow], late)), `${order}, clear first`);
    assert.ok(builds(speeds([sky('clear'), {temperature: {value: -3}}, snow], late)), `${order}, clear, then no sky, then snow`);
    // Without any report in between nobody knows when it began.
    assert.deepEqual(speeds([sky('clear'), null, snow], late), [.7, .7, .7], `${order}, clear, then nothing`);
  }
});

test('the end of a preview or of a manual setting shows the road of the standing report at once', t => {
  const {view} = setup(t, {preview: 'dry'});
  view.tick(0, camera, 150);
  setLiveWeather({conditions: {value: 'snow', intensity: 'heavy'}});
  view.tick(1000, camera, 150);
  assert.deepEqual(view.road, CLEAR_ROAD);
  view.choose('');
  view.tick(1050, camera, 150);
  assert.equal(view.road.speed, .7);
  setManualWeather({snow: 0});
  view.tick(2000, camera, 150);
  assert.deepEqual(view.road, CLEAR_ROAD);
  setManualWeather(null);
  view.tick(2050, camera, 150);
  assert.equal(view.road.speed, .7);
});
