import test from 'node:test';
import assert from 'node:assert/strict';
import {matchHead} from '../src/traffic-signals.js';

// A fictional foot crossing with a cycle crossing 6 m beside it, both on one controller.
const controller = {approaches: []}, other = {approaches: []};
const lane = signal => ({signal, parts: [{dx: 0, dz: -1}]});
const foot = {id: 'foot', xy: [0, 0], paths: [lane(controller)]}, cycle = {id: 'cycle', xy: [0, 6], paths: [lane(controller)]};
const head = {xy: [4, 2.1], bearing: 270, purpose: 'Pedestrian'};
const project = xy => xy;

test('a head that names its crossing is matched to it beside a cycle crossing', () => {
  assert.equal(matchHead(head, controller, [foot, cycle], project), null, 'geometry alone cannot tell the two apart');
  assert.equal(matchHead({...head, crossing: 'foot'}, controller, [cycle, foot], project).crossing, foot);
});
test('a named crossing on another controller, or outside the network, stays unmatched', () => {
  assert.equal(matchHead({...head, crossing: 'foot'}, other, [foot, cycle], project), null);
  assert.equal(matchHead({...head, crossing: 'gone'}, controller, [foot, cycle], project), null);
});
