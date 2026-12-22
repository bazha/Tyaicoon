import test from 'node:test';
import assert from 'node:assert/strict';
import {createTrafficState} from '../src/traffic-sim.js';
import {bodyOverlap} from '../src/traffic-collisions.js';
import {insetOffTracks,onTracks,trackCrossings,trackHold} from '../src/traffic-tracks.js';

// Fictional: a one-way street runs east through a node 12 m behind a tram track that crosses it from north to south.
const xy = (x, z) => [x / 111320, -z / 111132], date = '2026-12-04', TRACK = -14, START = 36000;
const lane = (id, from, to, s, e) => ({id, way: 1, from, to, coordinates: [xy(...s), xy(...e)], speedKph: 50, order: 0, direction: 'forward',
  highway: 'secondary', offsetM: 0});
const network = {version: 1, bbox: [-.01, -.01, .01, .01], lanes: [lane('west', 1, 2, [-300, 0], [0, 0]), lane('east', 2, 3, [0, 0], [300, 0])],
  movements: [{from: 'west', to: 'east', turn: 'through'}], crossings: [], turnRestrictions: [], platforms: [], controls: [], signalPlans: {}};
// The timetable's line is 1.75 m to the left of the tram. One tram south every 90 s, 400 m in 40 s.
const line = track => [[...xy(track + 1.75, -200), 0], [...xy(track + 1.75, 200), 400]];
const service = (mode, track = TRACK) => ({version: 1, date, stops: {n: ['North', ...xy(track, -200)], s: ['South', ...xy(track, 200)]}, routes: {}, shapes: {line: line(track)},
  patterns: [{shape: 'line', stops: ['n', 's'], matches: [[0, 0], [400, 0]]}],
  trips: Array.from({length: 9}, (_, i) => ['trip' + i, '1', mode, 'South', 0, [START - 60 + i * 90, START - 60 + i * 90, START - 20 + i * 90, START - 20 + i * 90]])});
const models = [{id: 'tram', mode: 'tram', length: 30, width: 2.4}, {id: 'bus', length: 12, width: 2.55}];

function simulate(mode, track) {
  const sim = createTrafficState(network, {weekly: Array.from({length: 7}, () => Array(24).fill(.75))}, date, null, null,
    {limits: {carBubble: true, transitFollow: true, carBubbleRadiusM: 360}});
  sim.attachService(service(mode, track), models);
  sim.setBubble(xy(0, 0));
  return sim;
}

test('only trams make tracks, and they lie where the tram runs', () => {
  const {net} = simulate('tram');
  assert.equal(trackCrossings(net, service('bus')), null);
  const {lanes, trams} = trackCrossings(net, service('tram'));
  assert.equal(trams.size, 9);
  const [span] = lanes.get(net.lanes.get('west'));
  assert.ok(Math.abs((span.from + span.to) / 2 - (300 + TRACK)) < .1, JSON.stringify(span));
  assert.ok(span.to - span.from > 2.4 && span.to - span.from < 4);
  assert.equal(lanes.has(net.lanes.get('east')), false);
});

// At 4 m from the node no car fits between the tracks and the junction: the first of the queue has to get its way through.
for (const at of [TRACK, -4]) test(`cars let the tram pass and do not stop on its tracks, ${-at} m before a junction`, () => {
  const sim = simulate('tram', at), {drivers, net} = sim, still = new Map();
  const [track] = net.project(xy(at, 0));
  let passed = 0, met = 0, stood = 0;
  drivers.seekTo(START);
  for (let t = .5; t <= 600; t += .5) {
    drivers.stepToward(START + t, Infinity);
    const trams = [...drivers.transitStates().values()].flatMap(state => state.footprints);
    for (const car of sim.carsAt(drivers.tick)) {
      const [x, z] = net.project(car.xy), before = still.get(car.id);
      if (before && before.x < track && x >= track) passed++;
      if (trams.some(body => bodyOverlap({x, z, dx: car.dx, dz: car.dz, length: car.length, width: car.width}, body, 0) > .1)) met++;
      if (before && x - before.x < .1 && onTracks(net.tracks, net.lanes.get(car.lane), car.m, car.length)) stood++;
      still.set(car.id, {x});
    }
  }
  assert.ok(passed > 40, `cars get through (${passed})`);
  assert.equal(met, 0);
  assert.equal(stood, 0);
});

const road = {id: 'a', length: 100, next: []}, tracks = {lanes: new Map([[road, [{from: 60, to: 63}]]]), trams: new Set()};
const hold = (car, rules = {}) => trackHold({id: 'car', lane: road, length: 4.6, speed: 5, ...car}, tracks, 0,
  {advance: null, rowsOn: () => [], standing: l => l.length - 3, lamp: () => null, open: () => true, arrival: () => Infinity, gap: 1.6, ...rules});

test('a car waits in front of the tracks for a tram, or while there is no room behind them', () => {
  assert.equal(hold({m: 50}), null);
  assert.equal(hold({m: 50}, {arrival: () => 2}), 60 - 1 - 2.3);
  assert.equal(hold({m: 50}, {arrival: () => 60}), null, 'there is time');
  const queue = m => ({rowsOn: () => [{id: 'other', m, length: 4.6, speed: 0}]});
  assert.equal(hold({m: 50}, queue(68)), 60 - 1 - 2.3);
  assert.equal(hold({m: 50}, queue(75)), null);
  assert.equal(hold({m: 60}, {arrival: () => 0}), null, 'on the tracks it goes on');
});

test('a stop line close behind the tracks moves up only as far as a car needs', () => {
  const short = {length: 72}, zones = {lanes: new Map([[short, [{from: 60, to: 63}]]])};
  assert.equal(insetOffTracks(zones, short, 4.6, 7), 72 - (63 + .3 + 2.3));
  assert.equal(insetOffTracks(zones, short, 4.6, 4), 4, 'clear of them already');
  assert.equal(insetOffTracks(zones, short, 8.6, 7), 7, 'no room for a truck');
});
