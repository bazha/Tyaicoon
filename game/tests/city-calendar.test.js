import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {createCityCalendar, lightPower} from '../src/city-calendar.js';
import {startClock} from '../src/city-clock.js';
import {createDecorations} from '../src/decorations.js';
import {civilInstant, civilParts, clockFormatter} from '../src/start-time.js';

const ZONE = 'Europe/Vilnius';   // dusk comes before 17:00 in December, and the clocks change in March and October
const daily = (...intervals) => Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map(day => [day, intervals]));

// A fictional market with a tower beside it.
const market = {
  version: 1,
  rules: {
    winter: {kind: 'stands', from: '2026-12-01', to: '2027-01-06'},
    yearly: {kind: 'stands', from: '12-01', to: '01-06'},
    evening: {kind: 'lit', follows: 'lamps', until: '23:00', level: 0.5},
    trading: {kind: 'open', hours: {weekly: daily(['10:00', '21:00']), dates: {'2026-12-24': [['10:00', '17:00']], '2026-12-25': []}}},
    midnight: {kind: 'performs', shows: [{id: 'new-year', start: '2026-12-31T22:00', end: '2027-01-01T01:00'}]},
  },
  entries: [
    {id: 'stall', site: 'square', decoration: 'stall', stands: 'winter', lit: 'evening', open: 'trading'},
    {id: 'control', decoration: 'control', stands: 'yearly'},
    {id: 'tower', site: 'square', performs: 'midnight'},
  ],
};
const groups = [
  {id: 'stall', from: '2026-12-01', to: '2027-01-06', file: 'stall.json'},
  {id: 'control', from: '12-01', to: '01-06', file: 'control.json'},
  {id: 'wreath', from: '12-01', to: '01-06', file: 'wreath.json'},   // no entry: as before the calendar
];
const content = {version: 1, models: {star: {tubes: [{color: '#ffffff', radius: 0.1, glow: 2, path: [0, 0, 1, 0, 0, 2]}],
  bulbs: [{color: '#ff0000', size: 0.2, at: [1, 0, 3]}], pools: [{color: '#ffffff', radius: 2, strength: 0.5, at: [0, 0, 0]}]}},
sites: [['star', 0, 0, 0, 0]]};

const instantIn = zone => wall => civilInstant(wall.slice(0, 10), wall.slice(11, 16), clockFormatter(zone)) + Number(wall.slice(17) || 0) * 1000;
const at = instantIn(ZONE);
const calendarOf = (calendar, zone = ZONE, decorations = []) => createCityCalendar({calendar, decorations, formatter: clockFormatter(zone)});
const one = (rules, entry = {}, zone = ZONE) => calendarOf({version: 1, rules,
  entries: [{id: 'it', ...Object.fromEntries(Object.entries(rules).map(([id, {kind}]) => [kind, id])), ...entry}]}, zone);
const tasks = () => new Promise(resolve => setImmediate(resolve));

// The whole chain without a page: the city clock drives the calendar and the decorations.
function city(wall, {speed = 0, load, search = ''} = {}) {
  const elements = new Map(), asked = [], parent = new THREE.Group(), seen = {paints: 0, streetLamps: null};
  const element = id => {
    if (!elements.has(id)) elements.set(id, {checked: true});
    return elements.get(id);
  };
  globalThis.document = Object.assign(new EventTarget(), {getElementById: element});
  globalThis.window = new EventTarget();
  globalThis.location = {search: `?date=${wall.slice(0, 10)}&time=${wall.slice(11)}&speed=${speed}${search}`, href: 'https://example.org/'};
  const calendar = calendarOf(market, ZONE, groups);
  const decorations = createDecorations({groups, baseUrl: 'https://example.org/town/', parent, project: ([x, y]) => [x, -y], calendar,
    load: async url => {
      asked.push(url.pathname.split('/').pop());
      return load ? load(url) : {ok: true, json: async () => content};
    }});
  const scene = new THREE.Scene();
  scene.background = new THREE.Color();
  const clock = startClock({bbox: [25.2, 54.6, 25.3, 54.7], clock: {date: '2026-07-01', timeZone: ZONE}}, scene, {},
    {setLight() {}, setSun() {}}, new THREE.HemisphereLight(), {setIntensity: power => { seen.streetLamps = power; }},
    {streetSpace: {userData: {setNight() {}}}}, () => { seen.paints++; }, null, null, null, decorations, calendar);
  let now = 0;
  clock.tick(now);
  return {clock, calendar, decorations, asked, seen, parent, element,
    tick: ms => clock.tick(now += ms),
    async go(wall) {
      const [h, m, s = 0] = wall.slice(11).split(':').map(Number);
      clock.playAt(wall.slice(0, 10), h * 3600 + m * 60 + s, 0);
      await tasks();
    },
    entry: id => calendar.snapshot(clock.instant, clock.lamps).find(row => row.id === id),
    group: id => decorations.stats().find(row => row.id === id),
    state: () => ({entries: calendar.snapshot(clock.instant, clock.lamps), groups: decorations.stats(), lamps: seen.streetLamps})};
}
test.afterEach(() => {
  for (const name of ['document', 'window', 'location']) delete globalThis[name];
});

