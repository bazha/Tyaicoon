// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import {createGroundPath} from '../src/flight-ground.js';
import {
  FOLLOW_LEAD_M, FOLLOW_LINGER_S, FOLLOW_WAIT_S, PEEL_SIDE_M, SAFE_GAP_M, STAND_CLEAR_M, followMeWanted, planFollowMe, sampleFollowMe
} from '../src/flight-followme.js';

const wrap = a => Math.atan2(Math.sin(a), Math.cos(a));

// A fictional L-shaped taxi path: east along z = 0 from the runway exit at x = 40 to (270, 0), a quarter circle of radius 30
// to the south, then south along x = 300 to (300, 230). The aircraft rolls out on the runway (x < 40) first.
const R = 30, A = 270, LEG2 = 200, ARC = Math.PI * R / 2, RUNWAY_END = 40;
const TOTAL = A + ARC + LEG2;
function onPath(d, o) {
  if (d <= A) { o.x = d; o.z = 0; o.heading = Math.PI / 2; }
  else if (d <= A + ARC) {
    const a = (d - A) / R;                       // angle swept, 0..pi/2
    o.x = A + R * Math.sin(a); o.z = R - R * Math.cos(a); o.heading = Math.PI / 2 + a;
  } else { o.x = A + R; o.z = R + (d - A - ARC); o.heading = Math.PI; }
}
// A fake ground path with the interface createGroundPath returns: start, end, sample(t, out). Constant speed V, a brake at the
// end; the phase is 'roll' while the aircraft is still on the runway.
function fakeGround({start = 1000, V = 8, brake = 1.6, hold = false, length = TOTAL} = {}) {
  const brakeD = V * V / (2 * brake), cruiseD = length - brakeD, tBrake = cruiseD / V, end = start + tBrake + V / brake;
  const distanceAt = t => {
    const tau = Math.max(0, t - start);
    if (tau <= tBrake) return V * tau;
    const b = Math.min(tau - tBrake, V / brake);
    return cruiseD + V * b - 0.5 * brake * b * b;
  };
  const ground = {start, end, distanceAt, sample(t, out) {
    const d = distanceAt(Math.min(Math.max(t, start), end));
    const along = Math.min(length, d);
    onPath(along, out);
    out.speed = t >= end ? 0 : t <= tBrake + start ? V : Math.max(0, V - brake * (t - start - tBrake));
    out.phase = t >= end ? 'parked' : hold && d > 100 && d < 130 ? 'hold' : d < RUNWAY_END ? 'roll' : 'taxi';
    return out;
  }};
  return ground;
}
const taxiStartOf = ground => ground.start + RUNWAY_END / 8;       // the aircraft reaches the exit at x = 40

function run(plan, from, to, step = 0.25) {
  const out = [], o = {};
  for (let t = from; t <= to; t += step) out.push({t, ...sampleFollowMe(plan, t, o)});
  return out;
}

test('followMeWanted: never by default, always, or a share decided by a hash of the flight', () => {
  assert.equal(followMeWanted(), false);
  assert.equal(followMeWanted('never', 'LH1'), false);
  assert.equal(followMeWanted('always', 'LH1'), true);
  assert.equal(followMeWanted(0, 'x'), false);
  assert.equal(followMeWanted(1, 'x'), true);
  assert.equal(followMeWanted('sometimes', 'x'), false);
  assert.equal(followMeWanted(NaN, 'x'), false);
  let hits = 0;
  for (let i = 0; i < 2000; i++) if (followMeWanted(0.3, ['ZZZZ', 'AB' + i, 20261221])) hits++;
  assert.ok(hits > 500 && hits < 700, `about 30 % of the flights, got ${hits}`);
  for (let i = 0; i < 50; i++) assert.equal(followMeWanted(0.3, ['ZZZZ', 'AB' + i]), followMeWanted(0.3, ['ZZZZ', 'AB' + i]));
  // A given flight keeps its answer as the share grows: it has a car at 0.3 only if it has one at 0.6.
  for (let i = 0; i < 200; i++) if (followMeWanted(0.3, 'F' + i)) assert.ok(followMeWanted(0.6, 'F' + i));
});

