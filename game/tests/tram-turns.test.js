import test from 'node:test';
import assert from 'node:assert/strict';
import {limitTransitAdvances} from '../src/transit-footprints.js';

// Trams of one stiff box on straight fictional tracks. The front is at [x, z] at the start.
const tram = (id, [x, z], heading, length) => {
  const dx = Math.cos(heading), dz = Math.sin(heading);
  return {id, length, dx, dz, at: 0, step: 0, position: m => ({x: x + dx * (m - length / 2), z: z + dz * (m - length / 2)})};
};
function tramSecond(trams, speed = 8) {
  const limits = limitTransitAdvances(trams.map(t => ({id: t.id, length: t.length, from: t.at, to: t.at + (t.held ? 0 : speed), minimum: t.at,
    recover: null, turns: true, rail: true, standing: t.step < .05, position: t.position,
    footprints: m => [{...t.position(m), dx: t.dx, dz: t.dz, length: t.length, width: 2.4}]})));
  for (const t of trams) { t.step = limits.get(t.id) - t.at; t.at += t.step; }
}

test('three trams that each stand in the way of the next one do not wait for good', () => {
  // `a` passes the tail of `b` with 2.8 m between the tracks and the tail, `b` crosses behind `c`, and `c` behind `a`.
  const a = tram('a', [0, 0], 0, 32), b = tram('b', [2, 22.8], Math.PI / 2, 20);
  const c = tram('c', [2 - 28 * Math.tan(Math.PI / 6) + 2, 4 * Math.cos(Math.PI / 6)], Math.PI * 4 / 3, 32);
  for (let t = 0; t < 30; t++) tramSecond([a, b, c]);
  for (const t of [a, b, c]) assert.ok(t.at > 100, `${t.id} ${t.at}`);
});

test('a tram waits for one that stands closer to its track than two trams need', () => {
  for (const [apart, passes] of [[2.8, true], [2.3, false], [0, false]]) {
    const a = tram('a', [-20, 0], 0, 32), b = tram('b', [2, 20 + apart], Math.PI / 2, 20);
    b.held = true;
    for (let t = 0; t < 20; t++) tramSecond([a, b]);
    assert.equal(a.at > 100, passes, `${apart}: ${a.at}`);
    if (!passes) assert.ok(a.at < 21, 'it stands in front of that place');
  }
});

test('a tram that a signal held with its nose near another track goes on when it may', () => {
  let seed = 11, stuck = 0;
  const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let n = 0; n < 300; n++) {
    // The nose of `a` is 1.5 to 3.5 m from the track of `b`, which comes from up to 40 m away.
    const heading = .3 + random() * 2.5, from = 10 + random() * 30, speed = 2 + random() * 10, wait = random() * 15;
    const a = tram('a', [-(1.5 + 2 * random()) / Math.sin(heading), 0], 0, 32);
    const b = tram('b', [-Math.cos(heading) * from, -Math.sin(heading) * from], heading, 32);
    for (let t = 0; t < 90; t++) { a.held = t < wait; tramSecond([a, b], speed); }
    if (a.at < 60 || b.at < 60) stuck++;
  }
  assert.equal(stuck, 0);
});
