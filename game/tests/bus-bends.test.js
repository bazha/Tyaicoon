import test from 'node:test';
import assert from 'node:assert/strict';
import {limitTransitAdvances} from '../src/transit-footprints.js';
import {bodyOverlap} from '../src/traffic-collisions.js';

// Fictional: a street that turns by 90 degrees around (0, 0) with radius `r`, straight before and after the bend.
const around = (r, back) => m => {
  const arc = r * Math.PI / 2, s = back ? arc - m : m;
  if (s < 0) return {x: r, z: s};
  if (s > arc) return {x: -(s - arc), z: r};
  return {x: r * Math.cos(s / r), z: r * Math.sin(s / r)};
};
// A bus of 12 m: both axles, 6 m apart, are on its way, so its nose swings out on the bend and its middle cuts in.
const body = (way, m) => {
  const front = way(m + 3), rear = way(m - 3), size = Math.hypot(front.x - rear.x, front.z - rear.z);
  return {x: (front.x + rear.x) / 2, z: (front.z + rear.z) / 2, dx: (front.x - rear.x) / size, dz: (front.z - rear.z) / size, length: 12, width: 2.55};
};
function meet(inner, outer, starts, speed) {
  const ways = [around(inner, true), around(outer, false)], jam = {}, keeps = new Map();
  const buses = starts.map((from, i) => ({id: 'ab'[i], at: -from, way: ways[i], step: speed}));
  let deepest = 0, waited = 0;
  for (let t = 0; t < 90 && buses.some(b => b.at < 60); t++) {
    const records = buses.map(b => ({id: b.id, length: 12, from: b.at, to: b.at + speed, minimum: b.at, recover: null, turns: true,
      standing: b.step < .05, jam: jam[b.id] ?? 0, keptBy: keeps.get(b.id), position: b.way, footprints: m => [body(b.way, m)]}));
    const limits = limitTransitAdvances(records);
    for (const [i, b] of buses.entries()) {
      b.step = limits.get(b.id) - b.at; b.at += b.step;
      jam[b.id] = b.step < .05 ? (jam[b.id] ?? 0) + 1 : 0;
      keeps.set(b.id, records[i].keeps);
      if (b.step < .05) waited++;
    }
    deepest = Math.max(deepest, bodyOverlap(...buses.map(b => body(b.way, b.at)), 0));
  }
  return {through: buses.every(b => b.at >= 60), deepest, waited};
}

test('two buses that meet on a tight bend go through it one after the other', () => {
  for (const speed of [3, 5, 7]) for (const from of [[25, 25], [25, 32], [32, 25], [40, 26]]) {
    const {through, deepest, waited} = meet(8, 11, from, speed), name = `${speed} m/s from ${from}`;
    assert.ok(through, `${name}: both get through`);
    assert.ok(deepest < .05, `${name}: ${deepest} m inside each other`);
    assert.ok(waited < 20, `${name}: ${waited} s`);
  }
});

test('two buses pass each other on a wide bend and on a straight street', () => {
  for (const [inner, outer] of [[60, 63.5], [8, 16]]) {
    const {through, deepest, waited} = meet(inner, outer, [25, 25], 5);
    assert.ok(through);
    assert.equal(waited, 0, `${inner} and ${outer} m`);
    assert.ok(deepest < .05);
  }
});
