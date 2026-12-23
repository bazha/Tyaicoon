import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import * as THREE from 'three';
import {appendOrdinaryBuilding} from '../src/building-fabric.js';
import {createCityCalendar} from '../src/city-calendar.js';
import {createDecorations} from '../src/decorations.js';
import {PROFILES} from '../src/device-profile.js';
import {footprintShape} from '../src/footprint-shape.js';
import {civilInstant, clockFormatter} from '../src/start-time.js';

const homes = {version: 1, status: 'Synthetic', cell_m: 1000, palettes: [['#ffd08a', '#ffd08a', '#ffd08a', '#ffd08a']]};
const rows = {version: 1, strings: [0, 400, 0, 1000, 0, 0, 0, 34, 7, 0, 400, 0, 500, 200, 0, 0, 34, 7]};
const group = {id: 'homes', from: '12-06', to: '01-06', file: 'decorations-1.json',
  parts: [{file: 'decorations-near.json', at: [0, 0, 5]}, {file: 'decorations-far.json', at: [5000, 0, 5]}]};
const settled = () => new Promise(resolve => setTimeout(resolve, 5));

function town({groups = [group], ...options} = {}) {
  const asked = [], parent = new THREE.Group(), camera = new THREE.PerspectiveCamera();
  const answer = file => ({ok: true, json: async () => file.includes('decorations-1') ? {version: 1, models: {}, sites: [], homes} : rows});
  const load = async url => { const file = url.pathname.split('/').pop(); asked.push(file.slice(12, -5)); return (options.answer ?? answer)(file, answer); };
  const decorations = createDecorations({groups, baseUrl: 'https://example.org/town/', parent, project: ([x, z]) => [x, z], ...options, load});
  const go = async (x, y = 20) => { camera.position.set(x, y, 0); camera.updateMatrixWorld(); decorations.follow(camera); await settled(); decorations.follow(camera); };
  return {asked, parent, decorations, go, drawn: () => decorations.stats().map(g => g.drawCalls)};
}

test('squares near the camera are asked for once, in season only, and given back', async () => {
  const {asked, parent, decorations, go, drawn} = town();
  decorations.setLamps(1);
  await decorations.setDate('2026-11-30');
  await go(0);
  assert.deepEqual(asked, []);
  await decorations.setDate('2026-12-24');
  await go(0);
  await go(9);
  assert.deepEqual(asked, ['1', 'near']);
  assert.deepEqual(drawn(), [1]);
  await go(5000);
  assert.deepEqual(asked, ['1', 'near', 'far']);
  assert.equal(parent.children[0].children.length, 1);
  await decorations.setDate('2027-01-07');
  await go(5000);
  assert.deepEqual([asked.length, drawn()], [3, [0]]);
  await decorations.setDate('2026-12-26');
  await go(5000);
  assert.deepEqual([asked.length, drawn()], [3, [1]]);
});

test('lights that arrive ask for a frame, only a group with bodies asks for new shadows', async () => {
  const calls = [], body = {star: {tubes: [{color: '#ffffff', radius: .1, glow: 0, path: [0, 0, 0, 0, 0, 2]}]}};
  const count = () => ['changed', 'drawn'].map(name => calls.filter(call => call === name).length);
  const heard = {changed: () => calls.push('changed'), drawn: () => calls.push('drawn')};
  const {decorations, go} = town(heard);
  decorations.setLamps(1);
  await decorations.setDate('2026-12-24');
  assert.deepEqual(count(), [0, 1]);            // the group itself, with nothing but homes
  await go(0);
  await go(5000);
  assert.deepEqual(count(), [0, 3]);
  await decorations.setDate('2027-02-01');
  assert.deepEqual(count(), [0, 4]);
  calls.length = 0;
  const solid = town({...heard, answer: (file, answer) => file.includes('decorations-1')
    ? {ok: true, json: async () => ({version: 1, models: body, sites: [['star', 0, 0, 0, 0]], homes})} : answer(file)});
  await solid.decorations.setDate('2026-12-24');
  await solid.go(0);
  assert.deepEqual(count(), [1, 1]);
  await solid.decorations.setDate('2027-02-01');
  assert.deepEqual(count(), [2, 1]);
});

