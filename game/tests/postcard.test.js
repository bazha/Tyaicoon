import test from 'node:test';
import assert from 'node:assert/strict';
import {keepRadius} from '../src/postcard.js';
import {selectPostcard} from '../src/postcard-page.js';

test('the opening keeps a wide landmark whole and a tower as before', () => {
  assert.equal(keepRadius({height_m: 100}), 62);                    // a reviewed board without a footprint reach
  assert.equal(keepRadius({height_m: 10}), 14);
  assert.equal(keepRadius({height_m: 45, radius_m: 80}), 82);       // a palace: 80 m from its middle to its far corner
  assert.equal(keepRadius({height_m: 200, radius_m: 20}), 124);     // a tower keeps its neighbours
});

test('a replay link plays again after a refresh, and a shared camera opens without the opening', () => {
  const select = (query, last = 0) => selectPostcard({shots: [{}], absence_days: 14}, new URLSearchParams(query), {last, now: 1e12});
  assert.equal(select(''), 0);
  assert.equal(select('', 1e12 - 86400000), -1);
  assert.equal(select('cam=21,52,900,0,55'), -1);
  assert.equal(select('intro=3&cam=21,52,900,0,55', 1e12 - 1000), 0);
  assert.equal(select('intro=0'), -1);
});
