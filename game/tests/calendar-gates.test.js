// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {assembleLandmark, installArchitecturalLight} from '../src/architecture.js';
import {activityIndex, activityMap, bindFacades, setBuildingTime, setNightLook} from '../src/building-light.js';
import {createCalendarGates} from '../src/calendar-gates.js';
import {createCityCalendar} from '../src/city-calendar.js';
import {installFountains} from '../src/fountains.js';
import {installWater} from '../src/hydrography.js';
import {adEmission, createOutdoorAdvertising} from '../src/outdoor-advertising.js';
import {civilInstant, clockFormatter} from '../src/start-time.js';

const formatter = clockFormatter('Europe/Stockholm');
const at = wall => civilInstant(wall.slice(0, 10), wall.slice(11), formatter);
const daily = (...rows) => Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map(day => [day, rows]));
const rules = {
  season: {kind: 'stands', from: '05-01', to: '09-30'},
  jets: {kind: 'performs', shows: [{id: 'jets', hours: {weekly: daily(['09:00', '22:00'])}}]},
  evening: {kind: 'lit', follows: 'lamps', until: '23:00', level: 0.5},
};
const gatesOf = (...entries) => createCalendarGates(createCityCalendar({calendar: {version: 1, rules, entries}, formatter}));
const model = {project: ([x, y]) => [x * 100, y * 100], elevation: () => 0};

test('a gate follows its entry; a thing that no entry names has none', () => {
  const gates = gatesOf({id: 'water', stands: 'season', performs: 'jets', fountains: ['basin']},
    {id: 'ferry', stands: 'season', boats: 'all'}, {id: 'signs', lit: 'evening', advertising: 'all'},
    {id: 'board', lit: 'evening', stands: 'season', advertising: ['board']});
  assert.equal(gates.of('fountains', 'other'), null);
  assert.equal(gates.of('facades', 'basin'), null);
  assert.equal(createCalendarGates(null).of('boats', 'x'), null);
  const water = gates.of('fountains', 'basin'), ferry = gates.of('boats', 'any'), signs = gates.of('advertising', 'x');
  assert.equal(gates.of('advertising', 'y'), signs, 'one gate for all that share an entry');
  assert.notEqual(gates.of('advertising', 'board'), signs, 'a named thing before "all"');
  let changes = 0;
  gates.watch(() => changes++);
  gates.update(at('2026-07-01T12:00'));
  assert.deepEqual([water.on, ferry.on, signs.level], [true, true, 0.5]);
  const seen = changes;
  gates.update(at('2026-07-01T12:01'));
  assert.equal(changes, seen, 'no word while nothing changes');
  gates.update(at('2026-07-01T23:00'));
  assert.deepEqual([water.on, ferry.on, signs.level], [false, true, 0]);
  gates.update(at('2026-12-01T12:00'));
  assert.deepEqual([water.on, ferry.on, gates.of('advertising', 'board').level], [false, false, 0]);
});

test('a malformed list is refused when the calendar is created', () => {
  assert.throws(() => gatesOf({id: 'water', fountains: 'basin'}), /water has no valid fountains/);
});

const feature = (id, properties = {}) => ({type: 'Feature', id, properties: {kind: 'fountain', structure: 'fountain-basin', ...properties},
  geometry: {type: 'Point', coordinates: [.2, .2]}});

test('fountain water starts and stops with the calendar, and others keep the preview', () => {
  const gates = gatesOf({id: 'water', stands: 'season', performs: 'jets', fountains: ['bowl', 'jet']});
  const layer = {type: 'FeatureCollection', version: 1, features: [feature('bowl', {family: 'tiered_bowl'}), feature('jet', {family: 'water_jet'}), feature('own')]};
  const camera = {position: new THREE.Vector3(20, 1, 20)};
  gates.update(at('2026-07-01T08:00'));
  const fountains = installFountains(layer, model, new THREE.Scene(), {gates});
  const wet = id => fountains.pickable.some(mesh => mesh.userData.feature.id === id && mesh.visible && mesh.material.transparent);
  const count = fountains.pickable.length;
  assert.deepEqual(['bowl', 'jet', 'own'].map(wet), [false, false, false]);
  assert.equal(fountains.tick(1000, camera), false, 'a dry city asks for no frames');
  gates.update(at('2026-07-01T09:00')); fountains.follow();
  assert.deepEqual(['bowl', 'jet', 'own'].map(wet), [true, true, false]);
  assert.equal(fountains.tick(2000, camera), true);
  gates.update(at('2026-07-01T22:00')); fountains.follow();
  assert.deepEqual(['bowl', 'jet', 'own'].map(wet), [false, false, false]);
  assert.equal(fountains.pickable.length, count, 'nothing is left behind');
  // The preview of a scene without a binding is untouched, and the calendar wins over it for a bound site.
  const preview = installFountains(layer, model, new THREE.Scene(), {gates, summer: true});
  const shown = id => preview.pickable.some(mesh => mesh.userData.feature.id === id && mesh.visible && mesh.material.transparent);
  assert.deepEqual(['bowl', 'jet', 'own'].map(shown), [false, false, true]);
});