test('every profile has its own reach, shorter on a phone', () => {
  const [high, low, minimal] = ['high', 'low', 'minimal'].map(name => PROFILES[name].festiveHomeMetres);
  assert.ok(high > low && low > minimal && minimal > 0);
});

test('by day, from high above and on a phone only what can be seen is loaded', async () => {
  const {asked, decorations, go, drawn} = town({reach: 900});
  await decorations.setDate('2026-12-24');
  await go(1000);
  assert.deepEqual(asked, ['1']);               // a wire by day
  await go(0, 1000);
  decorations.setLamps(1);
  assert.deepEqual(asked, ['1']);
  await go(1000);
  assert.deepEqual([asked.length, drawn(), decorations.stats()[0].lit], [2, [1], true]);
  decorations.setLamps(0);
  assert.deepEqual([drawn(), decorations.stats()[0].lit], [[0], false]);
});

test('a season that ends during a load leaves nothing behind, and two groups keep apart', async () => {
  const waiting = [];
  const {asked, decorations, go, drawn} = town({groups: [group, {...group, id: 'later', from: '12-20', to: '02-01'}],
    answer: (file, answer) => file.includes('near') ? new Promise(resolve => waiting.push(() => resolve(answer(file)))) : answer(file)});
  decorations.setLamps(1);
  await decorations.setDate('2026-12-24');
  await go(0);
  await decorations.setDate('2027-01-20');
  await go(0);
  for (const arrive of waiting) arrive();
  await settled();
  assert.deepEqual([asked, drawn()], [['1', '1', 'near', 'near'], [0, 1]]);
  await decorations.setDate('2026-12-24');
  await go(0);
  assert.deepEqual([asked.length, drawn()], [4, [1, 1]]);
});

test('a broken file is reported and asked for again on the next date only', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  let broken = true;
  const {asked, decorations, go, drawn} = town({answer: (file, answer) => broken && file.includes('near') ? {ok: true, json: async () => ({version: 1, strings: [1, 2]})} : answer(file)});
  await decorations.setDate('2026-12-24');
  for (let k = 0; k < 5; k++) await go(k);
  assert.deepEqual([asked, warn.mock.callCount()], [['1', 'near'], 1]);
  broken = false;
  await decorations.setDate('2026-12-25');
  await go(0);
  assert.deepEqual([asked.length, drawn()], [3, [1]]);
});

test('a calendar entry decides when the strings stand and how brightly they are lit', async () => {
  const formatter = clockFormatter('Europe/Vilnius'), at = wall => civilInstant(wall.slice(0, 10), wall.slice(11), formatter);
  const usual = {...group, id: 'usual'};
  const calendar = createCityCalendar({formatter, decorations: [group, usual], calendar: {version: 1,
    rules: {evening: {kind: 'lit', follows: 'lamps', until: '23:00', level: .5}}, entries: [{id: 'lights', decoration: 'homes', lit: 'evening'}]}});
  const {asked, parent, decorations, go, drawn} = town({groups: [group, usual], calendar});
  const seen = () => decorations.stats().map(({visible, lit, light}) => [visible, lit, light]);
  const power = () => parent.children.map(object => object.children[0].material.uniforms).map(({power, lamps}) => [power.value, lamps.value]);
  decorations.setLamps(.8);
  await decorations.setInstant(at('2026-12-05T23:59'));
  await go(1000);
  assert.deepEqual([asked, seen()], [[], [[false, false, 0], [false, false, 0]]]);
  await decorations.setInstant(at('2026-12-06T00:00'));
  await go(1000);
  assert.deepEqual(seen(), [[true, false, 0], [true, true, .8]]);    // past the cutoff of the evening before
  assert.deepEqual(asked, ['1', '1', 'near']);                       // unlit wires are too thin to see from here
  await decorations.setInstant(at('2026-12-06T22:59'));
  await go(1000);
  assert.deepEqual([seen(), power(), drawn()], [[[true, true, .4], [true, true, .8]], [[.4, .8], [.8, .8]], [1, 1]]);
  await decorations.setInstant(at('2026-12-06T23:00'));
  assert.deepEqual([seen(), power(), drawn()], [[[true, false, 0], [true, true, .8]], [[0, .8], [.8, .8]], [0, 1]]);
  await decorations.setInstant(at('2027-01-07T00:00'));
  assert.deepEqual([seen(), drawn(), asked.length], [[[false, false, 0], [false, false, 0]], [0, 0], 4]);
});

