import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {ASK_AGAIN_S, START_WAIT_S, boxDistance, createCalendarAreas} from '../src/calendar-areas.js';
import {createCityCalendar} from '../src/city-calendar.js';
import {startClock} from '../src/city-clock.js';
import {createDecorations, decorationGeometry} from '../src/decorations.js';
import {PROFILES} from '../src/device-profile.js';
import {WAITS_S} from '../src/named-fetch.js';
import {civilInstant, clockFormatter} from '../src/start-time.js';

const ZONE = 'Europe/Vilnius', formatter = clockFormatter(ZONE);
const at = wall => civilInstant(wall.slice(0, 10), wall.slice(11), formatter);
const project = ([lon, lat]) => [lon * 1000, -lat * 1000];   // a fictional city: a thousandth of a degree is a metre
const tasks = async () => { for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve)); };
const daily = (...intervals) => Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map(day => [day, intervals]));

const content = (lon, lat) => ({version: 1, models: {star: {tubes: [{color: '#ffffff', radius: 0.1, glow: 2, path: [0, 0, 1, 0, 0, 2]}],
  bulbs: [{color: '#ff0000', size: 0.2, at: [1, 0, 3]}], pools: [{color: '#ffffff', radius: 2, strength: 0.5, at: [0, 0, 0]}]}},
sites: [['star', lon, lat, 5, 0]]});
// Every district says the same with the same local ids: a stall whose garland goes out at 23:00 and a tree on the street lamps.
const calendar = {version: 1, rules: {
  evening: {kind: 'lit', follows: 'lamps', until: '23:00'}, trading: {kind: 'open', hours: {weekly: daily(['10:00', '21:00'])}},
  evenings: {kind: 'performs', shows: [{id: 'song', hours: {weekly: daily(['18:00', '19:00'])}}]},
}, entries: [{id: 'stall', site: 'square', decoration: 'stall', lit: 'evening', open: 'trading', performs: 'evenings'}]};

// A row of districts of 2 km, 20 km apart: `names` from west to east.
const district = (id, i) => {
  const west = 20 * i, group = name => ({id: name, from: '12-01', to: '01-06', file: `${id}-${name}.json`, bbox: [west + 0.9, 0.9, west + 1.1, 1.1]});
  return {row: {id, bbox: [west, 0, west + 2, 2], file: `${id}.json`}, site: content(west + 1, 1),
    file: {version: 1, id, decorations: [group('stall'), group('tree')], calendar: structuredClone(calendar)}};
};
const over = (i, y = 100) => ({x: 20000 * i + 1000, y, z: -1000});

function city(names, {reach = 3000, keep = 12, limit = 48, answer = () => null, wait, now, inline = null} = {}) {
  const districts = new Map(names.map((name, i) => [name, district(name, i)])), asked = [], parent = new THREE.Group(), changes = [];
  const load = async url => {
    const file = url.pathname.split('/').pop(), name = file.replace(/(-stall|-tree)?\.json$/, '');
    asked.push(file);
    const own = await answer(file, districts);
    if (own) return own;
    return {ok: true, json: async () => structuredClone(file === name + '.json' ? districts.get(name).file : districts.get(name).site)};
  };
  let decorations = null, clock = null;
  const areas = createCalendarAreas({areas: [...districts.values()].map(({row}) => row), inline, baseUrl: 'https://example.org/town/', formatter, project,
    reach, keep, load, wait, now, onChange: () => { changes.push(areas.groups().length); decorations.setGroups(areas.groups()); clock?.refresh(); }});
  decorations = createDecorations({groups: inline?.decorations, baseUrl: 'https://example.org/town/', parent, project, calendar: areas, reach, limit, load, wait});
  return {areas, decorations, asked, parent, changes, districts,
    set clock(value) { clock = value; },
    async go(eye) { decorations.update(eye); areas.update(eye); await tasks(); },
    seen: () => parent.children.filter(o => o.visible).map(o => o.name.split(': ')[1]).sort()};
}

