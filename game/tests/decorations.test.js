import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {createCityCalendar} from '../src/city-calendar.js';
import {createDecorations, decorationGeometry, standsOn} from '../src/decorations.js';
import {WAITS_S} from '../src/named-fetch.js';
import {civilInstant, clockFormatter} from '../src/start-time.js';

const content = {version: 1, models: {
  star: {tubes: [{color: '#ffffff', radius: 0.1, glow: 2, path: [0, 0, 1, 0, 0, 2]}],
    bulbs: [{color: '#ff0000', size: 0.2, at: [1, 0, 3]}], pools: [{color: '#ffffff', radius: 2, strength: 0.5, at: [0, 0, 0]}]},
  lamp: {bulbs: [{color: '#ff0000', size: 0.2, at: [1, 0, 3]}]},
}, sites: [['star', 10, -20, 5, 0], ['star', 0, 0, 0, 90]]};
const project = ([lon, lat]) => [lon, -lat];
const tree = {id: 'tree', from: '12-01', to: '01-06', file: 'decorations-1.json'};
const garland = {id: 'garland', from: '2026-12-06', to: '2026-12-27', file: 'decorations-2.json'};
const answer = {ok: true, json: async () => content};

function scene(groups = [tree, garland], options = {}) {
  const asked = [], parent = new THREE.Group();
  const decorations = createDecorations({groups, baseUrl: 'https://example.org/town/', parent, project,
    load: async url => { asked.push(url.pathname.split('/').pop()); return answer; }, ...options});
  const seen = () => parent.children.filter(o => o.visible).map(o => o.name.split(': ')[1]).sort();
  return {decorations, parent, asked, seen};
}

test('a window holds both its days, crosses New Year and can be one edition or one day', () => {
  const on = (day, from, to) => standsOn(day, {from, to});
  for (const day of ['2026-12-05', '2026-12-31', '2027-01-01', '2030-01-06']) assert.ok(on(day, '12-05', '01-06'), day);
  for (const day of ['2026-12-04', '2027-01-07', '2026-07-01', null, undefined]) assert.ok(!on(day, '12-05', '01-06'), String(day));
  assert.ok(on('2027-01-06', '2026-12-05', '2027-01-06'));
  assert.ok(!on('2027-12-24', '2026-12-05', '2027-01-06'));
  assert.deepEqual(['2026-06-23', '2026-06-24', '2026-06-25'].map(day => on(day, '06-24', '06-24')), [false, true, false]);
  assert.deepEqual(['2028-02-29', '2027-02-28', '2027-03-01'].map(day => on(day, '02-29', '02-29')), [true, false, false]);
  assert.deepEqual(['2027-02-28', '2027-03-01'].map(day => on(day, '02-29', '03-02')), [false, true]);
});

test('sites are placed east, north and up and turn clockwise', () => {
  const {body, bulbs, pools} = decorationGeometry(content, project);
  const at = i => new THREE.Vector3().fromBufferAttribute(bulbs.attributes.position, i).toArray().map(v => Math.round(v * 1000) / 1000 + 0);
  assert.deepEqual(at(0), [11, 8, 20]);
  assert.deepEqual(at(1), [0, 3, 1]);   // turned a quarter, east points south
  assert.equal(body.attributes.position.count, 2 * 4 * 6);
  assert.equal(pools.attributes.position.count, 8);
  const bare = decorationGeometry({...content, sites: [['lamp', 0, 0, 0, 0]]}, project);
  assert.equal(bare.body, null);
  assert.equal(bare.pools, null);
  assert.throws(() => decorationGeometry({...content, version: 2}, project), /version/);
});

test('each group is asked for in its own days, once, while the date moves forward and backward', async () => {
  const {decorations, parent, asked, seen} = scene();
  const walk = async (day, visible, files) => {
    await decorations.setDate(day);
    assert.deepEqual(seen(), visible, day);
    assert.equal(asked.length, files, day);
  };
  await walk('2026-07-01', [], 0);
  await walk('2026-12-01', ['tree'], 1);
  await walk('2026-12-24', ['garland', 'tree'], 2);
  await walk('2026-12-28', ['tree'], 2);     // the tree outlasts the garland
  await walk('2027-01-01', ['tree'], 2);
  await walk('2027-01-07', [], 2);
  await walk('2026-12-24', ['garland', 'tree'], 2);
  await walk('2027-12-24', ['tree'], 2);     // the garland was one edition
  await walk('2027-02-01', [], 2);
  assert.equal(parent.children.length, 2);
  assert.deepEqual(decorations.stats().map(g => [g.drawCalls, g.lit]), [[0, false], [0, false]]);
});

