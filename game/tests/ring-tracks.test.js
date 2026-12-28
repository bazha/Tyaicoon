import test from 'node:test';
import assert from 'node:assert/strict';
import {createTrafficState} from '../src/traffic-sim.js';
import {lostToTracks} from '../src/traffic-tracks.js';

// Fictional: a roundabout of about 120 m with four streets, and a tram line that runs through its middle.
const xy = (x, z) => [x / 111320, -z / 111132], date = '2026-12-04', START = 36000, R = 19;
const at = (r, degrees) => [r * Math.cos(degrees * Math.PI / 180), r * Math.sin(degrees * Math.PI / 180)];
const lanes = [], movements = [], move = (from, to, turn = 'through') => movements.push({from, to, turn});
const lane = (id, way, from, to, s, e, more = {}) => lanes.push({id, way, from, to, coordinates: [xy(...s), xy(...e)], speedKph: 30, order: 0,
  direction: 'forward', highway: 'secondary', offsetM: 0, ...more});
// Eight nodes, against the clock (z grows south): in at the even ones, out at the odd ones.
for (let i = 0; i < 8; i++) {
  lane('ring' + i, 1, i, (i + 1) % 8, at(R, -45 * i), at(R, -45 * (i + 1)), {junction: 'roundabout'});
  move('ring' + i, 'ring' + (i + 1) % 8);
}
for (let k = 0; k < 4; k++) {
  const i = 2 * k, angle = -90 * k, out = i + 1;
  lane('in' + k, 10 + k, 100 + k, 200 + k, at(260, angle), at(R + 6, angle));
  lane('mouth' + k, 10 + k, 200 + k, i, at(R + 6, angle), at(R, angle));
  lane('out' + k, 20 + k, out, 300 + k, at(R, -45 * out), at(260, -45 * out));
  move('in' + k, 'mouth' + k); move('mouth' + k, 'ring' + i); move('ring' + i, 'out' + k, 'right');
}
const network = {version: 1, bbox: [-.01, -.01, .01, .01], lanes, movements, crossings: [], turnRestrictions: [], platforms: [], controls: [], signalPlans: {}};
const rails = [[...xy(-300, 6), 0], [...xy(300, 6), 600]], stops = ['a', 'b'];
const trips = Array.from({length: 24}, (_, i) => ['t' + i, '1', 'tram', 'End', 0, [0, 0, 60, 60].map(s => START - 60 + 60 * i + s)]);
const service = {version: 1, date, routes: {}, shapes: {rails}, stops: {a: ['a', ...rails[0].slice(0, 2)], b: ['b', ...rails[1].slice(0, 2)]},
  patterns: [{shape: 'rails', stops, matches: [[0, 0], [600, 0]]}], trips};

test('a roundabout with tram tracks across it does not lock', () => {
  const sim = createTrafficState(network, {weekly: Array.from({length: 7}, () => Array(24).fill(.9))}, date, null, null,
    {limits: {carBubble: true, transitFollow: true, mobileLanes: true, carBubbleRadiusM: 360}, laneSequenceInputs: {network: {}, timetable: ''}});
  sim.attachService(service, [{id: 'tram', length: 30, width: 2.4, mode: 'tram', body: 'transit'}]);
  sim.setBubble(xy(0, 0));
  const {drivers} = sim, before = new Map(), last = new Map(), stands = new Map();
  let out = 0, still = 0, longest = 0, tram = 0;
  drivers.seekTo(START);
  for (let t = 1; t <= 900; t++) {
    drivers.stepToward(START + t, Infinity);
    let left = 0, inside = 0;
    for (const car of sim.carsAt(drivers.tick)) {
      if (/^ring/.test(car.lane)) inside++;
      if (/^ring/.test(before.get(car.id)) && /^out/.test(car.lane)) left++;
      before.set(car.id, car.lane);
    }
    for (const {trip, st} of drivers.transitStates().values()) {
      const on = Math.abs((last.get(trip[0]) ?? -9) - st.meter) < .05 ? (stands.get(trip[0]) ?? 0) + 1 : 0;
      last.set(trip[0], st.meter); stands.set(trip[0], on); tram = Math.max(tram, on);
    }
    out += left;
    still = left || !inside ? 0 : still + 1;
    longest = Math.max(longest, still);
  }
  if (process.env.SHOW) console.log({out, longest, tram, trams: last.size});
  assert.ok(last.size > 10, 'trams run');
  assert.ok(longest < 120, `${longest} s without a car leaving`);
  assert.ok(tram < 60, `a tram stands for ${tram} s`);
  assert.ok(out > 30, `${out} cars get through`);
});

test('metres on which no car can stand because of tracks', () => {
  const a = {length: 20}, b = {length: 20}, tracks = {lanes: new Map([[a, [{from: 10, to: 14}]], [b, [{from: 12, to: 16}]]])};
  const one = lostToTracks(tracks, [a]);
  assert.ok(one > 4 + 5 && one < 4 + 5 + 2, `the tracks, room beside them and a car (${one})`);
  assert.equal(lostToTracks(null, [a, b]), 0);
  assert.ok(Math.abs(lostToTracks(tracks, [a, b]) - 2 * one) < 1e-9);
  // A car does not fit between these two, so the piece between them is lost as well.
  assert.ok(Math.abs(lostToTracks({lanes: new Map([[a, [{from: 6, to: 9}, {from: 12, to: 15}]]])}, [a]) - (one + 5)) < 1e-9);
  assert.equal(lostToTracks({lanes: new Map([[a, [{from: 1, to: 19}]]])}, [a]), 20, 'never more than there is');
});