test('leads the aircraft on the same curve, waits before, steps aside, and never comes near the aircraft', () => {
  const ground = fakeGround(), taxiStart = taxiStartOf(ground), parkedAt = ground.end;
  const plan = planFollowMe({ground, taxiStart, parkedAt, seed: 3, sideStep: true});
  assert.equal(plan.active, true);
  const craft = {}, tracks = run(plan, ground.start - 120, parkedAt + FOLLOW_LINGER_S + 30);
  let minGap = Infinity, first = null, last = null, previous = null, maxAccel = 0;
  for (const c of tracks) {
    assert.ok([c.x, c.z, c.heading].every(Number.isFinite));
    assert.equal(c.beacon, c.visible, 'the beacon is on whenever the car is visible');
    if (!c.visible) { assert.equal(c.moving, false); continue; }
    first ??= c; last = c;
    ground.sample(c.t, craft);
    minGap = Math.min(minGap, Math.hypot(c.x - craft.x, c.z - craft.z));
    // Never on the runway part of the path: it joins the taxiway ahead of the aircraft's exit.
    if (Math.abs(c.z) < 1 && c.x < RUNWAY_END) assert.fail(`the car is on the runway at ${c.t}`);
    if (previous) {
      const v = Math.hypot(c.x - previous.x, c.z - previous.z) / (c.t - previous.t);
      assert.ok(v <= 9.5, `car speed ${v}`);
      if (previous.v !== undefined) maxAccel = Math.max(maxAccel, Math.abs(v - previous.v) / 0.25);
      c.v = v;
    }
    previous = c;
  }
  assert.ok(minGap >= SAFE_GAP_M, `the car never nearer than ${SAFE_GAP_M} m to the aircraft, was ${minGap.toFixed(1)}`);
  assert.ok(maxAccel < 2.5, `smooth speed, peak acceleration ${maxAccel}`);
  // Visible on the waiting spot FOLLOW_WAIT_S before it starts to move; gone FOLLOW_LINGER_S after the aircraft stops.
  assert.ok(first.t > ground.start - 120 && !first.moving, 'waits before it moves');
  const moves = tracks.find(c => c.visible && c.moving);
  assert.ok(moves.t - first.t >= FOLLOW_WAIT_S - 0.5, 'waited');
  assert.ok(moves.t < taxiStart, 'moving before the aircraft starts to taxi, to lead it from the first second');
  assert.ok(Math.abs(last.t - (parkedAt + FOLLOW_LINGER_S)) <= 0.25);
  assert.equal(sampleFollowMe(plan, parkedAt + FOLLOW_LINGER_S + 1).visible, false);
  assert.equal(sampleFollowMe(plan, ground.start - 500).visible, false);
  // While leading (before the step aside) it is on the aircraft's own path, FOLLOW_LEAD_M ahead.
  const mid = ground.start + 12, a = {}, c = sampleFollowMe(plan, mid);
  ground.sample(mid, a);
  const aheadOf = ground.distanceAt(mid) + FOLLOW_LEAD_M, p = {};
  onPath(aheadOf, p);
  assert.ok(Math.hypot(c.x - p.x, c.z - p.z) < 0.6, `on the curve ${FOLLOW_LEAD_M} m ahead, ${c.x},${c.z} vs ${p.x},${p.z}`);
  assert.ok(Math.abs(wrap(c.heading - p.heading)) < 0.05);
});