// The acceptance table of the issue, whatever the time zone of the browser.
for (const viewer of ['Pacific/Auckland', 'America/Los_Angeles', 'UTC']) {
  test(`the market and the projection keep the city's time for a viewer in ${viewer}`, async t => {
    const before = process.env.TZ;
    process.env.TZ = viewer;
    t.after(() => { if (before === undefined) delete process.env.TZ; else process.env.TZ = before; });
    assert.equal(new Intl.DateTimeFormat().resolvedOptions().timeZone, viewer);

    const {go, entry, group, asked, seen} = city('2026-11-30T20:00');
    await tasks();
    assert.equal(entry('stall').present, false);
    assert.deepEqual(asked, [], 'nothing is fetched to find out that nothing stands');

    await go('2026-12-24T16:59');
    assert.deepEqual([entry('stall').present, entry('stall').opening, group('stall').lit], [true, 'open', true]);
    await go('2026-12-24T17:00');
    assert.deepEqual([entry('stall').present, entry('stall').opening, group('stall').lit], [true, 'closed', true]);
    assert.ok(seen.streetLamps > 0);

    await go('2026-12-24T22:59');
    assert.equal(group('stall').light, seen.streetLamps / 2);
    await go('2026-12-24T23:00');
    assert.ok(seen.streetLamps > 0);
    assert.deepEqual([group('stall').visible, group('stall').lit, group('stall').light, group('stall').drawCalls], [true, false, 0, 1]);
    for (const other of ['control', 'wreath']) assert.deepEqual([group(other).light, group(other).drawCalls], [seen.streetLamps, 3]);

    await go('2026-12-25T12:00');
    assert.deepEqual([entry('stall').present, entry('stall').opening], [true, 'closed']);

    await go('2026-12-31T21:59');
    assert.deepEqual(entry('tower').performances, []);
    await go('2026-12-31T22:00');
    assert.deepEqual(entry('tower').performances, [{id: 'new-year', elapsed: 0}]);
    await go('2027-01-01T00:15');
    assert.deepEqual(entry('tower').performances, [{id: 'new-year', elapsed: 8100}]);
    await go('2027-01-01T01:00');
    assert.deepEqual([entry('tower').present, entry('tower').performances], [true, []]);

    await go('2027-01-06T23:59:59');
    assert.deepEqual([entry('stall').present, group('stall').visible], [true, true]);
    await go('2027-01-07T00:00');
    assert.deepEqual([entry('stall').present, group('stall').visible], [false, false]);

    await go('2027-12-24T12:00');
    assert.deepEqual(['stall', 'control', 'wreath'].map(id => [entry(id).present, group(id).visible]), [[false, false], [true, true], [true, true]]);
    assert.deepEqual(asked.sort(), ['control.json', 'stall.json', 'wreath.json']);
  });
}

test('playing, opening and rewinding to an instant give the same state', async () => {
  for (const [from, wall] of [['2026-12-31T23:59:50', '2027-01-01T00:15'], ['2026-12-24T22:59:50', '2026-12-24T23:00'], ['2026-12-24T16:00', '2026-12-24T17:00']]) {
    const direct = city(wall);
    await tasks();
    const rewound = city('2027-01-03T12:00');
    await tasks();
    await rewound.go(wall);
    const played = city(from, {speed: 20});
    await tasks();
    while (played.clock.instant < at(wall)) played.tick(Math.min(500, (at(wall) - played.clock.instant) / 20));
    await tasks();
    assert.equal(played.clock.instant, at(wall));
    // The lamps follow the last paint, at most five seconds of the clock behind; a paint at the instant itself levels that.
    played.element('street-lights-on').onchange();
    assert.deepEqual(rewound.state(), direct.state(), wall);
    assert.deepEqual(played.state(), direct.state(), wall);
  }
});