function clockOf(town, wall, speed = 0) {
  const elements = new Map(), seen = {paints: 0};
  const element = id => elements.get(id) ?? elements.set(id, {checked: true}).get(id);
  globalThis.document = Object.assign(new EventTarget(), {getElementById: element});
  globalThis.window = new EventTarget();
  globalThis.location = {search: `?date=${wall.slice(0, 10)}&time=${wall.slice(11)}&speed=${speed}`, href: 'https://example.org/'};
  const scene = new THREE.Scene();
  scene.background = new THREE.Color();
  const clock = startClock({bbox: [25.2, 54.6, 25.3, 54.7], clock: {date: '2026-07-01', timeZone: ZONE}}, scene, {}, {setLight() {}, setSun() {}},
    new THREE.HemisphereLight(), {setIntensity() {}}, {streetSpace: {userData: {setNight() {}}}}, () => { seen.paints++; }, null, null, null,
    town.decorations, town.areas);
  town.clock = clock;
  clock.tick(0);
  return {clock, seen};
}
test.afterEach(() => { for (const name of ['document', 'window', 'location']) delete globalThis[name]; });

test('the distance to a box is on the ground and in height, and nothing within it', () => {
  assert.equal(boxDistance([0, 0, 10, 10], {x: 5, y: 0, z: 5}), 0);
  assert.equal(boxDistance([0, 0, 10, 10], {x: 5, y: 300, z: 5}), 300);
  assert.equal(boxDistance([0, 0, 10, 10], {x: 13, y: 0, z: -4}), 5);
});

test('a scene of one district reads as its own calendar, whatever the camera does', async () => {
  const decorations = [{id: 'stall', from: '12-01', to: '01-06', file: 'a-stall.json'}, {id: 'tree', from: '12-01', to: '01-06', file: 'a-tree.json'}];
  const plain = createCityCalendar({calendar, decorations, formatter}), town = city([], {inline: {calendar, decorations}, reach: 1, limit: 1,
    answer: () => ({ok: true, json: async () => content(1, 1)})});
  const {areas} = town;
  for (const wall of ['2026-12-24T18:30', '2026-12-24T23:00', '2026-07-01T12:00']) {
    const instant = at(wall);
    assert.deepEqual(areas.snapshot(instant, 0.8), plain.snapshot(instant, 0.8));
    for (const id of ['stall', 'tree', 'nobody', 'a/stall']) {
      assert.deepEqual(areas.at(id, instant), plain.at(id, instant));
      assert.deepEqual(areas.ofDecoration(id, instant), plain.ofDecoration(id, instant));
      assert.equal(areas.ownLight(id), plain.ownLight(id));
    }
    assert.deepEqual(areas.atSite('square', instant), plain.atSite('square', instant));
    assert.equal(areas.nextChange(instant), plain.nextChange(instant));
  }
  assert.deepEqual(areas.sites(), ['square']);
  assert.deepEqual(areas.groups(), decorations);
  // Neither the reach nor the limit holds for groups without a box, and the camera changes nothing.
  await town.decorations.setDate('2026-12-24', at('2026-12-24T18:30'));
  await town.go(over(500));
  assert.deepEqual(town.seen(), ['stall', 'tree']);
  assert.deepEqual([town.changes, town.asked], [[], ['a-stall.json', 'a-tree.json']]);
});

