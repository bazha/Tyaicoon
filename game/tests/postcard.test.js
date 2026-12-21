import test from 'node:test';
import assert from 'node:assert/strict';
import {keepRadius} from '../src/postcard.js';

test('the opening keeps a wide landmark whole and a tower as before', () => {
  assert.equal(keepRadius({height_m: 100}), 62);                    // a reviewed board without a footprint reach
  assert.equal(keepRadius({height_m: 10}), 14);
  assert.equal(keepRadius({height_m: 45, radius_m: 80}), 82);       // a palace: 80 m from its middle to its far corner
  assert.equal(keepRadius({height_m: 200, radius_m: 20}), 124);     // a tower keeps its neighbours
});