test('the objects stand unlit by day and light up with the street lamps', async () => {
  const {decorations} = scene([tree]);
  await decorations.setDate('2026-12-24');
  assert.deepEqual(decorations.stats(), [{id: 'tree', loaded: true, loading: false, visible: true, drawCalls: 1, lit: false}]);
  decorations.setLamps(0.4);
  assert.equal(decorations.stats()[0].drawCalls, 3);
  assert.ok(decorations.stats()[0].lit);
  decorations.setLamps(0);
  assert.equal(decorations.stats()[0].drawCalls, 1);
});

test('a date left while its file loads shows nothing, and coming back asks for nothing more', async () => {
  let arrive;
  const asked = [];
  const {decorations, parent, seen} = scene([tree], {load: url => { asked.push(url); return new Promise(resolve => { arrive = () => resolve(answer); }); }});
  const loading = decorations.setDate('2026-12-24');
  for (const day of ['2027-03-01', '2026-12-24', '2027-03-01']) decorations.setDate(day);
  arrive();
  await loading;
  assert.deepEqual(seen(), []);
  await decorations.setDate('2026-12-25');
  assert.deepEqual(seen(), ['tree']);
  assert.equal(asked.length, 1);
  assert.equal(parent.children.length, 1);
});

test('a file that is missing for a moment is asked for again while its days last', async () => {
  let missing = 2;
  const waits = [];
  const load = async () => missing-- > 0 ? {ok: false, status: 404} : answer;
  const {decorations, seen} = scene([tree], {load, wait: async seconds => { waits.push(seconds); }});
  await decorations.setDate('2026-12-24');
  assert.deepEqual(seen(), ['tree']);
  assert.equal(waits.length, 2);

  missing = Infinity;
  const left = scene([tree], {load, wait: async () => { left.decorations.setDate('2027-03-01'); }});
  await left.decorations.setDate('2026-12-24');
  assert.deepEqual(left.seen(), []);
  missing = 0;
  await left.decorations.setDate('2026-12-24');
  assert.deepEqual(left.seen(), ['tree']);
});

test('a group that fails leaves the others alone and is tried again on another date', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  let broken = true;
  const load = async url => url.pathname.endsWith('2.json') && broken ? {ok: true, json: async () => ({version: 9})} : answer;
  const {decorations, seen} = scene([tree, garland], {load});
  await decorations.setDate('2026-12-24');
  assert.deepEqual(seen(), ['tree']);
  assert.equal(warn.mock.callCount(), 1);
  broken = false;
  await decorations.setDate('2026-12-25');
  assert.deepEqual(seen(), ['garland', 'tree']);
});

test('only a group with a light of its own gets its own materials, and its glow, bulbs and pools go out together', async () => {
  const formatter = clockFormatter('Europe/Vilnius'), at = time => civilInstant('2026-12-24', time, formatter);
  const wreath = {...tree, id: 'wreath', file: 'decorations-3.json'};
  const calendar = createCityCalendar({formatter, decorations: [tree, garland, wreath], calendar: {version: 1,
    rules: {evening: {kind: 'lit', follows: 'lamps', until: '23:00'}, days: {kind: 'stands', from: garland.from, to: garland.to}},
    entries: [{id: 'lights', decoration: 'garland', stands: 'days', lit: 'evening'}]}});
  const {decorations, parent} = scene([tree, garland, wreath], {calendar});
  await decorations.setDate('2026-12-24', at('22:59'));
  decorations.setLamps(0.8);
  const materials = Object.fromEntries(parent.children.map(object => [object.name.split(': ')[1], object.children.map(mesh => mesh.material)]));
  assert.deepEqual(materials.wreath.map((material, i) => material === materials.tree[i]), [true, true, true]);
  assert.deepEqual(materials.garland.map((material, i) => material === materials.tree[i]), [false, false, false]);
  // The program of the body is the same one: three keys it by the text of this function.
  assert.equal(materials.garland[0].customProgramCacheKey(), materials.tree[0].customProgramCacheKey());
  const powers = id => materials[id].map(material => {
    if (material.uniforms) return material.uniforms.power.value;
    const shader = {uniforms: {}, vertexShader: '', fragmentShader: ''};
    material.onBeforeCompile(shader);
    return shader.uniforms.lampPower.value;
  });
  assert.deepEqual(powers('garland'), [0.8, 0.8, 0.8]);
  await decorations.setInstant(at('23:00'));
  assert.deepEqual(powers('garland'), [0, 0, 0]);
  assert.deepEqual(powers('tree'), [0.8, 0.8, 0.8]);
  assert.deepEqual(decorations.stats().map(({id, drawCalls, lit, light}) => [id, drawCalls, lit, light]),
    [['tree', 3, true, 0.8], ['garland', 1, false, 0], ['wreath', 3, true, 0.8]]);
});

