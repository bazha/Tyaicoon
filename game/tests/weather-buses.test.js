// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import test from 'node:test';
import {CLEAR_ROAD, busPace, drivingFactors} from '../src/driving-weather.js';
import {createTransitFollow, liveShiftedIndex} from '../src/transit-follow.js';
import {plannedLeg, serviceIndex, tripState} from '../src/transit-service.js';

const RAIN = drivingFactors({wet: 1, drops: 1}), SNOW = drivingFactors({slush: 1}), FOG = drivingFactors({fog: 1});
const date = '2026-12-04', xy = (x, z) => [x / 111320, -z / 111132], START = 36000;
// A fictional line to the east with stops 600 m apart. The bus drives 600 m in `legs[i]` seconds.
function line(legs, modes = ['bus'], {gap = 300} = {}) {
  const n = legs.length + 1, length = 600 * legs.length, stops = Array.from({length: n}, (_, i) => 's' + i);
  const trips = modes.map((mode, k) => {
    let t = START + k * gap;
    return [mode + k, String(k + 1), mode, 'End', 0, [t, t, ...legs.flatMap(s => [t += s, t])]];
  });
  return {version: 1, date, routes: {}, shapes: {way: [[...xy(0, 0), 0], [...xy(length, 0), length]]},
    stops: Object.fromEntries(stops.map((s, i) => [s, [s, ...xy(600 * i, 0)]])),
    patterns: [{shape: 'way', stops, matches: stops.map((_, i) => [600 * i, 0])}], trips};
}
const indexOf = data => ({...serviceIndex(data, null, []), body: () => ({length: 12, width: 2.55})});
// The metre at which each trip is shown, every second.
function run(data, road, {seconds = 600, from = START, id = data.trips[0][0], index = indexOf(data), change = () => {}, ...options} = {}) {
  const follow = createTransitFollow(index, {catchUpMs: 0, sliceMs: 0, side: 0, road, ...options}), metres = [];
  for (let t = from; t <= from + seconds; t++) {
    change(t - from, follow);
    follow.advance(t);
    metres.push(follow.state(index.byId.get(id), t)?.meter ?? null);
  }
  return metres;
}
const LEGS = [50, 50, 120, 120, 50, 50], END = 440;
const steps = metres => metres.slice(1).map((m, i) => m == null || metres[i] == null ? 0 : m - metres[i]);

test('a bus keeps its timetable on a dry road, whatever the follower is told about the weather', () => {
  const data = line(LEGS), plain = run(data, undefined);
  assert.deepEqual(run(data, {...CLEAR_ROAD}), plain);
  plain.forEach((m, t) => t < END && assert.ok(Math.abs(m - tripState(data, data.trips[0], START + t).meter) < 1e-6));
});

test('a bus drives slower in rain, fog and snow, stops everywhere and makes up time on a slow leg', () => {
  const data = line(LEGS), dry = run(data), top = Math.max(...steps(dry));
  for (const [name, road] of Object.entries({RAIN, FOG, SNOW})) {
    const wet = run(data, road, {seconds: 640}), by = steps(wet), late = wet.map((m, t) => m == null || t > END - 10 ? 0 : t - dry.findIndex(d => d >= m - 1e-6));
    assert.ok(Math.max(...by) < top * (road.speed + .08), `${name}: ${Math.max(...by)} of ${top} m/s`);
    assert.ok(by.every(d => d >= 0), name);
    // It halts at every stop.
    for (let i = 1; i < LEGS.length; i++) assert.ok(wet.filter(m => m != null && Math.abs(m - 600 * i) < .5).length >= 2, `${name}: stop ${i}`);
    assert.ok(Math.max(...late) > 8 && Math.max(...late) <= 46, `${name}: at most ${Math.max(...late)} s late`);
    // The two legs of two minutes are slow enough to catch up.
    const before = wet.findIndex(m => m >= 1200) - 100, after = wet.findIndex(m => m >= 2400) - 340;
    assert.ok(before > 8 && after < before - 8, `${name}: ${before} s late, then ${after} s`);
    assert.ok(wet.findLast(m => m != null) > 3599, `${name}: it gets to its last stop`);
  }
  assert.ok(Math.max(...steps(run(data, SNOW))) < Math.max(...steps(run(data, RAIN))));
});

test('speeding up and slowing down is gentler too', () => {
  const change = metres => { const by = steps(metres.slice(0, 70)); return Math.max(...by.slice(1).map((d, i) => Math.abs(d - by[i]))); };
  const data = line(LEGS);
  assert.ok(change(run(data, SNOW)) < change(run(data)) * .6);
});

test('a jump in time finds the bus where driving there would have brought it', () => {
  const data = line(LEGS), whole = run(data, SNOW, {seconds: 500});
  assert.ok(Math.max(...steps(whole)) > 5);
  for (const t of [30, 52, 100, 170, 290, 400, 430]) {
    const [metre] = run(data, SNOW, {from: START + t, seconds: 0});
    assert.ok(Math.abs(metre - whole[t]) < 1, `${metre} and ${whole[t]} after ${t} s`);
  }
});