test('squares keep their places beside the sites of the group, and everything goes with the scene', async () => {
  const star = {star: {tubes: [{color: '#ffffff', radius: .1, glow: 0, path: [0, 0, 0, 0, 0, 2]}]}}, waiting = [];
  const {parent, decorations, go} = town({answer: (file, answer) => file.includes('decorations-1')
    ? {ok: true, json: async () => ({version: 1, models: star, sites: [['star', 900, 40, 0, 0]], homes})}
    : file.includes('far') ? new Promise(resolve => waiting.push(() => resolve(answer(file)))) : answer(file)});
  decorations.setLamps(1);
  await decorations.setDate('2026-12-24');
  await go(0);
  const object = parent.children[0], [body, square] = object.children, freed = [];
  assert.deepEqual(square.getWorldPosition(new THREE.Vector3()).toArray(), [0, 0, 0]);
  assert.ok(new THREE.Box3().setFromObject(body).distanceToPoint(new THREE.Vector3(900, 1, 40)) < .1);
  assert.equal(decorations.totals().materials, 4);
  for (const part of [square.geometry, square.material]) part.addEventListener('dispose', () => freed.push(part));
  await go(2700);                               // the far square is on its way, the near one still there
  assert.equal(waiting.length, 1);
  decorations.dispose();
  for (const arrive of waiting) arrive();
  await settled();
  assert.deepEqual([freed.length, parent.children.length, object.children.length, decorations.totals().materials], [2, 0, 2, 0]);
});

// The build finds the edges from the footprint alone (harness/festive_homes.py). Here they meet the roofs the game draws, with a
// wing and with a courtyard too. The same file is compared with the build in tests/test_festive_homes.py.
test('the roof edges taken by the build are where the game draws them', () => {
  const cases = JSON.parse(readFileSync(new URL('./fixtures/festive-roofs.json', import.meta.url)));
  for (const {roof, rings, edges} of cases) {
    const feature = {id: 'x', properties: {height_m: 6.4, fabric: {family: 'plaster', roof}}}, out = {positions: [], uvs: [], colors: []};
    const shape = footprintShape(rings.map(ring => [...ring, ring[0]]), p => p);
    const {wallEnd, end} = appendOrdinaryBuilding(feature, shape, 0, () => 0, out);
    const vertex = i => new THREE.Vector3().fromArray(out.positions, 3 * i), near = new THREE.Vector3();
    const triangles = [];
    for (let i = wallEnd; i < end; i += 3) triangles.push(new THREE.Triangle(vertex(i), vertex(i + 1), vertex(i + 2)));
    for (const e of edges) for (const s of [.02, .5, .98]) {
      const p = new THREE.Vector3(...e.slice(0, 3)).lerp(new THREE.Vector3(...e.slice(3)), s);
      const away = Math.min(...triangles.filter(t => t.getArea() > 1e-6).map(t => t.closestPointToPoint(p, near).distanceTo(p)));
      assert.ok(away < .02, `${roof}, ${rings.length} rings: ${away.toFixed(3)} m from the roof at ${p.toArray()}`);
    }
  }
});