test('groups on one lighting rule share one set of materials, whatever their days', async () => {
  const formatter = clockFormatter('Europe/Vilnius'), at = time => civilInstant('2026-12-24', time, formatter);
  const many = Array.from({length: 20}, (_, i) => ({...tree, id: 'garland-' + i, file: `g${i}.json`}));
  const past = {...tree, id: 'past', from: '2025-12-01', to: '2025-12-31', file: 'past.json'};
  const other = {...tree, id: 'other', file: 'other.json'};
  const groups = [tree, ...many, past, other];
  const calendar = createCityCalendar({formatter, decorations: groups, calendar: {version: 1,
    rules: {evening: {kind: 'lit', follows: 'lamps', until: '23:00'}, late: {kind: 'lit', follows: 'lamps', until: '23:30'}},
    entries: [...many, past].map(({id}) => ({id, decoration: id, lit: 'evening'})).concat({id: 'other', decoration: 'other', lit: 'late'})}});
  const {decorations, parent} = scene(groups, {calendar});
  decorations.setLamps(0.8);
  await decorations.setDate('2026-12-24', at('22:00'));
  const materials = ids => new Set(parent.children.filter(o => ids.includes(o.name.split(': ')[1])).flatMap(o => o.children.map(mesh => mesh.material)));
  const ids = many.map(({id}) => id);
  assert.equal(parent.children.length, 22);
  assert.equal(materials(ids).size, 3);
  assert.equal(materials(['tree', ...ids]).size, 6);
  assert.equal(materials(['tree', 'other', ...ids]).size, 9);
  const light = () => Object.fromEntries(decorations.stats().map(row => [row.id, row.light]));
  // `past` follows the same rule but is away: it must not darken the others.
  assert.deepEqual(light(), {tree: 0.8, ...Object.fromEntries(ids.map(id => [id, 0.8])), past: 0, other: 0.8});
  await decorations.setInstant(at('23:00'));
  assert.deepEqual(light(), {tree: 0.8, ...Object.fromEntries(ids.map(id => [id, 0])), past: 0, other: 0.8});
  await decorations.setInstant(at('23:30'));
  assert.equal(light().other, 0);
  assert.equal(light().tree, 0.8);
});

test('the shadows are drawn again when the calendar puts a group up or away, and not when only a light turns', async () => {
  const formatter = clockFormatter('Europe/Vilnius'), at = wall => civilInstant(wall.slice(0, 10), wall.slice(11), formatter);
  let turned = 0;
  const calendar = createCityCalendar({formatter, decorations: [garland], calendar: {version: 1,
    rules: {evening: {kind: 'lit', follows: 'lamps', until: '23:00'}}, entries: [{id: 'lights', decoration: 'garland', lit: 'evening'}]}});
  const {decorations} = scene([garland], {calendar, changed: () => { turned++; }});
  decorations.setLamps(1);
  const shown = async wall => { await decorations.setInstant(at(wall)); return turned; };
  assert.equal(await shown('2026-12-05T23:59'), 0);
  assert.equal(await shown('2026-12-06T00:00'), 1);
  assert.equal(await shown('2026-12-06T22:00'), 1);
  assert.equal(await shown('2026-12-06T23:00'), 1);
  assert.equal(await shown('2026-12-27T23:59'), 1);
  assert.equal(await shown('2026-12-28T00:00'), 2);
  assert.equal(await shown('2026-12-20T12:00'), 3);
});

// Groups with a box, a metre to a degree: `x` is where a group stands.
const boxed = (id, x, days = {}) => ({...tree, id, file: id + '.json', bbox: [x, 0, x, 0], ...days});
const eye = x => ({x, y: 0, z: 0});
const tasks = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
const present = ({decorations}) => decorations.stats().filter(row => row.loaded).map(row => row.id);
const absent = {ok: false, status: 404};

