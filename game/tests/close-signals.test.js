import test from 'node:test';
import assert from 'node:assert/strict';
import {buildNetwork} from '../src/traffic-network.js';

// Fictional: a street with a light at a crossing, and another light `gap` metres on.
const xy = (x, z) => [x / 111320, -z / 111132], date = '2026-12-04', START = 36000;
const lane = (id, from, to, s, e) => ({id, way: 1, from, to, coordinates: [xy(...s), xy(...e)], speedKph: 50, order: 0, direction: 'forward',
  highway: 'secondary', offsetM: 0});
const signal = (id, ...lanes) => ({id, kind: 'signal', controller: id, lanes, xy: xy(0, 0)});
function build(gap, signalPlans = {}) {
  const raw = {version: 1, bbox: [-.01, -.01, .01, .01], signalPlans,
    lanes: [lane('in', 1, 2, [-200, 0], [0, 0]), lane('link', 2, 3, [0, 0], [gap, 0]), lane('out', 3, 4, [gap, 0], [200, 0]),
      lane('side', 5, 3, [gap, -200], [gap, 0])],
    movements: [{from: 'in', to: 'link', turn: 'through'}, {from: 'link', to: 'out', turn: 'through'}, {from: 'side', to: 'out', turn: 'left'}],
    crossings: [], turnRestrictions: [], platforms: [], controls: [signal('a', 'in'), signal('b', 'link', 'side')]};
  return buildNetwork(raw, {weekly: Array.from({length: 7}, () => Array(24).fill(.5))}, date, {carBubble: true});
}
function greens(net) {
  const count = {in: 0, both: 0, crash: 0}, on = (id, t) => net.lamp(net.lanes.get(id), t) === 'green';
  for (let t = START; t < START + 1200; t++) {
    count.in += on('in', t);
    count.both += on('in', t) && on('link', t);
    count.crash += on('link', t) && on('side', t);
  }
  return count;
}

test('two lights too close for a car to wait between are green together', () => {
  const net = build(5), {in: first, both, crash} = greens(net);
  assert.ok(first > 100);
  assert.equal(both, first);
  assert.equal(crash, 0, 'the side street waits');
  assert.equal(net.lanes.get('in').signal, net.lanes.get('side').signal);
});

test('lights with room for a car between them, and supplied programs, stay on their own', () => {
  const apart = net => assert.notEqual(net.lanes.get('in').signal, net.lanes.get('link').signal);
  apart(build(12));
  apart(build(5, {a: {mode: 'fixed', phases: [{approach: 'in', green: 20}, {approach: 'in', green: 20}]}}));
});
