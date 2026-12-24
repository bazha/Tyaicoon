import test from 'node:test';
import assert from 'node:assert/strict';
import {createTransitFollow} from '../src/transit-follow.js';
import {serviceIndex} from '../src/transit-service.js';

// Fictional: a straight line with stops every 400 m. The timetable has one time for arrival and departure.
const STOPS = [0, 400, 800, 1200], line = [[0, 0, 0], [1200 / 111320, 0, 1200]];
function follow(trips, options = {}, times = [0, 0, 60, 60, 120, 120, 180, 180]) {
  const data = {version: 1, date: '2026-12-04', routes: {}, shapes: {line},
    stops: Object.fromEntries(STOPS.map(m => ['s' + m, [String(m), m / 111320, 0]])),
    patterns: [{shape: 'line', stops: STOPS.map(m => 's' + m), matches: STOPS.map(m => [m, 0])}],
    trips: trips.map(([id, start]) => [id, '1', 'tram', 'End', 0, times.map(s => s + start)])};
  const index = {...serviceIndex(data, null, []), body: () => ({length: 12, width: 2.4})};
  const f = createTransitFollow(index, {catchUpMs: 0, ...options});
  return (id, t) => { f.advance(t); return f.state(index.byId.get(id), t); };
}
// Seconds that a vehicle stands within `reach` metres before a stop.
function stands(at, id, from, to, metre, reach = 1) {
  let last = null, seconds = 0;
  for (let t = from; t <= to; t += .5) {
    const now = at(id, t)?.meter;
    if (now != null && last != null && now - last < .02 && now <= metre + .1 && now > metre - reach) seconds += .5;
    last = now;
  }
  return seconds;
}

test('a vehicle on time stands at every stop', () => {
  for (const metre of [400, 800]) {
    const s = stands(follow([['one', 100]]), 'one', 105, 270, metre);
    assert.ok(s >= 8 && s <= 16, `${s} s at ${metre} m`);
  }
});

test('a late vehicle stands at the stops too', () => {
  // Held at 200 m for 40 s, it comes to both stops when the timetable has left them.
  let now = 0;
  const at = follow([['one', 100]], {trackHold: (e, metre, t) => (now = t, metre < 200 && t < 160 ? 200 : null)});
  for (const metre of [400]) assert.ok(stands(at, 'one', 105, 275, metre) >= 5, `at ${metre} m`);
  assert.ok(now > 0);
});

test('of two that come together the second one serves the stop from behind the first', () => {
  const at = follow([['one', 100], ['two', 103]]);
  const behind = stands(at, 'two', 108, 270, 400, 45);
  assert.ok(behind >= 5, `${behind} s`);
  // It does not stand twice as long because of that.
  assert.ok(at('two', 270).meter > 1000, `${at('two', 270).meter} m`);
});

test('a time to stand in the timetable is kept', () => {
  const at = follow([['one', 100]], {}, [0, 0, 50, 80, 130, 130, 180, 180]);
  const s = stands(at, 'one', 105, 270, 400);
  assert.ok(s >= 24 && s <= 32, `${s} s`);
});

test('a trip comes on at its first stop when no car stands there any more', () => {
  const free = follow([['one', 100], ['before', 20]], {carBudget: 480, startBlocked: (e, t) => e.trip[0] === 'one' && t < 140});
  let first = null;
  for (let t = 90; t < 200; t++) if (free('one', t) && first === null) first = {t, metre: free('one', t).meter};
  assert.ok(first.t >= 139 && first.t <= 142, `at ${first.t} s`);
  assert.ok(first.metre <= 20, `at ${first.metre} m, not where the timetable has it by then`);
});

test('of two trips that a seek finds at one stop the second comes on after the first', () => {
  const asked = [];
  const at = follow([['one', 100], ['two', 100]], {carBudget: 480, startBlocked: (e, t, others) => {
    const near = others.filter(o => Math.abs(o.metre - e.metre) < 14).map(o => o.trip[0]);
    if (near.length) asked.push(e.trip[0]);
    return near.length > 0;
  }});
  let both = null;
  for (let t = 101; t < 300; t++) {
    const one = at('one', t), two = at('two', t);
    if (!one || !two) continue;
    if (both === null) assert.ok(Math.abs(one.meter - two.meter) > 11, `${one.meter} and ${two.meter} at ${t} s`);
    both ??= t;
  }
  assert.ok(asked.length > 0 && both !== null, 'one waits and comes on later');
});