test('stops short of the stand, steps aside onto one side and stays still while the aircraft passes', () => {
  const ground = fakeGround(), taxiStart = taxiStartOf(ground);
  for (const side of [1, -1]) {
    const plan = planFollowMe({ground, taxiStart, parkedAt: ground.end, side, sideStep: true});
    const end = sampleFollowMe(plan, ground.end), stopAt = {}, craft = {};
    onPath(TOTAL - STAND_CLEAR_M, stopAt);
    assert.ok(Math.abs(Math.hypot(end.x - stopAt.x, end.z - stopAt.z) - PEEL_SIDE_M) < 0.5, 'PEEL_SIDE_M to the side of the line');
    assert.equal(end.moving, false);
    // Left of the direction of travel (south here, heading pi: left is east, +x).
    assert.equal(Math.sign(end.x - stopAt.x), side);
    let minLateral = Infinity;
    const stillFrom = ground.start + (TOTAL - STAND_CLEAR_M - FOLLOW_LEAD_M) / 8 + 8;
    for (let t = stillFrom; t <= ground.end; t += 0.25) {
      const c = sampleFollowMe(plan, t);
      assert.ok(Math.hypot(c.x - end.x, c.z - end.z) < 1e-6 && !c.moving, 'stationary at the side');
      ground.sample(t, craft);
      minLateral = Math.min(minLateral, Math.hypot(c.x - craft.x, c.z - craft.z));
    }
    assert.ok(minLateral >= PEEL_SIDE_M - 1, `the aircraft passes ${minLateral.toFixed(1)} m from the car`);
  }
  // A wide wing widens the step.
  const wide = planFollowMe({ground, taxiStart, parkedAt: ground.end, side: 1, halfSpan: 36, sideStep: true});
  const w = sampleFollowMe(wide, ground.end), s = {};
  onPath(TOTAL - STAND_CLEAR_M, s);
  assert.ok(Math.hypot(w.x - s.x, w.z - s.z) >= 44 - 0.5);
  // The seed picks the side when none is forced, and the same seed the same side.
  const sides = new Set([1, 2, 3, 4, 5, 6].map(seed => Math.sign(sampleFollowMe(planFollowMe({ground, taxiStart, parkedAt: ground.end, seed, sideStep: true}), ground.end).x - s.x)));
  assert.equal(sides.size, 2);
});

test('no car for a path that waits at a runway crossing, a path too short to lead, or no ground path', () => {
  const taxiStart = 1006;
  const held = planFollowMe({ground: fakeGround({hold: true}), taxiStart, parkedAt: 1100, sideStep: true});
  assert.equal(held.active, false);
  assert.match(held.reason, /crossing/);
  const short = fakeGround({length: 130});
  const tiny = planFollowMe({ground: short, taxiStart: short.start + 5, parkedAt: short.end, sideStep: true});
  assert.equal(tiny.active, false);
  for (const bad of [{}, {ground: null}, {ground: {start: 1, end: 2}}, {ground: fakeGround(), taxiStart: NaN, parkedAt: 5}]) {
    const plan = planFollowMe(bad);
    assert.equal(plan.active, false);
    const out = sampleFollowMe(plan, 1500);
    assert.deepEqual([out.visible, out.beacon, out.moving], [false, false, false]);
  }
  assert.equal(sampleFollowMe(null, 5).visible, false);
});

test('sampling is a pure function of time and allocates nothing after the first call', () => {
  const ground = fakeGround(), plan = planFollowMe({ground, taxiStart: taxiStartOf(ground), parkedAt: ground.end, seed: 9, sideStep: true});
  const out = {}, times = [];
  for (let t = ground.start - 60; t < ground.end + 60; t += 3.7) times.push(t);
  const snap = t => JSON.stringify(sampleFollowMe(plan, t, out));
  const forward = times.map(snap), backward = times.slice().reverse().map(snap).reverse();
  assert.deepEqual(forward, backward);
  assert.equal(sampleFollowMe(plan, times[5], out), out, 'fills the object it is given');
  const keys = Object.keys(out).sort();
  for (const t of times) sampleFollowMe(plan, t, out);
  assert.deepEqual(Object.keys(out).sort(), keys);
  assert.deepEqual(keys, ['beacon', 'heading', 'moving', 'visible', 'x', 'z']);
});