test('districts with the same local ids stay apart', async () => {
  const town = city(['port', 'hill'], {reach: 30000}), instant = at('2026-12-24T18:30');
  await town.go(over(0));
  const {areas} = town;
  assert.deepEqual(areas.groups().map(row => row.id), ['port/stall', 'port/tree', 'hill/stall', 'hill/tree']);
  assert.deepEqual(areas.snapshot(instant).map(({id, decoration, area}) => [id, decoration, area]),
    [['port/stall', 'port/stall', 'port'], ['port/tree', 'port/tree', 'port'], ['hill/stall', 'hill/stall', 'hill'], ['hill/tree', 'hill/tree', 'hill']]);
  assert.deepEqual(areas.at('hill/stall', instant).performances, [{id: 'hill/song', elapsed: 1800}]);
  assert.equal(areas.at('stall', instant), null);
  assert.deepEqual(areas.sites(), ['square']);
  assert.deepEqual(areas.atSite('square', instant).map(state => state.id), ['port/stall', 'hill/stall']);
  assert.deepEqual(areas.atSite('square', instant, 'hill').map(state => state.id), ['hill/stall']);
  assert.deepEqual(areas.atSite('square', instant, 'nowhere'), []);
});

test('a view costs the same with 3 and with 60 districts', async t => {
  const cost = async count => {
    const names = ['port', 'hill', ...Array.from({length: count - 2}, (_, i) => 'far' + i)];
    const town = city(names, {reach: 10500});
    const {clock} = clockOf(town, '2026-12-24T20:00');
    await town.go({x: 11000, y: 100, z: -1000});   // between the first two
    const {index, areas, ...counts} = town.areas.stats();
    assert.equal(index, count);
    const materials = new Set(town.parent.children.flatMap(object => object.children.map(mesh => mesh.material)));
    return {...counts, areas, rows: town.areas.groups().length, entries: town.areas.snapshot(clock.instant).length, asked: town.asked.sort(),
      totals: town.decorations.totals(), materials: materials.size, objects: town.parent.children.length};
  };
  const few = await cost(3), many = await cost(60);
  assert.deepEqual(many, few);
  t.diagnostic(JSON.stringify(many));
  assert.deepEqual([few.inReach, few.loaded, few.fetches, few.rows], [2, 2, 2, 4]);
  assert.deepEqual(few.totals, {rows: 4, present: 4, loading: 0, fetches: 4, materials: 6, drawCalls: 12});
  assert.equal(few.materials, 6, 'the equal rules of two districts share one set');
});

test('a tour of the city leaves nothing behind but what is kept', async () => {
  const names = Array.from({length: 20}, (_, i) => 'd' + i), town = city(names, {keep: 4});
  // Each district has a lighting rule of its own.
  names.forEach((name, i) => { town.districts.get(name).file.calendar.rules.evening.until = `22:${10 + i}`; });
  town.decorations.setDate('2026-12-24', at('2026-12-24T20:00'));
  let freed = 0;
  for (let i = 0; i < names.length; i++) {
    await town.go(over(i));
    assert.deepEqual(town.seen(), [`d${i}/stall`, `d${i}/tree`]);
    assert.equal(town.decorations.totals().materials, 6);
    for (const mesh of town.parent.children.flatMap(object => object.children)) mesh.geometry.addEventListener('dispose', () => { freed++; });
  }
  const {loaded, kept} = town.areas.stats();
  assert.deepEqual([loaded, kept], [1, 3]);
  assert.equal(freed, 19 * 6);
  town.decorations.dispose();
  assert.equal(freed, 20 * 6);
  assert.equal(town.parent.children.length, 0);
});

test('a district comes at the reach, leaves at 1.25 times that and comes back without its file', async () => {
  const town = city(['port'], {reach: 3000});
  town.decorations.setDate('2026-12-24', at('2026-12-24T20:00'));
  const away = metres => ({x: 2000 + metres, y: 0, z: -1000});
  const files = () => town.asked.filter(file => file === 'port.json').length;
  await town.go(away(3100));
  assert.deepEqual([files(), town.areas.stats().inReach], [0, 0]);
  await town.go(away(3060));
  await town.go(away(2990));
  assert.equal(files(), 1);
  await town.go(away(3700));
  assert.equal(town.areas.at('port/stall', at('2026-12-24T20:00')).present, true);
  await town.go(away(3800));
  assert.equal(town.areas.at('port/stall', at('2026-12-24T20:00')), null);
  assert.deepEqual([town.areas.groups(), town.areas.stats().kept, town.parent.children.length], [[], 1, 0]);
  await town.go(away(3200));
  assert.equal(town.areas.stats().inReach, 0);
  await town.go(away(1000));
  assert.deepEqual(town.seen(), ['port/stall', 'port/tree']);
  assert.equal(files(), 1);
});