test('the materials of a rule are freed when its last group goes, and the rest when the scene goes', async () => {
  const rules = {garland: {kind: 'lit', follows: 'lamps', until: '23:00'}};
  const calendar = {ownLight: id => rules[id] ?? null, nextChange: () => Infinity,
    ofDecoration: () => ({present: true, lighting: {level: 1, followsLamps: true}})};
  const {decorations, parent} = scene([tree, garland], {calendar}), freed = [];
  await decorations.setDate('2026-12-24', 0);
  for (const object of parent.children) {
    for (const {material} of object.children) material.addEventListener('dispose', () => freed.push(object.name.split(': ')[1]));
  }
  await decorations.setGroups([tree]);
  assert.deepEqual(freed, ['garland', 'garland', 'garland']);
  assert.equal(decorations.totals().materials, 3);
  await decorations.setGroups([tree, garland]);   // a new set, which the scene frees at its end
  const again = parent.children.find(object => object.name.endsWith('garland'));
  for (const {material} of again.children) material.addEventListener('dispose', () => freed.push('again'));
  freed.length = 0;
  decorations.dispose();
  assert.deepEqual(freed.sort(), ['again', 'again', 'again', 'tree', 'tree', 'tree']);
  assert.equal(decorations.totals().materials, 0);
});

test('a group whose lighting rule changes is built again with the materials of the new one', async () => {
  let until = '23:00';
  const calendar = {ownLight: () => ({kind: 'lit', follows: 'lamps', until}), nextChange: () => Infinity,
    ofDecoration: () => ({present: true, lighting: {level: 1, followsLamps: true}})};
  const {decorations, parent, seen} = scene([garland], {calendar});
  await decorations.setDate('2026-12-24', 0);
  const [before] = parent.children, freed = new Set();
  for (const {geometry, material} of before.children) for (const part of [geometry, material]) part.addEventListener('dispose', () => freed.add(part));
  until = '22:00';
  await decorations.setGroups([garland]);
  assert.deepEqual([seen(), parent.children.length, freed.size], [['garland'], 1, 6]);
  assert.ok(parent.children[0].children.every(({material}) => !freed.has(material)));
});

test('two groups at the limit do not take turns', async () => {
  const town = scene([boxed('west', 0), boxed('east', 1000)], {groupReach: 5000, limit: 1});
  await town.decorations.setDate('2026-12-24');
  const at = async x => { await town.decorations.update(eye(x)); return town.seen(); };
  assert.deepEqual(await at(480), ['west']);
  assert.deepEqual(await at(540), ['west']);   // the other one is nearer now, but not by enough
  assert.deepEqual(await at(600), ['east']);
  assert.deepEqual(await at(540), ['east']);
  assert.deepEqual(await at(400), ['west']);
});

test('a group comes at the reach and leaves at 1.25 times that, and the shadows are drawn again both times', async () => {
  let turned = 0;
  const town = scene([boxed('west', 0)], {groupReach: 1000, changed: () => { turned++; }});
  await town.decorations.setDate('2026-12-24');
  const at = async x => { await town.decorations.update(eye(x)); return [present(town).length, turned]; };
  assert.deepEqual(await at(1100), [0, 0]);
  assert.deepEqual(await at(990), [1, 1]);
  assert.deepEqual(await at(1240), [1, 1]);
  assert.deepEqual(await at(1300), [0, 2]);
  assert.deepEqual(await at(1100), [0, 2]);
});

test('a group that stands goes before a nearer one that is loaded and does not', async () => {
  const town = scene([boxed('eve', 0, {from: '12-24', to: '12-24'}), boxed('feast', 300, {from: '12-24', to: '12-26'})], {groupReach: 5000, limit: 1});
  await town.decorations.update(eye(0));
  await town.decorations.setDate('2026-12-24');
  assert.deepEqual(town.seen(), ['eve']);
  await town.decorations.setDate('2026-12-25');
  assert.deepEqual(town.seen(), ['feast']);
});