test('the clock paints a boundary in the tick that reaches it, though neither the date nor the lamps changed', async () => {
  const {tick, group, seen} = city('2026-12-24T22:59:58', {speed: 1});
  await tasks();
  const paints = seen.paints;
  tick(1000);
  assert.equal(seen.paints, paints);
  assert.ok(group('stall').lit);
  tick(1000);
  assert.equal(seen.paints, paints + 1);
  assert.ok(!group('stall').lit && seen.streetLamps > 0);
  tick(1000);
  assert.equal(seen.paints, paints + 1, 'nothing is painted again after the boundary');
});

test('a paused clock stays idle and a seek backward or forward shows the state of its instant', async () => {
  const {clock, tick, group, entry, seen} = city('2026-12-24T22:59:59');
  await tasks();
  const paints = seen.paints;
  tick(3600000);
  assert.equal(seen.paints, paints);
  assert.ok(group('stall').lit);
  clock.seek('23:30');
  assert.ok(!group('stall').lit);
  clock.seek('16:30');
  assert.ok(group('stall').lit);
  assert.equal(entry('stall').opening, 'open');
});

test('a fast clock may pass many boundaries in one tick', async () => {
  const {clock, tick, group, entry, asked} = city('2026-11-30T12:00', {speed: 600});
  await tasks();
  tick((at('2026-12-25T18:00') - clock.instant) / 600);
  await tasks();
  assert.deepEqual([entry('stall').opening, group('stall').lit], ['closed', true]);
  tick((at('2027-01-01T00:30') - clock.instant) / 600);
  assert.deepEqual(entry('tower').performances, [{id: 'new-year', elapsed: 9000}]);
  assert.equal(group('stall').lit, false);
  tick((at('2027-02-01T12:00') - clock.instant) / 600);
  assert.equal(group('stall').visible, false);
  assert.equal(asked.length, 3);
});

test('a file that comes late meets the instant shown then', async () => {
  for (const [wall, expected] of [['2026-12-24T23:10', [true, false]], ['2027-01-07T18:00', [false, false]], ['2026-12-25T18:00', [true, true]]]) {
    const waiting = [];
    const late = city('2026-12-24T20:00', {load: () => new Promise(resolve => { waiting.push(() => resolve({ok: true, json: async () => content})); })});
    await tasks();
    await late.go(wall);
    for (const arrive of waiting) arrive();
    await tasks();
    assert.deepEqual([late.group('stall').visible, late.group('stall').lit], expected, wall);
    assert.equal(late.asked.length, 3);
  }
});

test('the season in the address leaves the calendar alone', async () => {
  const plain = city('2026-12-24T18:00'), summer = city('2026-12-24T18:00', {search: '&season=summer'});
  await tasks();
  assert.deepEqual(summer.state(), plain.state());
});

test('hours nobody knows are not a closure', () => {
  const it = one({hours: {kind: 'open', hours: {weekly: {mon: [['10:00', '12:00'], ['13:00', '18:00']], tue: []}, dates: {'2026-06-10': [['09:00', '10:00']]}}}});
  const opening = wall => it.at('it', at(wall)).opening;
  assert.deepEqual(['2026-06-08T09:59:59', '2026-06-08T10:00', '2026-06-08T11:59:59', '2026-06-08T12:00', '2026-06-08T13:00', '2026-06-08T18:00'].map(opening),
    ['closed', 'open', 'open', 'closed', 'open', 'closed']);
  assert.equal(opening('2026-06-09T12:00'), 'closed');
  assert.equal(opening('2026-06-10T09:30'), 'open');     // a Wednesday known only by its date
  assert.equal(opening('2026-06-10T12:00'), 'closed');
  assert.equal(opening('2026-06-17T09:30'), 'unknown');
  assert.equal(it.at('nobody', at('2026-06-17T09:30')), null);
});

