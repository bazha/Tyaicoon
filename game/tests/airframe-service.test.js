// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import {airframes} from '../src/airframes.js';
import {airframeGeometry} from '../src/aircraft-geometry.js';
import {WING_CLEAR_M, airframeStations, integralStairsTypes, resolveAirframe, serviceTable} from '../src/airframe-service.js';

test('every airframe has a service table entry and consistent stations', () => {
  for (const [id, frame] of Object.entries(airframes)) {
    assert.ok(Object.hasOwn(serviceTable, id), `${id} has no service table entry`);
    const st = airframeStations(id);
    // Frame: f ahead of the nose-wheel stop. The nose tip is noseGear * length ahead of it, the tail a length behind
    // the tip, and the fuselage centre noseOffset behind the stop, as flight-ground.js poses the parked aircraft.
    assert.ok(Math.abs(st.nose - frame.noseGear * frame.length) < 1e-9);
    assert.ok(Math.abs(st.tail - (st.nose - frame.length)) < 1e-9);
    assert.ok(Math.abs((st.nose + st.tail) / 2 + st.noseOffset) < 1e-9, `${id}: centre is noseOffset behind the stop`);
    assert.deepEqual(st.tow, {f: 0, l: 0});
    // Doors on the left between nose and tail, L1 ahead of the wing and ahead of the rear door.
    for (const door of [st.door1, st.door2]) assert.ok(door.l > 0 && door.f < st.nose && door.f > st.tail && door.sill > 0, id);
    assert.ok(st.door1.f > st.wing.f1, `${id}: L1 is ahead of the wing`);
    assert.ok(st.door2.f <= st.door1.f, 'the rear door is behind L1 (or is L1, on a one-door type)');
    if (st.holdAft) {
      // Right side, the forward hold ahead of the wing and the aft hold behind it, each with room for a belt loader.
      assert.ok(st.holdFwd.l < 0 && st.holdAft.l < 0);
      assert.ok(st.holdFwd.f - st.wing.f1 >= WING_CLEAR_M - 1e-9, `${id}: forward hold clear of the wing`);
      assert.ok(st.wing.f0 - st.holdAft.f >= WING_CLEAR_M - 1e-9, `${id}: aft hold clear of the wing`);
      assert.ok(st.holdAft.f > st.tail && st.holdFwd.f < st.door1.f);
    }
    if (st.gpu) assert.ok(st.gpu.l < 0 && st.gpu.f > 0 && st.gpu.f < st.nose, `${id}: ground power right of the nose`);
  }
});

test('types that carry their own stairs, and aliases', () => {
  assert.deepEqual([...integralStairsTypes].sort(), ['AT76', 'C172', 'C25C', 'CRJ9', 'DH8D', 'R44']);
  for (const id of integralStairsTypes) assert.equal(airframeStations(id).integralStairs, true);
  for (const id of ['A320', 'B738', 'E190', 'A333']) assert.equal(airframeStations(id).integralStairs, false);
  assert.equal(resolveAirframe('ATR72').type, 'AT76');
  assert.equal(resolveAirframe('a21n').type, 'A321S');
  assert.equal(resolveAirframe('XXXX').type, 'A320', 'an unknown code is an A320, like lookupAircraft');
  assert.equal(resolveAirframe(undefined).type, 'A320');
  assert.equal(resolveAirframe(airframes.E195), airframes.E195);
  assert.equal(airframeStations('C172').gpu, null);
  assert.equal(airframeStations('R44').holdAft, null);
});

test('a station is in the stand frame: ahead of the stop, left of the heading', () => {
  // flight-ground.js: centre = stop - noseOffset * (sin h, -cos h). A station (f, l) is at stop + f*(sin h, -cos h)
  // + l*(-cos h, -sin h). The A320's L1 door is 0.142 of the length behind the nose on the left.
  const st = airframeStations('A320'), h = 90 * Math.PI / 180;           // heading east
  const world = (f, l) => [f * Math.sin(h) - l * Math.cos(h), -f * Math.cos(h) - l * Math.sin(h)];
  const [x, z] = world(st.door1.f, st.door1.l);
  assert.ok(Math.abs(x - (st.nose - 0.142 * st.length)) < 1e-9, 'ahead is east');
  assert.ok(z < 0, 'left of an eastbound aircraft is north, -Z');
  const [, rz] = world(st.holdAft.f, st.holdAft.l);
  assert.ok(rz > 0, 'right is south');
});

test('the passenger doors of the table are where the paint draws the door outlines', () => {
  // aircraft-paint.js outlines the left doors at the nose fraction + 0.007 and at 0.805 + 0.023 (0.70 + 0.023, rear engines).
  for (const [id, frame] of Object.entries(airframes)) {
    if (frame.mount === 'nose' || frame.mount === 'rotor' || id === 'C25C') continue;   // no door outlines on light types
    const nose = airframeGeometry(frame, 'near').userData.nose;
    const [door1, door2] = serviceTable[id];
    assert.ok(Math.abs(door1 - (nose + 0.007)) <= 0.0015, `${id}: L1 at ${door1}, drawn at ${(nose + 0.007).toFixed(4)}`);
    assert.ok(Math.abs(door2 - ((frame.mount === 'rear' ? 0.70 : 0.805) + 0.023)) <= 0.0015, `${id}: second door`);
  }
});

test('the forward right door is opposite door 1 and carries the same sill (estimated)', () => {
  for (const id of Object.keys(airframes)) {
    const st = airframeStations(id);
    assert.equal(st.door1R.f, st.door1.f, `${id}: R1 is opposite L1`);
    assert.equal(st.door1R.l, -st.door1.l, `${id}: on the right`);
    assert.equal(st.door1R.sill, st.door1.sill);
    assert.ok(st.door1R.f < st.nose && st.door1R.f > st.wing.f1, `${id}: ahead of the wing`);
    assert.equal(st.status, 'Estimated');
  }
});