test('the weather can change at any time: the bus neither jumps nor brakes hard, and is on time again later', () => {
  const data = line([50, 50, 50, 50, 50, 50, 120, 120, 120]), dry = run(data, undefined, {seconds: 650});
  const shown = run(data, undefined, {seconds: 700, change: (t, follow) => { if (t === 90) follow.options.road = SNOW; if (t === 330) follow.options.road = CLEAR_ROAD; }});
  const by = steps(shown), usual = Math.max(...steps(dry).slice(1).map((d, i) => Math.abs(d - steps(dry)[i])));
  assert.ok(by.every(d => d >= 0 && d < 16));
  assert.deepEqual(shown.slice(0, 90), dry.slice(0, 90));
  for (let i = 1; i < by.length; i++) assert.ok(Math.abs(by[i] - by[i - 1]) < usual + .5, `${by[i - 1]} to ${by[i]} m/s at ${i}`);
  assert.ok(dry[320] - shown[320] > 60, 'late in the snow');
  assert.ok(Math.abs(dry[650] - shown[650]) < .01, 'on time again');
});

test('a tram on its rails and a bus that a live feed reports are not made late', () => {
  const data = line(LEGS, ['tram', 'bus', 'trolleybus']), options = {seconds: 1100}, dry = id => run(data, undefined, {...options, id});
  assert.deepEqual(run(data, SNOW, {...options, id: 'tram0'}), dry('tram0'));
  for (const id of ['bus1', 'trolleybus2']) {
    const late = run(data, SNOW, {...options, id}), t = 300 * Number(id.at(-1)) + 50;
    assert.ok(late[t] < dry(id)[t] - 50, id);
  }
  // Reported on time, and reported a minute late: both stand where the feed puts them.
  for (const delay of [0, 60]) {
    const index = liveShiftedIndex(indexOf(data), new Map([['bus1', delay]])), reported = {reported: index.reported, index};
    assert.deepEqual(run(data, SNOW, {...options, ...reported, id: 'bus1'}), run(data, undefined, {...options, ...reported, id: 'bus1'}), `${delay} s`);
  }
  // The feed falls silent while it snows: the bus goes on from there and not from where the snow would have had it.
  let live = true;
  const silent = steps(run(data, SNOW, {...options, id: 'bus1', reported: () => live, change: t => { live = t < 500; }}));
  assert.ok(silent.every(d => d >= 0));
});

test('a bus keeps more distance to the one in front', () => {
  // The second starts two seconds after the first, so it follows it all the way.
  const data = line([60, 60], ['bus', 'bus'], {gap: 2}), space = road => {
    const [a, b] = ['bus0', 'bus1'].map(id => run(data, road, {seconds: 40, id}));
    return a[30] - b[30] - 12;
  };
  const dry = space(), snow = space({...CLEAR_ROAD, headway: 1.5});
  assert.ok(snow > dry + 2, `${dry} and ${snow} m`);
});

test('a bus that stood in a queue catches up no faster than the weather allows', () => {
  // A car stands in front of it from the 20th to the 60th second.
  const data = line([60, 120, 60, 120]), shown = road => run(data, road, {seconds: 200, laneSequences: null, carBudget: 240,
    change: (t, follow) => { follow.options.externalAhead = () => t >= 20 && t < 60 ? {ahead: 0, length: 4.6, car: {}} : null; }});
  const dry = steps(shown()), snow = steps(shown(SNOW));
  assert.ok(dry.slice(25, 55).every(d => d < .1) && snow.slice(25, 55).every(d => d < .1));
  assert.ok(Math.max(...dry.slice(60)) > 50 / 3.6 * SNOW.speed + 1, `${Math.max(...dry.slice(60))}`);
  assert.ok(Math.max(...snow.slice(60)) <= 50 / 3.6 * SNOW.speed + 1e-6, `${Math.max(...snow.slice(60))}`);
});

test('the pace of a leg', () => {
  const data = line([60, 120]), fast = plannedLeg(data, data.trips[0], START + 30), slow = plannedLeg(data, data.trips[0], START + 100);
  assert.deepEqual([fast.end, slow.end].map(t => t - START), [60, 180]);
  assert.equal(plannedLeg(data, data.trips[0], START + 180), null);
  assert.equal(busPace(fast, 50, 0, CLEAR_ROAD), 1);
  assert.ok(busPace(fast, 50, 0, SNOW) >= SNOW.speed && busPace(fast, 50, 0, SNOW) < .76);
  assert.ok(busPace(slow, 100, 0, SNOW) > .9, 'slow enough for snow');
  assert.ok(busPace(slow, 100, 10, CLEAR_ROAD) > 1, 'makes up time');
  assert.ok(Math.abs(100 / busPace(slow, 100, 1, CLEAR_ROAD) - 99) < 1e-9, 'and no more than that');
  assert.equal(busPace(fast, 50, 45, SNOW), 1, 'late enough');
  for (const left of [0, -1]) assert.equal(busPace(fast, left, 5, SNOW), 1);
  assert.equal(busPace({...fast, metres: 0}, 10, 5, SNOW), 1);
});