test('a group in reach keeps its place while its file loads, whatever the date', async () => {
  let arrive;
  const asked = [], town = scene([boxed('west', 0)], {groupReach: 1000, load: url => { asked.push(url); return new Promise(resolve => { arrive = () => resolve(answer); }); }});
  town.decorations.update(eye(0));
  const loading = town.decorations.setDate('2026-12-24');
  town.decorations.setDate('2027-03-01');
  arrive();
  await loading;
  assert.deepEqual([present(town), town.seen()], [['west'], []]);
  await town.decorations.setDate('2026-12-24');
  assert.deepEqual([town.seen(), asked.length], [['west'], 1]);
});

test('a missing file is not asked for again once its days are over or the camera has left', async () => {
  for (const leave of [({decorations}) => decorations.setDate('2027-03-01'), ({decorations}) => decorations.update(eye(9000))]) {
    let asks = 0;
    const town = scene([boxed('west', 0)], {groupReach: 1000, load: async () => { asks++; return absent; }, wait: async () => { leave(town); }});
    town.decorations.update(eye(0));
    await town.decorations.setDate('2026-12-24');
    assert.equal(asks, 1);
  }
});

test('a group that failed is asked for again when the camera comes back, on the same date', async t => {
  t.mock.method(console, 'warn', () => {});
  let missing = true;
  const town = scene([boxed('west', 0)], {groupReach: 1000, load: async () => missing ? absent : answer, wait: async () => {}});
  await town.decorations.setDate('2026-12-24');
  await town.decorations.update(eye(0));
  missing = false;
  await town.decorations.update(eye(100));
  assert.deepEqual(town.seen(), []);
  await town.decorations.update(eye(9000));
  await town.decorations.update(eye(0));
  assert.deepEqual(town.seen(), ['west']);
});

test('groups whose files fail take no place from the others, not while they are asked for again either', async t => {
  t.mock.method(console, 'warn', () => {});
  const missing = new Set(['g0.json', 'g1.json']), groups = [0, 1, 2, 3].map(i => boxed('g' + i, 100 * i));
  let held = null;
  const load = async url => {
    const file = url.pathname.split('/').pop();
    if (held && missing.has(file)) await held;
    return missing.has(file) ? absent : answer;
  };
  const town = scene(groups, {groupReach: 5000, limit: 2, load, wait: async () => {}});
  town.decorations.update(eye(0));
  await town.decorations.setDate('2026-12-24');
  assert.deepEqual(town.seen(), ['g2', 'g3'], 'the camera need not move for it');

  // The next date asks again. The two that are there stay until a nearer one is in.
  let answerNow;
  held = new Promise(resolve => { answerNow = resolve; });
  const asking = town.decorations.setDate('2026-12-25');
  await tasks();
  assert.deepEqual(town.decorations.stats().map(row => [row.loading, row.visible]), [[true, false], [true, false], [false, true], [false, true]]);
  missing.delete('g0.json');
  answerNow();
  await asking;
  assert.deepEqual(town.seen(), ['g0', 'g2']);
  assert.equal(town.parent.children.length, 2);
});

test('of the groups that failed the next one is asked for when the nearest fails again', async t => {
  t.mock.method(console, 'warn', () => {});
  const missing = new Set(['g0.json', 'g1.json']);
  const town = scene([0, 1, 2].map(i => boxed('g' + i, 100 * i)), {groupReach: 5000, limit: 1, wait: async () => {},
    load: async url => missing.has(url.pathname.split('/').pop()) ? absent : answer});
  town.decorations.update(eye(0));
  await town.decorations.setDate('2026-12-24');
  assert.deepEqual(town.seen(), ['g2']);
  missing.delete('g1.json');
  await town.decorations.setDate('2026-12-25');
  assert.deepEqual([town.seen(), present(town)], [['g1'], ['g1']]);
});

test('a file that fails after the scene is gone draws nothing', async t => {
  t.mock.method(console, 'warn', () => {});
  let fail, turned = 0, asks = 0;
  const last = new Promise(resolve => { fail = () => resolve(absent); });
  const town = scene([boxed('west', 0), boxed('east', 100)], {groupReach: 1000, changed: () => { turned++; }, wait: async () => {},
    load: async url => url.pathname.endsWith('east.json') ? answer : asks++ < WAITS_S.length ? absent : last});
  town.decorations.update(eye(0));
  const loading = town.decorations.setDate('2026-12-24');
  await tasks();
  assert.deepEqual([turned, asks], [1, 1 + WAITS_S.length]);
  town.decorations.dispose();
  fail();
  await loading;
  assert.equal(turned, 1);
});