test('what runs past midnight belongs to the day it starts on', () => {
  const night = dates => {
    const it = one({hours: {kind: 'open', hours: {weekly: daily(['20:00', '02:00']), dates}}});
    return wall => it.at('it', at(wall)).opening;
  };
  const usual = night({});
  assert.deepEqual(['2026-06-08T19:59', '2026-06-08T20:00', '2026-06-09T01:59', '2026-06-09T02:00'].map(usual), ['closed', 'open', 'open', 'closed']);
  const dayOff = night({'2026-06-09': []});
  assert.deepEqual(['2026-06-09T01:00', '2026-06-09T21:00', '2026-06-10T01:00', '2026-06-10T21:00'].map(dayOff), ['open', 'closed', 'closed', 'open']);
  const long = night({'2026-06-09': [['22:00', '04:00']]});
  assert.deepEqual(['2026-06-09T01:00', '2026-06-09T21:00', '2026-06-10T03:00', '2026-06-10T04:00'].map(long), ['open', 'closed', 'open', 'closed']);
  const early = night({'2026-06-09': [['18:00', '24:00']]});
  assert.deepEqual(['2026-06-09T23:59', '2026-06-10T00:00'].map(early), ['open', 'closed']);
});

test('a light follows the lamps up to its cutoff, or keeps hours of its own', () => {
  const light = (rule, wall, lamps) => lightPower(one({glow: {kind: 'lit', ...rule}}).at('it', at(wall)).lighting, lamps);
  assert.equal(light({follows: 'lamps'}, '2026-12-10T03:00', 0.8), 0.8);
  assert.equal(light({follows: 'lamps', level: 0.5}, '2026-12-10T03:00', 0.8), 0.4);
  const late = {follows: 'lamps', until: '01:30'};
  assert.deepEqual(['2026-12-10T17:00', '2026-12-11T01:29', '2026-12-11T01:30', '2026-12-11T07:00', '2026-12-11T12:00'].map(wall => light(late, wall, 1)), [1, 1, 0, 0, 1]);
  assert.equal(light({follows: 'lamps', until: '23:00'}, '2026-12-11T07:00', 1), 0);
  const hours = {hours: {weekly: {thu: [['06:00', '08:00']]}}, level: 0.7};
  assert.deepEqual(['2026-12-10T06:00', '2026-12-10T08:00', '2026-12-11T07:00'].map(wall => light(hours, wall, 0)), [0.7, 0, 0]);
  assert.equal(one({show: {kind: 'performs', shows: []}}).at('it', at('2026-12-10T06:00')).lighting, null);
});

test('shows overlap, and an entry that is away is dark, closed and silent', () => {
  const shows = [{id: 'first', start: '2026-06-08T20:00', end: '2026-06-08T21:00'}, {id: 'second', start: '2026-06-08T20:30', end: '2026-06-08T22:00'}];
  const rules = {show: {kind: 'performs', shows}, glow: {kind: 'lit', hours: {weekly: daily(['00:00', '24:00'])}}, hours: {kind: 'open', hours: {weekly: {}}}};
  const it = one(rules);
  assert.deepEqual(it.at('it', at('2026-06-08T20:45')).performances, [{id: 'first', elapsed: 2700}, {id: 'second', elapsed: 900}]);
  assert.deepEqual(it.at('it', at('2026-06-08T21:00')).performances, [{id: 'second', elapsed: 1800}]);
  const away = one({...rules, days: {kind: 'stands', from: '12-01', to: '12-31'}});
  assert.deepEqual(away.at('it', at('2026-06-08T20:45')),
    {id: 'it', present: false, lighting: {level: 0, followsLamps: false}, opening: 'closed', performances: []});
});

test('the next change is the nearest edge, and a shared rule is worked out once until then', () => {
  let read = 0;
  const hours = {weekly: daily(['10:00', '21:00'])};
  const shared = {kind: 'open', get hours() { read++; return hours; }};
  const calendar = calendarOf({version: 1, rules: {shared, ...market.rules}, entries: [...market.entries,
    ...Array.from({length: 50}, (_, i) => ({id: 'shop-' + i, open: 'shared'}))]}, ZONE, groups);
  const walk = [];
  for (let t = at('2026-12-31T09:00'); walk.length < 7;) walk.push(Object.values(civilParts(t = calendar.nextChange(t), clockFormatter(ZONE))).join(' '));
  assert.deepEqual(walk, ['2026-12-31 10:00', '2026-12-31 12:00', '2026-12-31 21:00', '2026-12-31 22:00', '2026-12-31 23:00', '2027-01-01 00:00', '2027-01-01 01:00']);
  calendar.snapshot(at('2026-12-31T13:00'));
  const once = read;
  calendar.snapshot(at('2026-12-31T14:00'));
  calendar.snapshot(at('2026-12-31T20:59:59'));
  assert.equal(read, once);
  calendar.snapshot(at('2026-12-31T21:00'));
  assert.ok(read > once && read - once < 10, String(read - once));
});