// The real createGroundPath: the same fictional L-shaped route (built in the style of flight-ground.test.js: a routed
// polyline through a network with `route()`), an arrival at 8 m/s from a runway exit at the origin.
test('with the real ground path of an arrival on a routed L-shaped taxiway', () => {
  const stand = {id: 'S1', stop: [300, 230], heading_deg: 180, elevation_m: 2};
  const movement = {direction: 'arrival', stand, exit: {node: 4}};
  const field = {nodes: [[0, 0]], elevation_m: 2};
  const air = {start: 100, end: 200, sample(t, out) { Object.assign(out, {x: 0, y: 2, z: 0, heading: Math.PI / 2, pitch: 0, bank: 0, speed: 8}); return out; }};
  const network = {route: () => ({points: [[0, 0], [300, 0], [300, 230]], length: 530})};
  const ground = createGroundPath(movement, field, network, air, 5);
  assert.ok(ground && ground.end > ground.start);
  const plan = planFollowMe({ground, taxiStart: ground.start + 2, parkedAt: ground.end, seed: 1, sideStep: true});
  assert.equal(plan.active, true);
  const craft = {}, o = {};
  let minGap = Infinity, shown = 0, moving = 0;
  for (let t = ground.start - 100; t <= ground.end + 40; t += 0.25) {
    sampleFollowMe(plan, t, o);
    assert.ok([o.x, o.z, o.heading].every(Number.isFinite));
    if (!o.visible) continue;
    shown++; if (o.moving) moving++;
    ground.sample(t, craft);
    minGap = Math.min(minGap, Math.hypot(o.x - craft.x, o.z - craft.z));
  }
  assert.ok(shown > 100 && moving > 40);
  assert.ok(minGap >= SAFE_GAP_M, `never nearer than ${SAFE_GAP_M} m, was ${minGap.toFixed(1)}`);
  // It ends beside the line, short of the stand, and out of sight after the linger.
  const end = sampleFollowMe(plan, ground.end);
  const stand2 = Math.hypot(end.x - stand.stop[0], end.z - stand.stop[1]);
  assert.ok(stand2 > STAND_CLEAR_M - 5, `stops ${stand2.toFixed(0)} m short of the stop`);
  assert.equal(sampleFollowMe(plan, ground.end + FOLLOW_LINGER_S + 1).visible, false);
});

test('no carryOn and no sideStep: no car', () => {
  const ground = fakeGround(), taxiStart = taxiStartOf(ground);
  const plan = planFollowMe({ground, taxiStart, parkedAt: ground.end});
  assert.equal(plan.active, false);
  assert.match(plan.reason, /no carry-on/);
  assert.equal(sampleFollowMe(plan, ground.start + 20).visible, false);
  // A carryOn that does not touch the path counts as not given.
  const far = planFollowMe({ground, taxiStart, parkedAt: ground.end, carryOn: [[250, 20], [400, 20]]});
  assert.equal(far.active, false);
  const farButSideStep = planFollowMe({ground, taxiStart, parkedAt: ground.end, carryOn: [[250, 20], [400, 20]], sideStep: true});
  assert.equal(farButSideStep.active, true);
  assert.equal(planFollowMe({ground, taxiStart, parkedAt: ground.end, carryOn: [[250, NaN]]}).active, false);
});

