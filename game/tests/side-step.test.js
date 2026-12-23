import test from 'node:test';
import assert from 'node:assert/strict';
import {laneChange} from '../src/traffic-drivers.js';

// Fictional: two lanes of one road, 60 m long. The car stands on the first, the other is empty.
function road(m, more = {}) {
  const part = z => [{x: 0, z, dx: 1, dz: 0, at: 0, length: 60}], exit = {way: 2, direction: 'forward'};
  const a = {id: 'a', offsetM: 0, order: 0}, b = {id: 'b', offsetM: 3, order: 1};
  for (const [lane, z] of [[a, 0], [b, 3]]) Object.assign(lane, {length: 60, way: 1, direction: 'forward', parts: part(z), privateTraffic: true,
    accessOnly: false, next: [{lane: exit, turn: 'through'}], controls: [], crossings: []});
  a.siblings = [b]; b.siblings = [a];
  const car = {id: 'car', lane: a, m, length: 4.6, width: 1.8, speed: 0, wait: 20, braking: true, consider: 0, desired: 12, headway: 1.1, power: 1.5,
    next: a.next[0], history: [1], visits: 1, travel: 0, ...more};
  const go = t => laneChange(car, new Map([['a', [car]], ['b', []]]), {lamp: () => null, profile: {}}, t, () => 0);
  return {car, a, b, go};
}

test('a car that is stuck goes round on the lane beside it, where there is room ahead', () => {
  const {car, b, go} = road(30);
  go(100);
  assert.equal(car.lane, b);
});

test('at the front of its lane it stays where it is', () => {
  const {car, a, go} = road(54);
  go(100);
  assert.equal(car.lane, a);
});

test('it does not go to and fro', () => {
  const {car, b, go} = road(30);
  go(100);
  for (let t = 104; t < 150; t += 2) { car.changing = null; go(t); assert.equal(car.lane, b, `at ${t}`); }
});
