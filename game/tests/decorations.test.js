import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {createCityCalendar} from '../src/city-calendar.js';
import {createDecorations, decorationGeometry, standsOn} from '../src/decorations.js';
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
