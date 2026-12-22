// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import test from 'node:test';
import {finishesDiffer, distanceLost, gapLostAt, modelFlicker} from '../src/flicker-audit.js';

const box = (center, size, color, more = {}) => ({kind: 'box', center, size, color, yaw: 0, ...more});
const spec = (...parts) => ({target: 'house', origin: [0, 0], parts});
const wall = box([0, 1.5, 0], [6, 3, 4], '#c8b89a');

test('trim in the plane of its wall is found, with a place to look at it from', () => {
  const [row, ...rest] = modelFlicker(spec(wall, box([0, 1.5, 1.95], [2, 1, 0.1], '#8a4a3c')));
  assert.equal(rest.length, 0);
  assert.deepEqual(row.groups, [0, 1]);
  assert.ok(Math.abs(row.area - 2) < 1e-3 && row.gap < 1e-6);
  assert.ok(Math.abs(row.at[2] - 2) < 1e-6 && row.sight[2] > 0.3);
});

test('a gap below the limit is measured and a wider one passes', () => {
  const trim = out => box([0, 1.5, 2 - 0.05 + out], [2, 1, 0.1], '#8a4a3c');
  assert.ok(Math.abs(modelFlicker(spec(wall, trim(0.004)))[0].gap - 0.004) < 1e-5);
  assert.equal(modelFlicker(spec(wall, trim(0.02))).length, 0);
  assert.equal(modelFlicker(spec(wall, trim(0.02)), {gap: 0.03}).length, 1);
});

test('like finishes, touching solids and covered faces do not count', () => {
  assert.equal(modelFlicker(spec(wall, box([0, 1.5, 1.95], [2, 1, 0.1], '#c8b99b'))).length, 0);
  assert.equal(modelFlicker(spec(wall, box([6, 1.5, 0], [6, 3, 4], '#8a4a3c'))).length, 0);
  assert.equal(modelFlicker(spec(wall, box([0, 1.5, 1.95], [2, 1, 0.1], '#8a4a3c'), box([0, 1.5, 2.1], [3, 2, 0.1], '#39434a'))).length, 0);
  assert.equal(finishesDiffer('paving', '#c8b89a'), true);
});

test('the depth buffer loses a gap at the distance the gap is lost at', () => {
  assert.ok(Math.abs(gapLostAt(distanceLost(0.003, 1.5), 1.5) - 0.003) < 1e-12);
  assert.ok(gapLostAt(300, 0.5) > 0.02 && gapLostAt(300, 30) < 0.0005);
});