test('nothing is worked out while the camera has moved less than 50 m', async () => {
  const town = city(['port'], {reach: 3000});
  await town.go({x: 5040, y: 0, z: -1000});
  await town.go({x: 4995, y: 0, z: -1000});
  assert.equal(town.areas.stats().inReach, 0);
  await town.go({x: 4989, y: 0, z: -1000});
  assert.equal(town.areas.stats().inReach, 1);
});

test('a district left while its file is on the way is dropped, and asked for again on return', async () => {
  const waiting = [];
  const town = city(['port', 'hill'], {answer: file => file === 'port.json' ? new Promise(resolve => { waiting.push(() => resolve(null)); }) : null});
  await town.go(over(0));
  await town.go({...over(0), y: 5000});
  waiting.shift()();
  await tasks();
  assert.deepEqual([town.changes, town.areas.stats().kept, town.areas.stats().loading], [[], 0, 0]);
  await town.go(over(0));
  assert.equal(waiting.length, 1);
  // Left and back before the answer: the request under way serves.
  await town.go({...over(0), y: 5000});
  await town.go(over(0));
  assert.equal(waiting.length, 1);
  waiting.shift()();
  await town.areas.settled();
  assert.deepEqual(town.changes, [2]);
});

test('a group left while its file is on the way is not built', async () => {
  const waiting = [];
  const town = city(['port'], {answer: file => file.endsWith('-tree.json') ? new Promise(resolve => { waiting.push(() => resolve(null)); }) : null});
  town.decorations.setDate('2026-12-24', at('2026-12-24T20:00'));
  await town.go(over(0));
  assert.deepEqual(town.seen(), ['port/stall']);
  await town.go({...over(0), y: 5000});
  waiting.shift()();
  await tasks();
  assert.equal(town.parent.children.length, 0);
});

test('a boundary passed while a district loads is not missed, and its next one is painted', async () => {
  let arrive;
  const town = city(['port'], {answer: file => file === 'port.json' ? new Promise(resolve => { arrive = () => resolve(null); }) : null});
  const {clock} = clockOf(town, '2026-12-24T20:59', 1);
  await town.go(over(0));
  assert.equal(town.areas.nextChange(clock.instant), Infinity);
  clock.tick(120000);
  arrive();
  await tasks();
  assert.equal(town.areas.at('port/stall', clock.instant).opening, 'closed');
  const garland = () => town.decorations.stats().find(row => row.id === 'port/stall');
  assert.ok(garland().lit);
  clock.tick(120000 + at('2026-12-24T23:00') - clock.instant);
  assert.equal(clock.instant, at('2026-12-24T23:00'));
  assert.ok(garland().visible && !garland().lit);
});

test('a paused clock is painted once when a district arrives, and stays paused', async () => {
  const town = city(['port']), {clock, seen} = clockOf(town, '2026-12-24T22:30'), instant = clock.instant, paints = seen.paints;
  let events = 0;
  document.addEventListener('city-time-change', () => { events++; });
  await town.go(over(0));
  assert.deepEqual([seen.paints, events, clock.instant, clock.paused], [paints + 1, 1, instant, true]);
  assert.deepEqual(town.seen(), ['port/stall', 'port/tree']);
  assert.ok(town.decorations.stats().every(row => row.lit), 'the lamps burn already');
  await town.go({...over(0), y: 5000});
  assert.equal(seen.paints, paints + 2);
  assert.deepEqual(town.decorations.stats(), []);
});

