import test from 'node:test';
import assert from 'node:assert/strict';
import {serviceIndex,transitStateWithTraffic} from '../src/transit-service.js';

// Fictional: a tram and a bus run 400 m east. Only the bus has a path on the road lanes.
const at = m => [m / 111320, 0], line = [[...at(0), 0], [...at(400), 400]];
const data = {version: 1, date: '2026-12-04', stops: {a: ['Start', ...at(0)], b: ['End', ...at(400)]}, routes: {}, shapes: {rail: line, road: line},
  patterns: ['rail', 'road'].map(shape => ({shape, stops: ['a', 'b'], matches: [[0, 0], [400, 0]]})),
  trips: [['tram', '1', 'tram', 'End', 0, [0, 0, 40, 40]], ['bus', '2', 'bus', 'End', 1, [0, 0, 40, 40]]]};
const index = serviceIndex(data, null, []);
const bubbleLanePaths = {pathFor: id => id === 'road' ? {xyAt: m => [...at(m), 0], pathAt: () => ({})} : null};
const state = (trip, pose) => transitStateWithTraffic(index, index.byId.get(trip), 20, {bubbleLanePaths, transitPose: () => pose});

test('a tram is drawn where the simulation has it, like a bus', () => {
  const held = {xy: [...at(120), 0], meter: 120, speed: 0};  // it waits; the timetable has it halfway
  for (const trip of ['tram', 'bus']) {
    const shown = state(trip, held);
    assert.equal(shown.meter, 120, trip);
    assert.ok(Math.abs(shown.xy[0] - at(120)[0]) < 1e-9, trip);
    assert.equal(shown.speed, 0);
    assert.equal(shown.braking, true);
  }
});

test('without a position from the simulation a tram follows the timetable', () => {
  const shown = state('tram', null);
  assert.ok(shown.meter > 180 && shown.meter < 220, `${shown.meter}`);
});