// The carry-on ending: the car follows the aircraft's curve to (250, 0), where the aircraft's path is about to bend towards
// the stand, then drives straight on along the taxiway to (420, 0) and stops.
const CARRY = [[250, 0], [330, 0], [420, 0]];
test('carry-on: hands over to the taxiway polyline, stops at its end, keeps clear of the aircraft and the stand', () => {
  const ground = fakeGround(), taxiStart = taxiStartOf(ground);
  const plan = planFollowMe({ground, taxiStart, parkedAt: ground.end, carryOn: CARRY});
  assert.equal(plan.active, true);
  const craft = {}, tracks = run(plan, ground.start - 120, ground.end + 140);
  let minGap = Infinity, minParked = Infinity, previous = null, maxAccel = 0, maxTurn = 0, onLine = 0, last = null, sideStepSeen = false;
  const parked = {};
  onPath(TOTAL, parked);
  for (const c of tracks) {
    assert.ok([c.x, c.z, c.heading].every(Number.isFinite));
    assert.equal(c.beacon, c.visible);
    if (!c.visible) continue;
    last = c;
    ground.sample(c.t, craft);
    minGap = Math.min(minGap, Math.hypot(c.x - craft.x, c.z - craft.z));
    minParked = Math.min(minParked, Math.hypot(c.x - parked.x, c.z - parked.z));
    if (Math.abs(c.z) < 1e-9 && c.x < RUNWAY_END) assert.fail('on the runway');
    if (c.x > 250 + 1e-6) {
      onLine++;
      assert.ok(Math.abs(c.z) < 0.5 && c.x <= 420 + 0.5, `on the polyline at ${c.t}: ${c.x}, ${c.z}`);
    } else if (c.x < 250 && c.z > 0.5) sideStepSeen = true;
    if (previous) {
      const v = Math.hypot(c.x - previous.x, c.z - previous.z) / (c.t - previous.t);
      assert.ok(v <= 8.2, `speed ${v}`);
      if (previous.v !== undefined) maxAccel = Math.max(maxAccel, Math.abs(v - previous.v) / 0.25);
      c.v = v;
      maxTurn = Math.max(maxTurn, Math.abs(wrap(c.heading - previous.heading)));
    }
    previous = c;
  }
  assert.ok(onLine > 100, 'it drives the polyline');
  assert.equal(sideStepSeen, false, 'it never sidesteps in this mode');
  assert.ok(minGap >= SAFE_GAP_M, `minimum gap ${minGap.toFixed(1)}`);
  assert.ok(minParked >= 100, `never within the parked aircraft's envelope, ${minParked.toFixed(1)} m from its centre`);
  assert.ok(maxAccel < 2.5, `peak acceleration ${maxAccel}`);
  assert.ok(maxTurn < 0.05, `heading continuous through the hand-over, peak step ${maxTurn}`);
  // It stops at the end of the polyline, then disappears FOLLOW_LINGER_S later.
  assert.ok(Math.hypot(last.x - 420, last.z) < 0.5 && last.moving === false);
  const stopped = tracks.find(c => c.visible && c.x > 419.5);
  assert.ok(Math.abs(last.t - stopped.t - FOLLOW_LINGER_S) < 2.5, 'linger after it stops');
  assert.equal(sampleFollowMe(plan, last.t + 1).visible, false);
  assert.equal(sampleFollowMe(plan, ground.start - 100).visible, false);
  // Heading: east on the polyline.
  assert.ok(Math.abs(wrap(sampleFollowMe(plan, last.t - 1).heading - Math.PI / 2)) < 1e-6);
});

test('carry-on: a pure function of time with no allocation on repeat sampling', () => {
  const ground = fakeGround(), plan = planFollowMe({ground, taxiStart: taxiStartOf(ground), parkedAt: ground.end, carryOn: CARRY});
  const out = {}, times = [];
  for (let t = ground.start - 60; t < ground.end + 120; t += 2.9) times.push(t);
  const snap = t => JSON.stringify(sampleFollowMe(plan, t, out));
  const forward = times.map(snap), backward = times.slice().reverse().map(snap).reverse();
  assert.deepEqual(forward, backward);
  assert.equal(sampleFollowMe(plan, times[4], out), out);
  const keys = Object.keys(out).sort();
  for (const t of times) sampleFollowMe(plan, t, out);
  assert.deepEqual(Object.keys(out).sort(), keys);
});

test('carry-on with the real ground path: hands over where the real path bends to the stand', () => {
  const stand = {id: 'S1', stop: [300, 230], heading_deg: 180, elevation_m: 2};
  const movement = {direction: 'arrival', stand, exit: {node: 4}};
  const field = {nodes: [[0, 0]], elevation_m: 2};
  const air = {start: 100, end: 200, sample(t, out) { Object.assign(out, {x: 0, y: 2, z: 0, heading: Math.PI / 2, pitch: 0, bank: 0, speed: 8}); return out; }};
  const network = {route: () => ({points: [[0, 0], [300, 0], [300, 230]], length: 530})};
  const ground = createGroundPath(movement, field, network, air, 5);
  const plan = planFollowMe({ground, taxiStart: ground.start + 2, parkedAt: ground.end, carryOn: [[286, 0], [420, 0]]});
  assert.equal(plan.active, true);
  const craft = {}, o = {};
  let minGap = Infinity, beyond = false;
  for (let t = ground.start - 100; t <= ground.end + 60; t += 0.25) {
    sampleFollowMe(plan, t, o);
    if (!o.visible) continue;
    ground.sample(t, craft);
    minGap = Math.min(minGap, Math.hypot(o.x - craft.x, o.z - craft.z));
    if (o.x > 300) { beyond = true; assert.ok(Math.abs(o.z) < 6); }
  }
  assert.ok(beyond && minGap >= SAFE_GAP_M, `gap ${minGap.toFixed(1)}`);
});
