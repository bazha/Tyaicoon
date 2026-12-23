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

test('shows overlap, and an entry that is away is dark and silent', () => {
  const shows = [{id: 'first', start: '2026-06-08T20:00', end: '2026-06-08T21:00'}, {id: 'second', start: '2026-06-08T20:30', end: '2026-06-08T22:00'}];
  const rules = {show: {kind: 'performs', shows}, glow: {kind: 'lit', hours: {weekly: daily(['00:00', '24:00'])}}, hours: {kind: 'open', hours: {weekly: {}}}};
  const it = one(rules);
  assert.deepEqual(it.at('it', at('2026-06-08T20:45')).performances, [{id: 'first', elapsed: 2700}, {id: 'second', elapsed: 900}]);
  assert.deepEqual(it.at('it', at('2026-06-08T21:00')).performances, [{id: 'second', elapsed: 1800}]);
  const away = one({...rules, days: {kind: 'stands', from: '12-01', to: '12-31'}});
  assert.deepEqual(away.at('it', at('2026-06-08T20:45')),
    {id: 'it', present: false, lighting: {level: 0, followsLamps: false}, opening: null, performances: []});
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

// The instants below are absolute: comparing the calendar with itself would not notice a shared mistake.
const HOUR = 3600000;
// The spans of [first, last) in which `on` holds, to the minute.
function spans(first, last, on) {
  const found = [];
  for (let t = Date.parse(first), was = false; t <= Date.parse(last); t += 60000) {
    const is = on(t);
    if (is && !was) found.push([new Date(t).toISOString().slice(0, 16)]);
    if (was && !is) found.at(-1).push(new Date(t).toISOString().slice(0, 16));
    was = is;
  }
  return found;
}
const openSpans = (zone, first, last, ...intervals) => {
  const it = one({hours: {kind: 'open', hours: {weekly: daily(...intervals)}}}, {}, zone);
  return spans(first, last, t => it.at('it', t).opening === 'open');
};

test('hours that end or start in the hour skipped in spring do so at the change itself', () => {
  const stockholm = (...interval) => openSpans('Europe/Stockholm', '2026-03-28T12:00Z', '2026-03-29T12:00Z', interval);
  assert.deepEqual(stockholm('22:00', '02:00'), [['2026-03-28T21:00', '2026-03-29T01:00']]);
  assert.deepEqual(stockholm('22:00', '02:30'), [['2026-03-28T21:00', '2026-03-29T01:00']]);
  assert.deepEqual(stockholm('22:00', '03:00'), [['2026-03-28T21:00', '2026-03-29T01:00']]);
  assert.deepEqual(stockholm('02:30', '05:00'), [['2026-03-29T01:00', '2026-03-29T03:00']]);
  assert.deepEqual(stockholm('02:15', '02:45'), []);
  assert.deepEqual(openSpans('Europe/London', '2026-03-28T12:00Z', '2026-03-29T12:00Z', ['22:00', '01:30']), [['2026-03-28T22:00', '2026-03-29T01:00']]);
  const newYork = (...interval) => openSpans('America/New_York', '2026-03-07T17:00Z', '2026-03-08T16:00Z', interval);
  assert.deepEqual(newYork('22:00', '02:00'), [['2026-03-08T03:00', '2026-03-08T07:00']]);
  assert.deepEqual(newYork('22:00', '02:30'), [['2026-03-08T03:00', '2026-03-08T07:00']]);
  assert.deepEqual(newYork('02:30', '05:00'), [['2026-03-08T07:00', '2026-03-08T09:00']]);
  // Half an hour is skipped on Lord Howe Island, at 02:00.
  assert.deepEqual(openSpans('Australia/Lord_Howe', '2026-10-03T02:00Z', '2026-10-04T02:00Z', ['22:00', '02:15']), [['2026-10-03T11:30', '2026-10-03T15:30']]);
});

test('a time repeated in autumn is its first occurrence in every zone', () => {
  const stockholm = (...interval) => openSpans('Europe/Stockholm', '2026-10-24T12:00Z', '2026-10-25T12:00Z', interval);
  assert.deepEqual(stockholm('22:00', '02:30'), [['2026-10-24T20:00', '2026-10-25T00:30']]);
  assert.deepEqual(stockholm('02:30', '05:00'), [['2026-10-25T00:30', '2026-10-25T04:00']]);
  assert.deepEqual(stockholm('02:15', '02:45'), [['2026-10-25T00:15', '2026-10-25T00:45']]);
  assert.deepEqual(stockholm('22:00', '03:00'), [['2026-10-24T20:00', '2026-10-25T02:00']]);
  assert.deepEqual(openSpans('America/New_York', '2026-10-31T16:00Z', '2026-11-01T17:00Z', ['01:30', '03:00']), [['2026-11-01T05:30', '2026-11-01T08:00']]);
});

test('shows across a change of the clocks count real seconds', () => {
  const shows = [['gap-end', '2026-03-29T01:30', '2026-03-29T02:00'], ['gap-start', '2026-03-29T02:20', '2026-03-29T04:00'],
    ['spring', '2026-03-29T01:00', '2026-03-29T06:00'], ['autumn', '2026-10-25T01:00', '2026-10-25T06:00']].map(([id, start, end]) => ({id, start, end}));
  const it = one({show: {kind: 'performs', shows}}, {}, 'Europe/Stockholm');
  const running = (id, t) => it.at('it', t).performances.find(show => show.id === id);
  const played = (id, day) => spans(day + 'T00:00Z', day + 'T12:00Z', t => Boolean(running(id, t)));
  assert.deepEqual(played('gap-end', '2026-03-29'), [['2026-03-29T00:30', '2026-03-29T01:00']]);
  assert.deepEqual(played('gap-start', '2026-03-29'), [['2026-03-29T01:00', '2026-03-29T02:00']]);
  assert.equal(running('gap-start', Date.UTC(2026, 2, 29, 1)).elapsed, 0);
  assert.equal(running('spring', Date.UTC(2026, 2, 29, 3)).elapsed, 3 * 3600);    // 05:00, an hour was skipped
  assert.equal(running('spring', Date.UTC(2026, 2, 29, 4)), undefined);
  assert.equal(running('autumn', Date.UTC(2026, 9, 25, 4)).elapsed, 5 * 3600);    // 05:00, an hour came twice
});

test('a day whose midnight is skipped begins at its first instant, for days, hours and the next change', () => {
  // In Cairo 23 April 2026 ends at 22:00 UTC, when the clock jumps from 24:00 to 01:00.
  const change = Date.UTC(2026, 3, 23, 22), first = '2026-04-23T12:00Z', last = '2026-04-24T12:00Z';
  for (const end of ['24:00', '00:00', '00:30']) assert.deepEqual(openSpans('Africa/Cairo', first, last, ['18:00', end]), [['2026-04-23T16:00', '2026-04-23T22:00']], end);
  assert.deepEqual(openSpans('Africa/Cairo', first, last, ['00:00', '02:00']), [['2026-04-23T22:00', '2026-04-23T23:00']]);
  const days = {days: {kind: 'stands', from: '04-24', to: '04-24'}};
  const it = one(days, {}, 'Africa/Cairo');
  assert.deepEqual(spans(first, '2026-04-25T12:00Z', t => it.at('it', t).present), [['2026-04-23T22:00', '2026-04-24T21:00']]);
  assert.equal(it.nextChange(change - HOUR), change);
  assert.equal(it.nextChange(change), Date.UTC(2026, 3, 24, 21));
  const hours = one({hours: {kind: 'open', hours: {weekly: daily(['18:00', '24:00'], ['00:30', '02:00'])}}}, {}, 'Africa/Cairo');
  assert.equal(hours.nextChange(change - HOUR), change);
  assert.equal(hours.nextChange(change), change + HOUR);
  assert.equal(hours.at('it', change - 1).opening, 'open');
  assert.equal(hours.at('it', change).opening, 'open');       // the hours from 00:30 begin at the change
});

test('a clock that goes back over midnight does not stall the calendar', () => {
  // St. John's went from 00:01 back to 23:01 until 2011: 7 November 2010 begins at 02:30 UTC, and once only.
  const it = one({days: {kind: 'stands', from: '11-07', to: '11-07'}}, {}, 'America/St_Johns'), start = Date.UTC(2010, 10, 7, 2, 30);
  assert.equal(it.nextChange(start - HOUR), start);
  for (const minutes of [0, 1, 30, 61]) {
    const fresh = one({days: {kind: 'stands', from: '11-07', to: '11-07'}}, {}, 'America/St_Johns'), t = start + minutes * 60000;
    assert.equal(fresh.at('it', t).present, true);
    assert.equal(fresh.nextChange(t), Date.UTC(2010, 10, 8, 3, 30));
  }
});

test('an absent entry has no opening state, and one that shares its rule keeps its own', () => {
  const calendar = calendarOf({version: 1, rules: {trading: market.rules.trading, winter: market.rules.winter},
    entries: [{id: 'away', stands: 'winter', open: 'trading'}, {id: 'here', open: 'trading'}]});
  for (const [wall, away, here] of [['2026-07-01T12:00', null, 'open'], ['2026-07-01T22:00', null, 'closed'], ['2026-12-10T12:00', 'open', 'open']]) {
    assert.deepEqual([calendar.at('away', at(wall)).opening, calendar.at('here', at(wall)).opening], [away, here], wall);
  }
});

test('a light with hours is dark on a weekday it does not list', () => {
  const it = one({glow: {kind: 'lit', hours: {weekly: {thu: [['18:00', '22:00']]}}}});
  assert.deepEqual(['2026-12-10T20:00', '2026-12-11T20:00'].map(wall => it.at('it', at(wall)).lighting), [{level: 1, followsLamps: false}, {level: 0, followsLamps: false}]);
});

test('an entry with a decoration and no days of its own stands in the days of the group', () => {
  const calendar = calendarOf({version: 1, rules: {}, entries: [{id: 'fair', decoration: 'booths'}]}, ZONE,
    [{id: 'booths', from: '2026-12-01', to: '2026-12-02'}]);
  assert.deepEqual(['2026-07-01T12:00', '2026-11-30T23:59', '2026-12-01T00:00', '2026-12-02T23:59', '2026-12-03T00:00'].map(wall => calendar.at('fair', at(wall)).present),
    [false, false, true, true, false]);
  assert.equal(calendar.ofDecoration('booths', at('2026-07-01T12:00')).present, false);
});

test('a rule that cannot be evaluated is refused at creation, by its entry and field', () => {
  const hours = weekly => ({kind: 'open', hours: {weekly}}), show = {id: 'a', start: '2026-06-08T20:00', end: '2026-06-08T21:00'};
  for (const [rule, field] of [
    [{kind: 'open'}, 'hours'], [{kind: 'open', hours: []}, 'hours'], [hours({wed: 'all day'}), 'hours.weekly.wed'], [hours({wed: [['10:00']]}), 'hours.weekly.wed'],
    [hours({wed: [['10:00', '25:00']]}), 'hours.weekly.wed'], [hours({wed: [['24:00', '01:00']]}), 'hours.weekly.wed'],
    [{kind: 'open', hours: {dates: {'2026-12-24': null}}}, 'hours.dates.2026-12-24'],
    [{kind: 'lit', follows: 'lamps', until: '25:00'}, 'until'], [{kind: 'lit'}, 'follows or hours'], [{kind: 'lit', follows: 'lamps', level: '1'}, 'level'],
    [{kind: 'stands', to: '01-06'}, 'from'], [{kind: 'stands', from: '12-01', to: '13-01'}, 'to'], [{kind: 'stands', from: '12-01', to: '2027-01-06'}, 'to'],
    [{kind: 'performs'}, 'shows'], [{kind: 'performs', shows: [{...show, end: '2026-06-08T25:00'}]}, 'end of show a'], [{kind: 'performs', shows: [{...show, start: undefined}]}, 'start of show a'],
  ]) assert.throws(() => one({broken: rule}), error => error.message === `City calendar: it.${rule.kind} (rule broken) has no valid ${field}`, JSON.stringify(rule));
  one({days: {kind: 'stands', from: '02-29', to: '02-29'}, hours: hours({wed: [], thu: [['10:00', '24:00']]})});
});

test('a scene without a calendar keeps its groups, and a broken calendar names the entry', () => {
  const calendar = calendarOf(undefined, ZONE, groups);
  assert.deepEqual(calendar.at('stall', at('2026-12-24T23:30')), {id: 'stall', present: true, lighting: {level: 1, followsLamps: true}, opening: null, performances: []});
  assert.equal(calendar.ofDecoration('stall', at('2027-12-24T12:00')).present, false);
  assert.deepEqual(groups.map(({id}) => calendar.ownLight(id)), [null, null, null]);
  assert.throws(() => calendarOf({version: 2}), /version/);
  assert.throws(() => calendarOf({version: 1, rules: {}, entries: [{id: 'stall', open: 'gone'}]}), /stall\.open.*gone/);
});

const openingOf = (hours, zone) => {
  const it = one({hours: {kind: 'open', hours}}, {}, zone);
  return wall => it.at('it', instantIn(zone ?? ZONE)(wall)).opening;
};

test('a full date wins over a yearly one, and a yearly one over the week', () => {
  const opening = openingOf({weekly: daily(['10:00', '18:00']), dates: {'12-25': [], '2026-12-25': [['12:00', '14:00']], '12-24': [['10:00', '13:00']]}});
  assert.deepEqual(['2026-12-23T15:00', '2026-12-24T12:59', '2026-12-24T15:00', '2026-12-25T11:00', '2026-12-25T13:00', '2026-12-26T15:00'].map(opening),
    ['open', 'open', 'closed', 'closed', 'open', 'open']);
  assert.deepEqual(['2025-12-25T13:00', '2027-12-25T13:00', '2028-12-25T13:00', '2027-12-24T15:00'].map(opening), ['closed', 'closed', 'closed', 'closed']);
});

test('a yearly 29 February is there in leap years only', () => {
  const opening = openingOf({weekly: daily(['10:00', '18:00']), dates: {'02-29': []}});
  assert.deepEqual(['2028-02-28', '2028-02-29', '2028-03-01', '2027-02-28', '2027-03-01'].map(day => opening(day + 'T12:00')),
    ['open', 'closed', 'open', 'open', 'open']);
});

test('the first period that contains the day replaces the whole week', () => {
  const {sun: _, ...sixDays} = daily(['12:00', '16:00']);
  const opening = openingOf({weekly: daily(['10:00', '18:00']), dates: {'01-01': [], '2026-12-06': [['09:00', '10:00']]}, periods: [
    {from: '2026-07-06', to: '2026-07-12', weekly: daily()},
    {from: '06-01', to: '08-31', weekly: daily(['08:00', '22:00'])},
    {from: '11-15', to: '02-15', weekly: sixDays},
    {from: '08-31', to: '09-01', weekly: daily(['20:00', '21:00'])},
  ]});
  for (const [wall, expected] of [
    ['2026-05-31T09:00', 'closed'], ['2026-06-01T09:00', 'open'], ['2026-08-31T09:00', 'open'], ['2026-08-31T20:30', 'open'], ['2026-09-01T09:00', 'closed'],
    ['2026-09-01T20:30', 'open'], ['2026-09-02T09:00', 'closed'], ['2026-09-02T10:00', 'open'],
    ['2026-07-05T09:00', 'open'], ['2026-07-06T09:00', 'closed'], ['2026-07-12T09:00', 'closed'], ['2026-07-13T09:00', 'open'], ['2027-07-06T09:00', 'open'],
    ['2026-11-14T11:00', 'open'], ['2026-11-16T11:00', 'closed'], ['2026-12-31T13:00', 'open'], ['2027-02-15T11:00', 'closed'], ['2027-02-16T11:00', 'open'],
    ['2026-11-15T13:00', 'unknown'], ['2027-01-03T13:00', 'unknown'],      // Sundays, which this period leaves out
    ['2026-12-06T09:30', 'open'], ['2026-12-06T13:00', 'closed'], ['2027-01-01T13:00', 'closed'],
  ]) assert.equal(opening(wall), expected, wall);
  // Hours may be known in a period only, and a light is dark where they are not.
  const glow = one({glow: {kind: 'lit', hours: {periods: [{from: '12-01', to: '12-31', weekly: {thu: [['18:00', '22:00']]}}]}}});
  assert.deepEqual(['2026-12-10T20:00', '2026-12-11T20:00', '2026-11-26T20:00'].map(wall => glow.at('it', at(wall)).lighting.level), [1, 0, 0]);
});

test('the last night of a period ends by its own hours', () => {
  const opening = openingOf({weekly: daily(['10:00', '18:00']), periods: [{from: '06-01', to: '06-10', weekly: daily(['20:00', '03:00'])}]});
  assert.deepEqual(['2026-06-01T02:00', '2026-06-01T20:00', '2026-06-10T21:00', '2026-06-11T02:59', '2026-06-11T03:00', '2026-06-11T10:00', '2026-06-11T21:00', '2026-06-12T02:00'].map(opening),
    ['closed', 'open', 'open', 'open', 'closed', 'open', 'closed', 'closed']);
});

test('a recurring show runs in each interval of its hours and counts from the start of that one', () => {
  const it = one({show: {kind: 'performs', shows: [
    {id: 'fountain', hours: {weekly: {mon: [['20:00', '20:30'], ['23:30', '00:30']], wed: [['20:00', '20:30']]}, dates: {'06-10': []}}},
    {id: 'gala', start: '2026-06-08T20:15', end: '2026-06-08T21:00'}]}});
  const running = wall => it.at('it', at(wall)).performances;
  assert.deepEqual(running('2026-06-08T19:59:59'), []);
  assert.deepEqual(running('2026-06-08T20:00'), [{id: 'fountain', elapsed: 0}]);
  assert.deepEqual(running('2026-06-08T20:20'), [{id: 'fountain', elapsed: 1200}, {id: 'gala', elapsed: 300}]);
  assert.deepEqual(running('2026-06-08T20:30'), [{id: 'gala', elapsed: 900}]);
  assert.deepEqual(running('2026-06-08T23:30'), [{id: 'fountain', elapsed: 0}]);
  assert.deepEqual(running('2026-06-09T00:15'), [{id: 'fountain', elapsed: 2700}]);
  assert.deepEqual(running('2026-06-09T00:30'), []);
  assert.deepEqual(running('2026-06-10T20:10'), []);      // a Wednesday off, every year
  assert.deepEqual(running('2026-06-15T20:10'), [{id: 'fountain', elapsed: 600}]);
  const walk = [];
  for (let t = at('2026-06-08T12:00'); walk.length < 8;) walk.push(Object.values(civilParts(t = it.nextChange(t), clockFormatter(ZONE))).join(' '));
  assert.deepEqual(walk, ['2026-06-08 20:00', '2026-06-08 20:15', '2026-06-08 20:30', '2026-06-08 21:00', '2026-06-08 23:30', '2026-06-09 00:00', '2026-06-09 00:30', '2026-06-10 00:00']);
});

test('a recurring show of an absent entry does not run, and one is listed once where two of its nights meet', () => {
  const show = {kind: 'performs', shows: [{id: 'loop', hours: {weekly: daily(['20:00', '02:00']), dates: {'2026-06-09': [['01:00', '01:30']]}}}]};
  const away = one({show, days: {kind: 'stands', from: '12-01', to: '12-31'}});
  assert.deepEqual(away.at('it', at('2026-06-08T21:00')).performances, []);
  assert.equal(away.nextChange(at('2026-06-08T12:00')), at('2026-06-09T00:00'));
  assert.deepEqual(away.at('it', at('2026-12-08T21:00')).performances, [{id: 'loop', elapsed: 3600}]);
  const it = one({show});
  assert.deepEqual(['2026-06-09T00:30', '2026-06-09T01:10', '2026-06-09T01:40'].map(wall => it.at('it', at(wall)).performances),
    [[{id: 'loop', elapsed: 16200}], [{id: 'loop', elapsed: 600}], [{id: 'loop', elapsed: 20400}]]);
});

test('a recurring show across a change of the clocks counts real seconds', () => {
  const it = one({show: {kind: 'performs', shows: [{id: 'night', hours: {weekly: {sun: [['01:00', '06:00']]}}}, {id: 'gap', hours: {weekly: {sun: [['02:30', '04:00']]}}}]}}, {}, 'Europe/Stockholm');
  const running = (id, t) => it.at('it', Date.parse(t)).performances.find(show => show.id === id);
  const played = (id, first, last) => spans(first, last, t => it.at('it', t).performances.some(show => show.id === id));
  const spring = ['2026-03-28T12:00Z', '2026-03-29T12:00Z'], autumn = ['2026-10-24T12:00Z', '2026-10-25T12:00Z'];
  assert.deepEqual(played('night', ...spring), [['2026-03-29T00:00', '2026-03-29T04:00']]);
  assert.deepEqual(played('gap', ...spring), [['2026-03-29T01:00', '2026-03-29T02:00']]);
  assert.deepEqual(played('night', ...autumn), [['2026-10-24T23:00', '2026-10-25T05:00']]);
  assert.deepEqual(played('gap', ...autumn), [['2026-10-25T00:30', '2026-10-25T03:00']]);
  assert.equal(running('gap', '2026-03-29T01:00Z').elapsed, 0);
  assert.equal(running('night', '2026-03-29T03:00Z').elapsed, 3 * 3600);
  assert.equal(running('night', '2026-10-25T04:00Z').elapsed, 5 * 3600);
  assert.equal(it.nextChange(Date.parse('2026-03-29T00:00Z')), Date.parse('2026-03-29T01:00Z'));
  assert.equal(it.nextChange(Date.parse('2026-10-25T03:00Z')), Date.parse('2026-10-25T05:00Z'));
});

test('the diagnostics tell how well an entry and its rules are known, and a state does not', () => {
  const calendar = calendarOf({version: 1, rules: {hours: {kind: 'open', status: 'Estimated', hours: {weekly: {}}}, glow: {kind: 'lit', follows: 'lamps'}},
    entries: [{id: 'kiosk', status: 'Observed', open: 'hours', lit: 'glow'}, {id: 'stall', decoration: 'stall', open: 'hours'}, {id: 'lamp', lit: 'glow'}]}, ZONE, groups);
  const t = at('2026-12-10T12:00');
  assert.deepEqual(calendar.snapshot(t).map(({id, status, statuses}) => [id, status, statuses]), [['kiosk', 'Observed', {open: 'Estimated'}],
    ['stall', null, {open: 'Estimated'}], ['lamp', null, {}], ['control', null, {}], ['wreath', null, {}]]);
  assert.deepEqual(calendar.at('kiosk', t), {id: 'kiosk', present: true, lighting: {level: 1, followsLamps: true}, opening: 'unknown', performances: []});
});

test('a site answers with the states of its entries, in the order of the calendar', () => {
  const calendar = calendarOf(market, ZONE, groups), t = at('2026-12-31T22:30');
  assert.deepEqual(calendar.sites(), ['square']);
  assert.deepEqual(calendar.atSite('square', t), [calendar.at('stall', t), calendar.at('tower', t)]);
  assert.deepEqual(calendar.atSite('square', at('2026-07-01T12:00')).map(({id, present}) => [id, present]), [['stall', false], ['tower', true]]);
  for (const unknown of ['harbour', null, undefined]) assert.deepEqual(calendar.atSite(unknown, t), []);
  assert.deepEqual(calendarOf(null).sites(), []);
});

test('periods, yearly dates and recurring shows that cannot be evaluated are refused at creation', () => {
  const period = {from: '06-01', to: '08-31', weekly: {}};
  for (const [hours, field] of [
    [{dates: {'13-01': []}}, 'hours.dates.13-01'], [{dates: {'02-30': []}}, 'hours.dates.02-30'], [{dates: {'2027-02-29': []}}, 'hours.dates.2027-02-29'],
    [{dates: {'12-25': 'closed'}}, 'hours.dates.12-25'], [{periods: {}}, 'hours.periods'], [{periods: [null]}, 'hours.periods.0'],
    [{periods: [period, {...period, from: 'June'}]}, 'hours.periods.1.from'], [{periods: [{...period, to: '2026-08-31'}]}, 'hours.periods.0.to'],
    [{periods: [{...period, from: '2026-08-31', to: '2026-06-01'}]}, 'hours.periods.0.to'], [{periods: [{...period, weekly: undefined}]}, 'hours.periods.0.weekly'],
    [{periods: [{...period, weekly: {wed: [['10:00']]}}]}, 'hours.periods.0.weekly.wed'],
  ]) {
    assert.throws(() => one({broken: {kind: 'open', hours}}), {message: `City calendar: it.open (rule broken) has no valid ${field}`});
    assert.throws(() => one({broken: {kind: 'performs', shows: [{id: 'a', hours}]}}), {message: `City calendar: it.performs (rule broken) has no valid ${field} of show a`});
  }
  for (const [show, field] of [[{hours: null}, 'hours of show a'], [{hours: {}, start: '2026-06-08T20:00'}, 'start and end or hours of show a'], [{}, 'start of show a']]) {
    assert.throws(() => one({broken: {kind: 'performs', shows: [{id: 'a', ...show}]}}), {message: `City calendar: it.performs (rule broken) has no valid ${field}`});
  }
  assert.throws(() => one({broken: {kind: 'open', hours: {}, status: 1}}), {message: 'City calendar: it.open (rule broken) has no valid status'});
  assert.throws(() => one({}, {status: ['Observed']}), {message: 'City calendar: it has no valid status'});
});

test('between two changes the state stays as it is with periods, yearly dates and recurring shows too', () => {
  const zones = {'Europe/Vilnius': ['2026-03-29', '2026-10-25'], 'America/New_York': ['2026-03-08', '2026-11-01'], 'Africa/Cairo': ['2026-04-24', '2026-10-30'],
    'America/Santiago': ['2026-04-05', '2026-09-06'], 'Australia/Lord_Howe': ['2026-04-05', '2026-10-04']};
  // Elapsed time moves on; the start of the show that runs does not.
  const settled = (state, t) => ({...state, performances: state.performances.map(({id, elapsed}) => ({id, start: t - elapsed * 1000}))});
  for (const [zone, days] of Object.entries(zones)) for (const day of days) {
    const next = n => new Date(Date.parse(day) + n * 86400000).toISOString().slice(0, 10);
    const hours = {weekly: daily(['00:30', '01:30'], ['22:00', '00:15']), dates: {[next(1).slice(5)]: [['02:00', '03:00'], ['23:00', '01:00']]},
      periods: [{from: day.slice(5), to: day.slice(5), weekly: daily(['00:00', '00:45'], ['02:15', '03:30'], ['21:00', '02:30'])}]};
    const rules = {hours: {kind: 'open', hours}, glow: {kind: 'lit', hours}, show: {kind: 'performs', shows: [{id: 'loop', hours}, {id: 'once', start: day + 'T00:30', end: day + 'T05:00'}]}};
    const start = instantIn(zone)(next(-1) + 'T12:00'), jumping = one(rules, {}, zone), walking = one(rules, {}, zone);
    let state, until = -Infinity, changes = 0;
    for (let t = start; t < start + 4 * 86400000; t += 300000) {
      const now = one(rules, {}, zone).at('it', t), fresh = settled(now, t);
      if (t >= until) { state = fresh; until = jumping.nextChange(t); changes++; assert.ok(until > t); }
      assert.deepEqual(fresh, state, zone + ' ' + new Date(t).toISOString());
      assert.deepEqual(walking.at('it', t), now);
    }
    assert.ok(changes > 10, zone);
  }
});