test('a bound boat sails in its season without the preview, an unbound one only in it', () => {
  const route = {id: 'r-0', geometry: {type: 'LineString', coordinates: [[0, 0], [1, 0]]}, properties: {role: 'route', hydroId: 'ferry', name: 'Ferry'}};
  const layer = {version: 1, features: [route]};
  const camera = new THREE.PerspectiveCamera(60, 1, 1, 1000);
  camera.position.set(50, 40, 60); camera.lookAt(50, 0, 0); camera.updateMatrixWorld();
  const boats = (summer, gates) => {
    const scene = new THREE.Scene(), pier = {id: 'p', geometry: {type: 'Point', coordinates: [.5, 0]}, properties: {role: 'pier'}};
    const water = installWater({...layer, features: [route, pier]}, model, scene, 0, summer, false, gates);
    return {water, boat: scene.children.find(child => child.userData.inspectMoving)};
  };
  assert.equal(boats(false, null).boat, undefined);
  assert.equal(boats(true, null).boat.visible, true);
  const gates = gatesOf({id: 'ferry', stands: 'season', boats: ['ferry']});
  gates.update(at('2026-04-30T23:00'));
  const {water, boat} = boats(true, gates);
  assert.equal(boat.visible, false);
  gates.update(at('2026-05-01T00:00')); water.follow(); water.tick(1000, camera);
  assert.equal(boat.visible, true);
  assert.ok(boat.position.x > 0, 'placed on its track');
  gates.update(at('2026-10-01T00:00')); water.follow();
  assert.equal(boat.visible, false);
});

const texel = (i, row, channel) => activityMap.value.image.data[4 * (row * activityMap.value.image.width + i) + channel];

test('a facade goes out at its hour while the windows and other facades stay', () => {
  const gates = gatesOf({id: 'hall', lit: 'evening', facades: ['hall', 'spire']});
  const lit = new Map(['hall', 'plain'].map(id => [id, {tint: 'warm', strength: 0.8, falloff: 'even'}]));
  setNightLook({window_profiles: {profiles: {unknown: {weekday: Array(24).fill(.5)}, office: {weekday: Array(24).fill(.5)}}}, lit});
  bindFacades(id => gates.of('facades', id));
  try {
    gates.update(at('2026-07-01T22:00'));
    const spec = {profile: 'office'}, hall = activityIndex(spec, {id: 'hall', properties: {}}), plain = activityIndex(spec, {id: 'plain', properties: {}});
    assert.notEqual(hall, plain);
    setBuildingTime(3, 22, 1);
    assert.deepEqual([texel(hall, 0, 2), texel(plain, 0, 2)], [102, 204]);
    gates.update(at('2026-07-01T23:00'));
    setBuildingTime(3, 23, 1);
    assert.deepEqual([texel(hall, 0, 2), texel(plain, 0, 2)], [0, 204]);
    assert.equal(texel(hall, 0, 0), texel(plain, 0, 0), 'the same windows');
    assert.deepEqual([texel(hall, 1, 1), texel(plain, 1, 1)], [0, 255]);
    // An authored landmark reads its gate from the same table.
    const landmark = assembleLandmark({target: 'spire', origin: [0, 0], parts: [{kind: 'box', size: [3, 7, 3], center: [0, 3.5, 0],
      color: '#506070', illumination: 'warm wash'}]}, () => [0, 0], () => 0);
    installArchitecturalLight(landmark, {id: 'spire', properties: {buildingLight: spec}});
    assert.equal(texel(landmark.geometry.getAttribute('buildingKey').getX(0), 1, 1), 0);
  } finally { bindFacades(); setNightLook(); }
});

test('an advertisement goes out at its hour, and one without an entry burns as before', () => {
  const gates = gatesOf({id: 'signs', lit: 'evening', advertising: ['board']});
  const ads = createOutdoorAdvertising({project: ([x, z]) => [x, z]});
  ads.follow(gates);
  const ad = id => ({type: 'Feature', id, geometry: {type: 'Point', coordinates: [0, 0]},
    properties: {renderable: true, kind: 'panel', mount: 'freestanding', lighting: 'digital', creativeId: 'demo'}});
  const group = new THREE.Group();
  const previous = THREE.ImageLoader.prototype.load;
  THREE.ImageLoader.prototype.load = () => {};
  try {
    ads.add({render: {outdoor_advertising: [ad('board'), ad('own')]}, result: {group, elevation: () => 0, selectables: []}});
  } finally { THREE.ImageLoader.prototype.load = previous; }
  const glow = id => group.children[0].children.find(mesh => mesh.material.userData.adLighting && mesh.userData.featureAt({instanceId: 0}).id === id).material.emissiveIntensity;
  gates.update(at('2026-07-01T22:59')); ads.setNight(1);
  assert.deepEqual([glow('board'), glow('own')], [adEmission('digital', 1) / 2, adEmission('digital', 1)]);
  gates.update(at('2026-07-01T23:00')); ads.setNight(1);
  assert.deepEqual([glow('board'), glow('own')], [0, adEmission('digital', 1)]);
});