test('between two changes the state stays as it is, through both changes of the clocks', () => {
  const zones = {'Europe/Vilnius': ['2026-03-28', '2026-10-24'], 'America/New_York': ['2026-03-07', '2026-10-31'], 'Africa/Cairo': ['2026-04-23', '2026-10-29'], 'America/Santiago': ['2026-04-04', '2026-09-05']};
  for (const [zone, days] of Object.entries(zones)) for (const day of days) {
    const rules = {days: {kind: 'stands', from: '01-01', to: civilParts(instantIn(zone)(day + 'T12:00') + 86400000, clockFormatter(zone)).date.slice(5)},
      hours: {kind: 'open', hours: {weekly: daily(['00:30', '01:30'], ['02:30', '03:30'], ['22:00', '00:15'])}}, glow: {kind: 'lit', follows: 'lamps', until: '02:30'}};
    const jumping = one(rules, {}, zone), start = instantIn(zone)(day + 'T12:00'), walking = one(rules, {}, zone);
    let state, until = -Infinity;
    for (let t = start; t < start + 3 * 86400000; t += 300000) {
      const fresh = one(rules, {}, zone).at('it', t);
      if (t >= until) { state = fresh; until = jumping.nextChange(t); assert.ok(until > t); }
      assert.deepEqual(fresh, state, zone + ' ' + new Date(t).toISOString());
      assert.deepEqual(walking.at('it', t), fresh);
    }
  }
});

test('hours and shows across a change of the clocks follow the instants of the city clock', () => {
  const it = one({hours: {kind: 'open', hours: {weekly: daily(['03:30', '05:00'])}},
    show: {kind: 'performs', shows: [{id: 'spring', start: '2026-03-29T01:00', end: '2026-03-29T06:00'}, {id: 'autumn', start: '2026-10-25T01:00', end: '2026-10-25T06:00'}]}});
  const utc = text => it.at('it', Date.parse(text));
  assert.equal(utc('2026-03-29T03:00:00Z').performances.length, 0);               // 06:00, summer time
  assert.equal(utc('2026-03-29T02:00:00Z').performances[0].elapsed, 3 * 3600);   // 05:00, an hour was skipped
  assert.equal(utc('2026-10-25T03:00:00Z').performances[0].elapsed, 5 * 3600);   // 05:00, an hour came twice
  // 03:30 does not exist in March: it is the instant at which the clock shows 02:30.
  assert.deepEqual(['2026-03-29T00:29:59Z', '2026-03-29T00:30:00Z', '2026-03-29T02:00:00Z'].map(text => utc(text).opening), ['closed', 'open', 'closed']);
  // 03:30 comes twice in October: the later one counts, once.
  assert.deepEqual(['2026-10-25T00:30:00Z', '2026-10-25T01:29:59Z', '2026-10-25T01:30:00Z', '2026-10-25T03:00:00Z'].map(text => utc(text).opening), ['closed', 'closed', 'open', 'closed']);
  // West of Greenwich the clock takes the other hour.
  const west = one({hours: {kind: 'open', hours: {weekly: daily(['01:30', '03:00'])}}}, {}, 'America/New_York');
  assert.deepEqual(['2026-11-01T05:29:59Z', '2026-11-01T05:30:00Z', '2026-11-01T07:59:59Z', '2026-11-01T08:00:00Z'].map(text => west.at('it', Date.parse(text)).opening), ['closed', 'open', 'open', 'closed']);
});

test('a scene without a calendar keeps its groups, and a broken calendar names the entry', () => {
  const calendar = calendarOf(undefined, ZONE, groups);
  assert.deepEqual(calendar.at('stall', at('2026-12-24T23:30')), {id: 'stall', present: true, lighting: {level: 1, followsLamps: true}, opening: null, performances: []});
  assert.equal(calendar.ofDecoration('stall', at('2027-12-24T12:00')).present, false);
  assert.deepEqual(groups.map(({id}) => calendar.ownLight(id)), [false, false, false]);
  assert.throws(() => calendarOf({version: 2}), /version/);
  assert.throws(() => calendarOf({version: 1, rules: {}, entries: [{id: 'stall', open: 'gone'}]}), /stall\.open.*gone/);
});
