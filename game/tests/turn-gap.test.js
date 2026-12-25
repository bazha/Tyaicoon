import test from 'node:test';
import assert from 'node:assert/strict';
import {createTrafficState} from '../src/traffic-sim.js';
import {buildNetwork} from '../src/traffic-network.js';
import {bodyOverlap,connectorExit,connectorPose,turnShortcut} from '../src/traffic-collisions.js';

// Fictional: a street, a turn by `degrees` and `length` m of street up to a light, where the queue reaches back into the turn.
const xy = (x, z) => [x / 111320, -z / 111132], date = '2026-12-04', START = 36000;
function street(degrees, offsetM, length) {
  const a = degrees * Math.PI / 180, on = m => [m * Math.cos(a), m * Math.sin(a)];
  const lane = (id, way, from, to, s, e, more = {}) => ({id, way, from, to, coordinates: [xy(...s), xy(...e)], speedKph: 40, order: 0,
    direction: 'forward', highway: 'secondary', offsetM, ...more});
  const light = {id: 'light', kind: 'signal', controller: 'light', lanes: ['turn', 'side'], xy: xy(...on(length))};
  return {version: 1, bbox: [-.01, -.01, .01, .01], crossings: [], turnRestrictions: [], platforms: [], controls: [light], signalPlans: {},
    lanes: [lane('before', 1, 1, 2, [-260, 0], [0, 0]), lane('turn', 2, 2, 3, [0, 0], on(length)),
      lane('after', 2, 3, 4, on(length), on(280)), lane('side', 3, 5, 3, [on(length)[0] - 200 * Math.sin(a), on(length)[1] + 200 * Math.cos(a)], on(length))],
    movements: [{from: 'before', to: 'turn', turn: Math.abs(degrees) < 30 ? 'through' : degrees > 0 ? 'right' : 'left'},
      {from: 'turn', to: 'after', turn: 'through'}, {from: 'side', to: 'after', turn: 'right'}]};
}
function drive(degrees, offsetM, length) {
  const sim = createTrafficState(street(degrees, offsetM, length), {weekly: Array.from({length: 7}, () => Array(24).fill(.9))}, date, null, null,
    {limits: {carBubble: true, transitFollow: true, carBubbleRadiusM: 360}});
  sim.setBubble(xy(0, 0));
  const {drivers} = sim, ids = new Map(), lanes = new Map();
  let touching = 0, waiting = 0, through = 0;
  drivers.seekTo(START);
  for (let t = .5; t <= 400; t += .5) {
    drivers.stepToward(START + t, Infinity);
    const packed = drivers.pack(id => ids.get(id) ?? (ids.set(id, ids.size + 1), ids.size)), bodies = [];
    for (let k = 0; k < packed.carsLength; k += 11) {
      const [, x, z, dx, dz, , , , , length, width] = packed.cars.slice(k, k + 11);
      bodies.push({x, z, dx, dz, length, width});
    }
    bodies.forEach((a, i) => bodies.slice(0, i).forEach(b => { if (bodyOverlap(a, b, 0) > .05) touching += .5; }));
    const cars = sim.carsAt(drivers.tick);
    waiting = Math.max(waiting, cars.filter(car => car.lane === 'turn' && car.speed < .3).length);
    for (const car of cars) { if (lanes.get(car.id) === 'turn' && car.lane === 'after') through++; lanes.set(car.id, car.lane); }
  }
  return {touching, waiting, through};
}

test('cars that queue in a turn do not touch', () => {
  for (const [degrees, length] of [[60, 15], [60, 21], [100, 17], [100, 21], [-60, 21], [-100, 17], [0, 21]]) {
    const {touching, waiting, through} = drive(degrees, 3.5, length), name = `${degrees} degrees and ${length} m`;
    assert.equal(touching, 0, `${name}: they touch for ${touching} s`);
    assert.ok(waiting && through > 10, `${name}: ${waiting} wait, ${through} get through`);
  }
});

test('the way through a turn is as much shorter than its metres as the line that is driven', () => {
  for (const [degrees, offset] of [[100, 3.5], [140, 1.75], [0, 0], [-60, 3.5]]) {
    const {lanes} = buildNetwork(street(degrees, offset, 24), {weekly: Array.from({length: 7}, () => Array(24).fill(.5))}, date, {carBubble: true});
    const old = lanes.get('before'), lane = lanes.get('turn'), exit = connectorExit(old, lane);
    const driven = (a, b) => {
      let sum = 0, last = connectorPose(old, lane, a);
      for (let m = a + .01; m <= b; m += .01) { const p = connectorPose(old, lane, m); sum += Math.hypot(p.x - last.x, p.z - last.z); last = p; }
      return sum;
    };
    for (const [a, b] of [[0, exit], [1, exit - 1]])
      assert.ok(Math.abs(Math.max(0, b - a - driven(a, b)) - turnShortcut(old, lane, a, b)) < .1, `${degrees} degrees, ${a} to ${b} m`);
    assert.equal(turnShortcut(old, lane, exit, exit + 50), 0, 'behind the turn');
    assert.ok(Math.abs(turnShortcut(old, lane, -50, 50) - turnShortcut(old, lane, -20, exit)) < 1e-6);
  }
});