test('no more groups exist at once than the limit, the nearest that stand first', async () => {
  const town = city(['port'], {reach: 5000, limit: 2});
  town.districts.get('port').file.decorations = [0, 1, 2, 3].map(i =>
    ({id: 'g' + i, from: i ? '12-01' : '07-01', to: i ? '01-06' : '07-02', file: 'port-tree.json', bbox: [0.5 * i, 1, 0.5 * i + 0.01, 1.01]}));
  town.districts.get('port').file.calendar = undefined;
  town.decorations.setDate('2026-12-24', at('2026-12-24T12:00'));
  await town.go({x: 0, y: 10, z: -1000});
  assert.deepEqual(town.seen(), ['port/g1', 'port/g2']);   // g0 is nearer, but it is not its season
  await town.go({x: 1500, y: 10, z: -1000});
  assert.deepEqual(town.seen(), ['port/g2', 'port/g3']);
  assert.equal(town.decorations.totals().present, 2);
  await town.decorations.setDate('2027-03-01', at('2027-03-01T12:00'));
  assert.deepEqual([town.seen(), town.decorations.totals().present], [[], 2]);   // hidden, not taken apart
});

test('equal lighting rules share materials whatever the order of their fields, and other rules do not', async () => {
  const town = city(['port', 'hill', 'mill'], {reach: 50000});
  town.districts.get('hill').file.calendar.rules.evening = {until: '23:00', status: 'Estimated', follows: 'lamps', kind: 'lit'};
  town.districts.get('mill').file.calendar.rules.evening.until = '22:00';
  town.decorations.setDate('2026-12-24', at('2026-12-24T20:00'));
  await town.go(over(1));
  const materials = id => town.parent.children.find(object => object.name.endsWith(id)).children.map(mesh => mesh.material);
  assert.ok(materials('port/stall').every((material, i) => material === materials('hill/stall')[i]));
  assert.ok(materials('port/stall').every((material, i) => material !== materials('mill/stall')[i]));
});

test('a file that fails holds up the start for one attempt only, and is asked for again', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  let missing = true, again;
  const town = city(['port'], {answer: file => file === 'port.json' && missing ? {ok: false, status: 404} : null,
    wait: () => new Promise(resolve => { again = resolve; })});
  town.areas.update(over(0));
  await town.areas.settled();
  assert.equal(town.areas.stats().loaded, 0);
  missing = false;
  again();
  await tasks();
  assert.equal(town.areas.stats().loaded, 1);
  assert.equal(warn.mock.callCount(), 0);
});

test('a district that failed every time is asked for once more as the camera moves within reach, but not at every step', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  let offline = true, ms = 5000;
  const town = city(['port'], {answer: file => { if (offline && file === 'port.json') throw new TypeError('offline'); }, wait: async () => {}, now: () => ms});
  const asks = () => town.asked.filter(file => file === 'port.json').length, all = 1 + WAITS_S.length;
  const step = async i => { await town.go({...over(0), x: 1000 + 100 * i}); await tasks(); await tasks(); };
  for (const i of [0, 1, 2]) await step(i);
  assert.equal(asks(), all);
  ms += 1000 * ASK_AGAIN_S - 1;
  await step(3);
  assert.equal(asks(), all);
  ms += 1;
  await step(4);
  assert.equal(asks(), all + 1, 'one more try, not a round of them');
  await step(5);
  assert.equal(asks(), all + 1);
  await town.go({...over(0), y: 5000});
  await town.go(over(0));   // back at once: asked for as new
  await tasks();
  assert.equal(asks(), 2 * all + 1);
  offline = false;
  ms += 1000 * ASK_AGAIN_S;
  await step(6);
  assert.deepEqual([asks(), town.areas.stats().loaded], [2 * all + 2, 1]);
  ms += 1000 * ASK_AGAIN_S;
  await step(7);
  assert.equal(asks(), 2 * all + 2);
  assert.equal(warn.mock.callCount(), 2);
});

