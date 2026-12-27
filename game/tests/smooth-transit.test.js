import test from 'node:test';
import assert from 'node:assert/strict';
import {createTransitFollow} from '../src/transit-follow.js';
import {serviceIndex} from '../src/transit-service.js';
import {createFollowTransit} from '../src/transit-follow-traffic.js';

// Fictional: one straight line with a stop in the middle, and a second bus behind the first.
const line = [[0, 0, 0], [1200 / 111320, 0, 1200]];
const stop = m => [String(m), m / 111320, 0];
function follow(trips, options = {}) {
  const data = {version: 1, date: '2026-12-04', routes: {}, shapes: {line}, stops: {A: stop(0), B: stop(600), C: stop(1200)},
    patterns: [{shape: 'line', stops: ['A', 'B', 'C'], matches: [[0, 0], [600, 0], [1200, 0]]}],
    trips: trips.map(([id, start, ...block]) => [id, '1', 'bus', 'End', 0, [0, 0, 60, 80, 140, 140].map(s => s + start), ...block])};
  const index = {...serviceIndex(data, null, []), body: () => ({length: 12, width: 2.55})};
  const f = createTransitFollow(index, {catchUpMs: 0, ...options});
  return (id, t) => { f.advance(t); return f.state(index.byId.get(id), t); };
}

test('a bus gets faster and slower evenly', () => {
  const at = follow([['one', 100]]);
  let last = null, speed = null, moved = 0;
  for (let t = 105; t <= 236; t += .25) {
    const {meter} = at('one', t);
    if (last != null) {
      assert.ok(meter >= last - 1e-9, `never back at ${t}`);
      const now = (meter - last) / .25;
      if (speed != null) assert.ok(Math.abs(now - speed) / .25 < 4, `${speed} to ${now} m/s at ${t}`);
      speed = now; moved = Math.max(moved, now);
    }
    last = meter;
  }
  assert.ok(moved > 9, 'it does drive');
  assert.equal(at('one', 170).meter, 600, 'and stands at its stop');
});

test('a bus that has to stop is never ahead of the place it was allowed to reach', () => {
  const hold = {trackHold: (e, metre) => metre < 300 ? 300 : null};
  const at = follow([['one', 100]], hold);
  for (let t = 105; t <= 130; t += .25) assert.ok(at('one', t).meter <= 300.001, `${at('one', t).meter} at ${t}`);
});

test('two buses in a row keep their distance', () => {
  const at = follow([['one', 100], ['two', 104]]);
  for (let t = 112; t <= 230; t += .25) {
    const a = at('one', t), b = at('two', t);
    if (a && b && b.meter > 13) assert.ok(a.meter - b.meter >= 11.9, `${a.meter - b.meter} m at ${t}`);
  }
});

test('two buses that come on one after the other do not touch from the first second to the last', () => {
  // Their trips begin and end at the edge of the map, and nothing takes over there.
  for (const length of [12, 18]) for (const end of [120, 90]) for (const behind of [1, 3]) {
    const data = {version: 1, date: '2026-12-04', routes: {}, shapes: {line}, stops: {A: stop(0), C: stop(1200)},
      patterns: [{shape: 'line', stops: ['A', 'C'], matches: [[0, 0], [1200, 0]]}],
      trips: [['one', 100], ['two', 100 + behind]].map(([id, start]) => [id, '1', 'bus', 'End', 0, [0, 0, end, end].map(s => s + start)])};
    const index = {...serviceIndex(data, null, []), body: trip => ({length: trip[0] === 'one' ? length : 12, width: 2.55})};
    index.follow = createTransitFollow(index, {catchUpMs: 0});
    createFollowTransit(index, {project: ([x, y]) => [x * 111320, -y * 111320], tracks: null});
    let both = 0;
    for (let t = 60; t <= 260; t += .25) {
      index.follow.advance(t);
      const [a, b] = ['one', 'two'].map(id => index.follow.state(index.byId.get(id), t));
      if (!a?.xy || !b?.xy) continue;
      both++;
      const gap = a.meter - b.meter - (length + 12) / 2;
      assert.ok(gap >= 0, `${length} m, ${end} s, ${behind} s behind: ${gap} m at ${t}`);
    }
    assert.ok(both > 200, `${both}`);
  }
});

test('a bus is at the end in time for its next trip', () => {
  const at = follow([['one', 100, 'block'], ['next', 300, 'block']]);
  assert.ok(at('one', 239).meter > 1192, `${at('one', 239).meter}`);
});
