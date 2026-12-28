import test from 'node:test';
import assert from 'node:assert/strict';
import {selectBody} from '../src/transit-service.js';

// Fictional fleet: two buses, a trolleybus and a tram.
const short = {id: 'short', length: 12}, long = {id: 'long', length: 18, joint: true}, poles = {id: 'poles', length: 12, trolley: true};
const tram = {id: 'tram', length: 30, joint: true, mode: 'tram'}, fleet = [short, long, poles, tram];
const date = '2026-12-04', drawn = (models, mode, route = '7') => {
  const ids = new Set();
  for (let i = 0; i < 60; i++) ids.add(selectBody(models, [`${mode}-${i}`, route, mode], date)?.id);
  return [...ids].sort();
};

test('trams get the tram body, and buses never do', () => {
  assert.deepEqual(drawn(fleet, 'tram'), ['tram']);
  assert.deepEqual(drawn(fleet, 'bus'), ['long', 'short']);
  assert.deepEqual(drawn(fleet, 'trolleybus'), ['poles']);
});

test('a fleet without modes is drawn as before', () => {
  const models = [short, long, poles];
  assert.deepEqual(drawn(models, 'bus'), ['long', 'short']);
  assert.deepEqual(drawn(models, 'trolleybus'), ['poles']);
  assert.deepEqual(drawn(models, 'tram'), ['long', 'short'], 'a tram without a model of its own gets a bus');
  // The choice for one trip does not move either.
  assert.equal(selectBody(fleet, ['bus-1', '7', 'bus'], date), selectBody(models, ['bus-1', '7', 'bus'], date));
});

test('a body for one line belongs to that line of its mode', () => {
  const bus = {id: 'mini', length: 8, estimatedRoutes: ['7']}, old = {id: 'old', length: 14, mode: 'tram', estimatedRoutes: ['9']};
  assert.deepEqual(drawn([...fleet, bus], 'tram', '7'), ['tram'], 'not the bus of the same number');
  assert.deepEqual(drawn([...fleet, bus], 'bus', '7'), ['mini']);
  assert.deepEqual(drawn([...fleet, old], 'tram', '9'), ['old']);
  assert.deepEqual(drawn([short, old], 'tram', '7'), ['short'], 'the other lines are still drawn');
  assert.deepEqual(drawn([{...tram, heritage: true}, short], 'tram'), ['short']);
  assert.deepEqual(drawn([tram], 'bus'), [undefined]);
});
