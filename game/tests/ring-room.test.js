import test from 'node:test';
import assert from 'node:assert/strict';
import {createTrafficState} from '../src/traffic-sim.js';

// Fictional: a small roundabout, about 38 m around, with four streets in and out. Their last piece in front of it is 4 m long.
const xy = (x, z) => [x / 111320, -z / 111132], date = '2026-12-04', START = 36000, R = 6;
const lane = (id, way, from, to, s, e, more = {}) => ({id, way, from, to, coordinates: [xy(...s), xy(...e)], speedKph: 30, order: 0,
  direction: 'forward', highway: 'secondary', offsetM: 0, ...more});
const at = (r, degrees) => [r * Math.cos(degrees * Math.PI / 180), r * Math.sin(degrees * Math.PI / 180)];
const lanes = [], movements = [], move = (from, to, turn = 'through') => movements.push({from, to, turn});
// Eight nodes, against the clock (z grows south): in at the even ones, out at the odd ones.
for (let i = 0; i < 8; i++) {
  lanes.push(lane('ring' + i, 1, i, (i + 1) % 8, at(R, -45 * i), at(R, -45 * (i + 1)), {junction: 'roundabout'}));
  move('ring' + i, 'ring' + (i + 1) % 8);
}
for (let k = 0; k < 4; k++) {
  const i = 2 * k, angle = -90 * k, out = i + 1;
  lanes.push(lane('in' + k, 10 + k, 100 + k, 200 + k, at(260, angle), at(R + 4, angle)));
  lanes.push(lane('mouth' + k, 10 + k, 200 + k, i, at(R + 4, angle), at(R, angle)));
  lanes.push(lane('out' + k, 20 + k, out, 300 + k, at(R, -45 * out), at(260, -45 * out)));
  move('in' + k, 'mouth' + k); move('mouth' + k, 'ring' + i); move('ring' + i, 'out' + k, 'right');
}
const network = {version: 1, bbox: [-.01, -.01, .01, .01], lanes, movements, crossings: [], turnRestrictions: [], platforms: [], controls: [], signalPlans: {}};

test('a small roundabout never fills up, and cars keep going round it', () => {
  const sim = createTrafficState(network, {weekly: Array.from({length: 7}, () => Array(24).fill(.9))}, date, null, null,
    {limits: {carBubble: true, transitFollow: true, carBubbleRadiusM: 360}});
  sim.setBubble(xy(0, 0));
  const {drivers} = sim, before = new Map();
  let out = 0, most = 0, still = 0, longest = 0;
  drivers.seekTo(START);
  for (let t = .5; t <= 900; t += .5) {
    drivers.stepToward(START + t, Infinity);
    const inside = [];
    let left = 0;
    for (const car of sim.carsAt(drivers.tick)) {
      if (/^(ring|mouth)/.test(car.lane)) inside.push(car);
      if (/^ring/.test(before.get(car.id)) && /^out/.test(car.lane)) left++;
      before.set(car.id, car.lane);
    }
    out += left; most = Math.max(most, inside.length);
    still = left || !inside.length ? 0 : still + .5;
    longest = Math.max(longest, still);
  }
  assert.ok(most <= 3, `there is room to go round (${most} cars in it)`);
  assert.ok(out > 60, `cars get through (${out})`);
  assert.ok(longest < 60, `it does not lock (${longest} s without a car leaving)`);
});
