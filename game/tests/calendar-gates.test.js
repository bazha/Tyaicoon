// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {createCalendarAreas} from '../src/calendar-areas.js';
import {createCalendarGates} from '../src/calendar-gates.js';
import {createCityCalendar} from '../src/city-calendar.js';
import {installFountains} from '../src/fountains.js';
import {installWater} from '../src/hydrography.js';
import {civilInstant, clockFormatter} from '../src/start-time.js';

const formatter = clockFormatter('Europe/Stockholm');
const at = wall => civilInstant(wall.slice(0, 10), wall.slice(11), formatter);
const daily = (...rows) => Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map(day => [day, rows]));
const rules = {
  season: {kind: 'stands', from: '05-01', to: '09-30'},
  jets: {kind: 'performs', shows: [{id: 'jets', hours: {weekly: daily(['09:00', '22:00'])}}]},
};
const gatesOf = (...entries) => createCalendarGates(createCalendarAreas({inline: {calendar: {version: 1, rules, entries}}, formatter}));
const model = {project: ([x, y]) => [x * 100, y * 100], elevation: () => 0};

test('a gate follows its entry; a thing that no entry names has none', () => {
  const gates = gatesOf({id: 'water', stands: 'season', performs: 'jets', fountains: ['basin']},
    {id: 'pools', stands: 'season', fountains: 'all'}, {id: 'ferry', stands: 'season', boats: ['ferry']});
  assert.equal(gates.of('boats', 'other'), null);
  assert.equal(createCalendarGates(null).of('boats', 'x'), null);
  const water = gates.of('fountains', 'basin'), pools = gates.of('fountains', 'x'), ferry = gates.of('boats', 'ferry');
  assert.equal(gates.of('fountains', 'y'), pools, 'one gate for all that share an entry');
  assert.notEqual(water, pools, 'a named thing before "all"');
  let changes = 0;
  gates.watch(() => changes++);
  gates.update(at('2026-07-01T23:00'));
  assert.deepEqual([water.on, pools.on, ferry.on], [false, true, true]);
  const seen = changes;
  gates.update(at('2026-07-01T23:01'));
  assert.equal(changes, seen, 'no word while nothing changes');
  gates.update(at('2026-07-02T09:00'));
  assert.deepEqual([water.on, pools.on, ferry.on], [true, true, true]);
  gates.update(at('2026-12-01T12:00'));
  assert.deepEqual([water.on, pools.on, ferry.on], [false, false, false]);
});

test('water in a city joined from districts has no gate yet', () => {
  const areas = createCalendarAreas({areas: [{id: 'port', bbox: [0, 0, 1, 1], file: 'port.json'}], formatter, project: point => point, baseUrl: 'http://127.0.0.1/'});
  const gates = createCalendarGates(areas);
  gates.update(at('2026-07-01T12:00'));
  assert.equal(gates.of('fountains', 'basin'), null);
});

test('a malformed list is refused when the calendar is created', () => {
  assert.throws(() => createCityCalendar({calendar: {version: 1, rules, entries: [{id: 'water', fountains: 'basin'}]}, formatter}), /water has no valid fountains/);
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