test('the start does not wait for a request that is never answered, and the district comes when it comes', async () => {
  let arrive, over3;
  const waits = [], town = city(['port'], {answer: file => file === 'port.json' ? new Promise(resolve => { arrive = () => resolve(null); }) : null,
    wait: seconds => new Promise(resolve => { waits.push(seconds); over3 = resolve; })});
  await town.areas.settled(START_WAIT_S);   // nothing is asked for: nothing to wait for
  assert.deepEqual(waits, []);
  await town.go(over(0));
  let ready = false;
  const start = town.areas.settled(START_WAIT_S).then(() => { ready = true; });
  await tasks();
  assert.deepEqual([waits, ready], [[START_WAIT_S], false]);
  over3();
  await start;
  assert.equal(town.areas.stats().loaded, 0);
  arrive();
  await tasks();
  assert.deepEqual([town.areas.stats().loaded, town.changes], [1, [2]]);
  await town.areas.settled(START_WAIT_S);
  assert.equal(waits.length, 1);
});

test('the districts used last stay read, also those that were used again', async () => {
  const town = city(['port', 'hill', 'mill'], {keep: 2});
  for (const i of [0, 1, 0, 2, 0]) await town.go(over(i));
  assert.deepEqual(town.asked.filter(file => !file.includes('-')), ['port.json', 'hill.json', 'mill.json']);
  await town.go(over(1));
  assert.equal(town.asked.filter(file => file === 'hill.json').length, 2);
});

test('a district with a broken calendar keeps its decorations and leaves the others alone', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const town = city(['port', 'hill', 'mill'], {reach: 50000}), instant = at('2026-12-24T22:00');
  town.districts.get('port').file.calendar.rules.evening.until = 'late';
  town.districts.get('mill').file.version = 2;
  await town.go(over(1));
  assert.deepEqual(town.areas.stats().areas.map(area => area.id), ['port', 'hill']);
  assert.deepEqual([town.areas.at('port/stall', instant).present, town.areas.at('port/stall', instant).opening], [true, null]);
  assert.equal(town.areas.at('hill/stall', instant).opening, 'closed');
  assert.equal(warn.mock.callCount(), 2);
});

test('nothing arrives after the scene is gone', async () => {
  let arrive;
  const town = city(['port'], {answer: () => new Promise(resolve => { arrive = () => resolve(null); })});
  await town.go(over(0));
  town.areas.dispose();
  arrive();
  await tasks();
  assert.deepEqual([town.changes, town.areas.groups()], [[], []]);
});

test('a group far from the origin is as precise as one at the origin and stands in the same place', async () => {
  const far = content(40.0001234, 40.0004321), [x, z] = project([40.0001234, 40.0004321]);
  const parent = new THREE.Group(), decorations = createDecorations({parent, project, baseUrl: 'https://example.org/', groups: [{id: 'far', from: '12-01', to: '01-06', file: 'far.json'}],
    load: async () => ({ok: true, json: async () => far})});
  await decorations.setDate('2026-12-24');
  const [object] = parent.children, bulb = new THREE.Vector3().fromBufferAttribute(object.children.at(-1).geometry.attributes.position, 0).applyMatrix4(object.matrixWorld);
  assert.ok(Math.hypot(bulb.x - (x + 1), bulb.y - 8, bulb.z - z) < 1e-6);
  const plain = new THREE.Vector3().fromBufferAttribute(decorationGeometry(far, project).bulbs.attributes.position, 0);
  assert.ok(Math.abs(plain.x - bulb.x) < 0.004 && Math.abs(plain.z - bulb.z) < 0.004);
});

test('a smaller device reaches less far and keeps less', () => {
  for (const field of ['decorationMetres', 'decorationGroups', 'calendarAreas']) {
    assert.ok(PROFILES.minimal[field] < PROFILES.low[field] && PROFILES.low[field] < PROFILES.high[field], field);
  }
});
