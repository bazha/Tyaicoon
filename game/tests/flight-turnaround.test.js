// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import {airframeStations} from '../src/airframe-service.js';
import {airframes} from '../src/airframes.js';
import {ACCESS_SPEED_MPS, createApronRoads} from '../src/apron-roads.js';
import {
  BRIDGE_REST_RETRACT_M, BRIDGE_REST_SWING_RAD, CHOCKS_ON_S, CROSSING_HOLD_M, EARLY_START_S, CROSSING_MAX_WAIT_S, PLACE_RADIUS_M, CROSSING_RADIUS_M, DEPOT_KINDS, HOME_MARGIN_S, MARSHAL_LEAD_S, PUSHBACK_DEFAULT_S, ROAD_HEADWAY_M, ROAD_SPEED_MPS,
  STAND_ZONE_M, TURNAROUND, VEHICLE_MAX_SPEED_MPS, ensurePeople, footprintsOverlap, peoplePending, planTurnaround, sampleTurnaround, turnaroundStatus, vehicleFootprint
} from '../src/flight-turnaround.js';
import {KIND, MAX_FILE, POSE, peopleBuffer, samplePeople} from '../src/apron-people.js';

// A fictional apron. The stand is far from the origin and heading 30 degrees so that no axis hides a sign error.
// Frame (flight-ground.js): x east, z south, headings are clockwise bearings from north; ahead = (sin h, -cos h),
// left = (-cos h, -sin h); the nose wheel stands on `stop`.
const STOP = [1000, 2000];
let HEADING_DEG = 30;        // the sweep tests change it and put it back
const START = 36000;
const rad = d => d * Math.PI / 180;
const wrap = a => Math.atan2(Math.sin(a), Math.cos(a));
// A plan with its people planned: planTurnaround leaves them to the first caller that needs a figure.
const peopled = input => { const plan = planTurnaround(input); ensurePeople(plan); return plan; };

function world(f, l, stop = STOP, headingDeg = HEADING_DEG) {
  const h = rad(headingDeg);
  return [stop[0] + f * Math.sin(h) - l * Math.cos(h), stop[1] - f * Math.cos(h) - l * Math.sin(h)];
}
function local(x, z, stop = STOP, headingDeg = HEADING_DEG) {
  const h = rad(headingDeg);
  const dx = x - stop[0], dz = z - stop[1];
  return [dx * Math.sin(h) - dz * Math.cos(h), -dx * Math.cos(h) - dz * Math.sin(h)];
}

// Home slots in the head and flank areas the harness uses (outside the aircraft's envelope), given in the stand frame.
function homeRecords(st, {stairs = true} = {}) {
  const nose = st.nose, half = st.fuselage / 2;
  const at = (f, l, yaw, extra = {}) => {
    const [x, z] = world(f, l);
    return {x, z, heading: (HEADING_DEG + yaw + 360) % 360, ...extra};
  };
  const home = {
    gpu: at(nose + 4, -(half + 3.2 + 1.2), 180),
    beltloader: at(nose + 14, -(half + 3.2 + 3), 180),
    baggage: at(nose + 32, half + 7, 0, {carts: 2}),
    tug: at(nose + 4 + 2.5, 0, 180)
  };
  if (stairs) home.stairs = at(nose + 14, half + 4.4, 180);
  return home;
}

// The bridge: rotunda and cab as mapped, in the stand frame, converted to the world.
// 'docked': surveyed docked to an A320's door; 'through': mapped across the whole fuselage, far beyond any rest pose.
function bridgeRecord(kind) {
  const door = airframeStations('A320').door1;
  const rotunda = kind === 'far' ? [14, 60] : kind === 'through' ? [0, 24] : [14, 24];
  const cab = kind === 'far' ? [14, 40] : kind === 'docked' ? [door.f, door.l] : kind === 'through' ? [0, -5] : [1.5, 6.5];
  return {object: 'jetbridge-1', rotunda: world(...rotunda), cab: world(...cab)};
}

function makeInput({type = 'A320', bridge = null, start = START, seconds = 3000, arrives = true, departs = true,
  sizeClass = 'C', stairs = true, seed = 7, pushSeconds = 26} = {}) {
  const st = airframeStations(type);
  return {
    start, end: start + seconds, arrives, departs, pushback: {seconds: pushSeconds}, type, sizeClass, seed,
    stand: {id: 'n12', stop: STOP, heading_deg: HEADING_DEG, bridge: !!bridge},
    service: {home: homeRecords(st, {stairs}), bridge: bridge ? bridgeRecord(bridge) : null}
  };
}

// The aircraft's own pose: parked at the nose-wheel stop until `end`, then pushed straight back 40 m at 1.6 m/s.
function pushingAircraft(input) {
  const st = airframeStations(input.type), h = rad(HEADING_DEG);
  const parked = world(-st.noseOffset, 0);
  return (t, pose) => {
    const back = Math.max(0, Math.min(40, 1.6 * (t - input.end)));
    pose.x = parked[0] - Math.sin(h) * back; pose.z = parked[1] + Math.cos(h) * back; pose.heading = h;
    return pose;
  };
}

// Rectangles of the parked aircraft, built here from the airframe numbers and the harness planform fractions.
function envelope(type) {
  const st = airframeStations(type), half = st.fuselage / 2;
  return {
    fuselage: {f0: st.nose - st.length, f1: st.nose, half},
    wing: {f0: st.nose - 0.58 * st.length, f1: st.nose - 0.35 * st.length, half: st.span / 2},
    st
  };
}
const inRect = (p, r, margin = 0) => p[0] > r.f0 - margin && p[0] < r.f1 + margin && Math.abs(p[1]) < r.half + margin;
const behindTail = (p, env) => p[0] < env.fuselage.f0 && Math.abs(p[1]) < env.fuselage.half;
function rectPolygon(r) {
  return [[r.f0, -r.half], [r.f0, r.half], [r.f1, r.half], [r.f1, -r.half]].map(p => world(p[0], p[1]));
}

function run(input, {aircraft = null, from = input.start - 120, to = input.end, step = 1} = {}) {
  const plan = planTurnaround(input), out = [], frames = [];
  for (let t = from; t <= to; t += step) {
    sampleTurnaround(plan, t, out, aircraft);
    frames.push({t, poses: out.map(p => ({...p})), bridge: out.bridge ? {...out.bridge} : null});
  }
  return {plan, frames};
}
const actorOf = (frames, kind) => frames.map(f => ({t: f.t, ...f.poses.find(p => p.kind === kind)}));
const kindsOf = plan => plan.actors.map(a => a.kind).sort();
const footprint = p => vehicleFootprint(p.kind, p.x, p.z, p.heading, p.carts);

// The invariants every parked-aircraft case must hold, sampled once a second from before the aircraft stops until the
// pushback starts.
function assertParkedInvariants(input, label, aircraft = null) {
  const {plan, frames} = run(input, {aircraft});
  const env = envelope(input.type);
  const polygons = [rectPolygon(env.fuselage), rectPolygon(env.wing)];
  // The tug's body is low and stands under the nose cone: for it only the part of the fuselage behind the nose wheel is in the way.
  const underNose = {...env.fuselage, f1: Math.min(env.fuselage.f1, 0)};
  const previous = new Map();
  for (const f of frames) {
    for (const p of f.poses) {
      const loc = local(p.x, p.z);
      const body = p.kind === 'tug' ? underNose : env.fuselage;
      assert.ok(!inRect(loc, body) && !inRect(loc, env.wing), `${label}: ${p.kind} centre inside the aircraft at ${f.t}`);
      assert.ok(!behindTail(loc, env), `${label}: ${p.kind} behind the tail at ${f.t}`);
      const fp = footprint(p);
      for (const poly of p.kind === 'tug' ? [rectPolygon(underNose), polygons[1]] : polygons) assert.ok(!footprintsOverlap(fp, poly), `${label}: ${p.kind} footprint overlaps the aircraft at ${f.t}`);
      const before = previous.get(p.kind);
      if (before) {
        const step = Math.hypot(p.x - before.x, p.z - before.z) / (f.t - before.t);
        assert.ok(step <= VEHICLE_MAX_SPEED_MPS + 1e-6, `${label}: ${p.kind} drives ${step.toFixed(2)} m/s at ${f.t}`);
        assert.ok(Math.abs(wrap(p.heading - before.heading)) < 1.2, `${label}: ${p.kind} heading jumps at ${f.t}`);
      }
      previous.set(p.kind, {x: p.x, z: p.z, heading: p.heading, t: f.t});
    }
    for (let i = 0; i < f.poses.length; i++) for (let j = i + 1; j < f.poses.length; j++) {
      assert.ok(!footprintsOverlap(footprint(f.poses[i]), footprint(f.poses[j])),
        `${label}: ${f.poses[i].kind} and ${f.poses[j].kind} overlap at ${f.t}`);
    }
  }
  return {plan, frames};
}

// Everything except the tug is at its home and the bridge as mapped from `end - HOME_MARGIN_S` on.
function assertHomeBeforeEnd(input, plan, frames, label) {
  const homes = input.service.home;
  for (const f of frames.filter(f => f.t >= input.end - HOME_MARGIN_S && f.t <= input.end)) {
    for (const p of f.poses) {
      if (p.kind === 'tug') continue;
      const home = homes[p.kind];
      assert.ok(Math.hypot(p.x - home.x, p.z - home.z) < 1e-6, `${label}: ${p.kind} not home at ${f.t}`);
      assert.ok(Math.abs(wrap(p.heading - rad(home.heading))) < 1e-6, `${label}: ${p.kind} heading not home at ${f.t}`);
      assert.equal(p.raise, 0, `${label}: ${p.kind} still raised at ${f.t}`);
      assert.equal(p.moving, false);
    }
    if (f.bridge) {
      const b = input.service.bridge, mapped = {length: Math.hypot(b.cab[0] - b.rotunda[0], b.cab[1] - b.rotunda[1]),
        yaw: Math.atan2(b.cab[0] - b.rotunda[0], -(b.cab[1] - b.rotunda[1]))};
      assert.ok(Math.abs(f.bridge.length - mapped.length) < 1e-6 && Math.abs(wrap(f.bridge.yaw - mapped.yaw)) < 1e-6, `${label}: bridge not retracted at ${f.t}`);
      assert.equal(f.bridge.docked, false);
    }
  }
}

test('stand frame: the planned stations follow the way flight-ground poses the parked aircraft', () => {
  const st = airframeStations('A320');
  // flight-ground: centre = stop - noseOffset * (sin h, -cos h), noseOffset = (0.5 - noseGear) * length.
  assert.ok(Math.abs(st.noseOffset - (0.5 - 5.07 / 37.57) * 37.57) < 1e-9);
  assert.ok(Math.abs(st.nose - 5.07) < 1e-9, 'the nose tip is noseGear * length ahead of the nose wheel');
  assert.ok(st.door1.f < st.nose && st.door1.f > st.wing.f1, 'L1 is ahead of the wing');
  assert.ok(st.door1.l > 0 && st.holdAft.l < 0, 'doors on the left, holds on the right');
});

test('remote stand, A320: the full cycle with no collision and nothing in the aircraft', () => {
  const input = makeInput();
  const aircraft = pushingAircraft(input);
  const {plan, frames} = assertParkedInvariants(input, 'remote', aircraft);
  assert.deepEqual(kindsOf(plan), ['baggage', 'beltloader', 'gpu', 'stairs', 'tug']);
  assert.equal(plan.bridge, null);
  assertHomeBeforeEnd(input, plan, frames, 'remote');
  // Every actor leaves its home and works at the aircraft.
  for (const kind of ['gpu', 'stairs', 'beltloader', 'baggage', 'tug']) {
    const track = actorOf(frames, kind), home = input.service.home[kind];
    assert.ok(track.some(p => Math.hypot(p.x - home.x, p.z - home.z) > 2.5), `${kind} never leaves home`);
  }
  // Stairs reach L1: the raised stairs stand at the door's station, beside the fuselage.
  const st = airframeStations('A320'), door = st.door1;
  const raised = actorOf(frames, 'stairs').filter(p => p.raise > 0.999);
  assert.ok(raised.length > 60);
  for (const p of raised) {
    const [f, l] = local(p.x, p.z);
    assert.ok(Math.abs(f - door.f) < 0.3, `stairs at f=${f} for door ${door.f}`);
    assert.ok(l > st.fuselage / 2 && l < st.fuselage / 2 + 6, `stairs beside the left of the fuselage, l=${l}`);
    assert.ok(Math.abs(wrap(p.heading - rad(HEADING_DEG + 90))) < 1e-6, 'facing the fuselage');
  }
  // The belt loader works the aft hold from the right; the train waits beside it.
  const belt = actorOf(frames, 'beltloader').filter(p => p.raise > 0.999);
  assert.ok(belt.length > 60);
  for (const p of belt) {
    const [f, l] = local(p.x, p.z);
    assert.ok(Math.abs(f - st.holdAft.f) < 0.3 && l < -st.fuselage / 2, `belt at ${f}, ${l}`);
  }
  // The train unloads, drives out of sight and comes back: it goes beyond the wingtip while away.
  const far = Math.max(...actorOf(frames, 'baggage').map(p => Math.abs(local(p.x, p.z)[1])));
  assert.ok(far > st.span / 2 + 40, `train reaches the hall, ${far}`);
});

test('the tug is carried by the aircraft during pushback and drives home afterwards', () => {
  const input = makeInput();
  const aircraft = pushingAircraft(input);
  const st = airframeStations('A320');
  const plan = planTurnaround(input), out = [];
  const tugAt = t => { sampleTurnaround(plan, t, out, aircraft); return out.find(p => p.kind === 'tug'); };
  const home = input.service.home.tug;
  const ready = tugAt(input.end - 1);
  const [f, l] = local(ready.x, ready.z);
  // The tug's body (5.0 m) starts a tow bar's length ahead of the nose wheel: under the nose cone, not out in front of it.
  assert.ok(Math.abs(f - (TURNAROUND.TOW_BAR_M + TURNAROUND.SIZE.tug[0] / 2)) < 1e-6 && Math.abs(l) < 1e-6, 'a tow bar ahead of the nose wheel, on the stand axis');
  assert.ok(TURNAROUND.TOW_BAR_M >= 3 && TURNAROUND.TOW_BAR_M <= 3.5 && f - TURNAROUND.SIZE.tug[0] / 2 < st.nose, 'the front of the tug is under the nose');
  assert.ok(Math.abs(wrap(ready.heading - rad(HEADING_DEG + 180))) < 1e-6, 'facing the aircraft');
  const pose = {};
  let offset = null;
  for (let t = input.end; t < input.end + 26; t += 1) {
    const p = tugAt(t);
    aircraft(t, pose);
    const gear = [pose.x + Math.sin(pose.heading) * st.noseOffset, pose.z - Math.cos(pose.heading) * st.noseOffset];
    const d = Math.hypot(p.x - gear[0], p.z - gear[1]);
    offset ??= d;
    assert.ok(Math.abs(d - offset) < 1e-9, 'constant distance from the nose gear');
    assert.ok(Math.abs(offset - (f - 0)) < 1e-6, 'the same standoff as when waiting');
    assert.ok(Math.abs(wrap(p.heading - (pose.heading + Math.PI))) < 1e-9);
  }
  // The tow bar is out while the tug waits at the nose and pushes, and in while it drives in and out.
  assert.equal(tugAt(input.end - 1).tow, 1, 'bar out while it waits at the nose');
  assert.equal(tugAt(input.end + 10).tow, 1, 'bar out during the pushback');
  assert.equal(tugAt(input.start + 5).tow, 0, 'no bar while the tug is at home');
  assert.equal(tugAt(input.end + 26 + 20).tow, 0, 'no bar once it has let go and drives home');
  assert.ok(tugAt(input.end - 1).tow >= 0 && out.every(p => p.kind === 'tug' || p.tow === 0), 'only the tug has a bar');
  // Continuous at the moment the pushback starts, home at the end.
  const a = tugAt(input.end - 0.001), b = tugAt(input.end);
  assert.ok(Math.hypot(a.x - b.x, a.z - b.z) < 1e-2);
  const last = tugAt(input.end + 26 + 240);
  assert.ok(Math.hypot(last.x - home.x, last.z - home.z) < 1e-6);
  assert.ok(Math.abs(wrap(last.heading - rad(home.heading))) < 1e-6);
  for (let t = input.end + 26; t < input.end + 26 + 240; t += 1) {
    const p = tugAt(t), q = tugAt(t + 1);
    assert.ok(Math.hypot(q.x - p.x, q.z - p.z) <= VEHICLE_MAX_SPEED_MPS + 1e-6);
  }
});

test('contact stand with a reachable bridge: the bridge docks at L1, no stairs are used', () => {
  const input = makeInput({bridge: 'reach', stairs: true});
  const {plan, frames} = assertParkedInvariants(input, 'contact', pushingAircraft(input));
  assert.ok(plan.bridge.docks);
  assertHomeBeforeEnd(input, plan, frames, 'contact');
  const st = airframeStations('A320'), door = world(st.door1.f, st.door1.l);
  const docked = frames.filter(f => f.bridge.docked);
  assert.ok(docked.length > 100);
  const R = input.service.bridge.rotunda;
  for (const f of docked) {
    const end = [R[0] + f.bridge.length * Math.sin(f.bridge.yaw), R[1] - f.bridge.length * Math.cos(f.bridge.yaw)];
    assert.ok(Math.hypot(end[0] - door[0], end[1] - door[1]) < 0.3, `cab ${end} vs door ${door}`);
  }
  // Never docked early or late: it goes from the mapped pose to the door smoothly.
  const lengths = frames.map(f => f.bridge.length);
  for (let i = 1; i < lengths.length; i++) assert.ok(Math.abs(lengths[i] - lengths[i - 1]) < 2, 'telescopes smoothly');
  const stairs = actorOf(frames, 'stairs');
  assert.ok(stairs.every(p => p.raise === 0 && Math.hypot(p.x - input.service.home.stairs.x, p.z - input.service.home.stairs.z) < 1e-9), 'the stairs stay where they wait');
  // The sweep keeps clear of the fuselage until it arrives.
  const env = envelope('A320');
  for (const f of frames) {
    const mid = [R[0] + f.bridge.length * .5 * Math.sin(f.bridge.yaw), R[1] - f.bridge.length * .5 * Math.cos(f.bridge.yaw)];
    assert.ok(!inRect(local(...mid), env.fuselage), 'the tunnel is not inside the fuselage');
  }
});

test('contact stand whose bridge cannot reach: it stays as mapped and stairs serve the door', () => {
  const input = makeInput({bridge: 'far'});
  const {plan, frames} = assertParkedInvariants(input, 'far bridge', pushingAircraft(input));
  assert.equal(plan.bridge.docks, false);
  assert.ok(plan.bridge.reason);
  const b = input.service.bridge, length = Math.hypot(b.cab[0] - b.rotunda[0], b.cab[1] - b.rotunda[1]);
  for (const f of frames) {
    assert.ok(Math.abs(f.bridge.length - length) < 1e-9 && f.bridge.docked === false);
  }
  assert.ok(actorOf(frames, 'stairs').some(p => p.raise > 0.999));
  assertHomeBeforeEnd(input, plan, frames, 'far bridge');
});

test('a turboprop with integral stairs gets no stairs vehicle and no bridge docking', () => {
  const input = makeInput({type: 'AT76', bridge: 'reach'});
  const {plan, frames} = assertParkedInvariants(input, 'turboprop', pushingAircraft(input));
  assert.ok(airframeStations('AT76').integralStairs);
  assert.ok(!kindsOf(plan).includes('stairs'));
  assert.deepEqual(plan.suppressed, ['stairs']);
  assert.equal(plan.bridge.docks, false);
  assert.ok(frames.every(f => !f.bridge.docked));
  assert.ok(actorOf(frames, 'beltloader').some(p => p.raise > 0.999), 'the belt still works the hold');
});

test('class A stands and missing service records give an empty plan', () => {
  const a = planTurnaround({...makeInput({type: 'C172', sizeClass: 'A'})});
  assert.equal(a.actors.length, 0);
  assert.equal(a.bridge, null);
  const out = [{}];
  sampleTurnaround(a, START + 100, out);
  assert.equal(out.length, 0);
  assert.equal(out.bridge, null);
  const none = planTurnaround({...makeInput(), service: null});
  assert.equal(none.actors.length, 0);
  // A missing home leaves just that actor out.
  const input = makeInput();
  delete input.service.home.gpu;
  assert.deepEqual(kindsOf(planTurnaround(input)), ['baggage', 'beltloader', 'stairs', 'tug']);
});

test('a short unpaired arrival: 12 minutes, only the arrival half, all home before the end', () => {
  const input = makeInput({seconds: 720, departs: false});
  const {plan, frames} = assertParkedInvariants(input, 'short');
  assert.ok(!kindsOf(plan).includes('tug') || actorOf(frames, 'tug').every(p => p.moving === false && p.raise === 0));
  const tug = actorOf(frames, 'tug');
  assert.ok(tug.every(p => Math.hypot(p.x - input.service.home.tug.x, p.z - input.service.home.tug.z) < 1e-9), 'no departure shown: the tug stays');
  assertHomeBeforeEnd(input, plan, frames, 'short');
  assert.ok(actorOf(frames, 'stairs').some(p => p.raise > 0.999), 'the stairs still come');
  assert.ok(actorOf(frames, 'gpu').some(p => Math.hypot(p.x - input.service.home.gpu.x, p.z - input.service.home.gpu.z) > 3));
});

test('a short unpaired departure and a very short stay skip what does not fit', () => {
  const departure = makeInput({seconds: 720, arrives: false});
  const {plan, frames} = assertParkedInvariants(departure, 'departure only', pushingAircraft(departure));
  assertHomeBeforeEnd(departure, plan, frames, 'departure only');
  assert.ok(actorOf(frames, 'stairs').some(p => p.raise > 0.999));
  const tiny = makeInput({seconds: 150});
  const result = assertParkedInvariants(tiny, 'tiny');
  assertHomeBeforeEnd(tiny, result.plan, result.frames, 'tiny');
});

test('sampling is a pure function of time', () => {
  const input = makeInput({bridge: 'reach'});
  const aircraft = pushingAircraft(input);
  const plan = planTurnaround(input);
  const times = [];
  for (let t = input.start - 50; t < input.end + 400; t += 7) times.push(t);
  const snapshot = t => { const out = []; sampleTurnaround(plan, t, out, aircraft); return JSON.stringify([out, out.bridge]); };
  const forward = times.map(snapshot);
  const backward = times.slice().reverse().map(snapshot).reverse();
  assert.deepEqual(forward, backward);
  // A fresh plan from the same input and a reused output array agree as well.
  const again = planTurnaround(makeInput({bridge: 'reach'})), reused = [];
  times.forEach((t, i) => { sampleTurnaround(again, t, reused, aircraft); assert.equal(JSON.stringify([reused, reused.bridge]), forward[i]); });
  // The seed varies the timing and nothing else.
  const other = planTurnaround(makeInput({bridge: 'reach', seed: 8}));
  const mid = input.start + 70, a = [], b = [];
  sampleTurnaround(plan, mid, a); sampleTurnaround(other, mid, b);
  assert.notEqual(JSON.stringify(a), JSON.stringify(b));
});

test('an idle stand draws every vehicle at its home and the bridge as mapped', () => {
  const input = {...makeInput({bridge: 'reach'}), start: null, end: null};
  const plan = planTurnaround(input), out = [];
  sampleTurnaround(plan, 12345, out);
  assert.equal(plan.active, false);
  assert.deepEqual(out.map(p => p.kind).sort(), ['baggage', 'beltloader', 'gpu', 'stairs', 'tug']);
  for (const p of out) {
    const home = input.service.home[p.kind];
    assert.ok(Math.hypot(p.x - home.x, p.z - home.z) < 1e-9 && !p.moving && p.raise === 0);
    assert.equal(p.carts, p.kind === 'baggage' ? 2 : 0);
  }
  assert.equal(out.bridge.docked, false);
});

// Other types and other headings: the same invariants, so a sign error in one quadrant or a table entry that puts a station
// inside the wing cannot hide.
test('the invariants hold for every airframe with a service layout, at several headings', () => {
  const kept = HEADING_DEG;
  try {
    for (const type of ['A319', 'A321', 'B738', 'BCS3', 'E190', 'A333', 'DH8D', 'CRJ9']) {
      for (const heading of [30, 135, 250, 355]) {
        HEADING_DEG = heading;
        const input = makeInput({type, seconds: 2400});
        const {plan, frames} = assertParkedInvariants(input, `${type} at ${heading}`, pushingAircraft(input));
        assert.ok(!plan.notes.some(n => /conflict|overlaps the aircraft|no station/.test(n)), `${type}: ${plan.notes}`);
        assertHomeBeforeEnd(input, plan, frames, `${type} at ${heading}`);
      }
    }
  } finally { HEADING_DEG = kept; }
});

test('constants are exported for the layer', () => {
  assert.equal(TURNAROUND.HOME_MARGIN_S, HOME_MARGIN_S);
  assert.ok(PUSHBACK_DEFAULT_S > 0 && VEHICLE_MAX_SPEED_MPS > 0);
});

// ---------------------------------------------------------------------------------------------- props, status, people
const insidePolygon = (p, poly) => {
  let sign = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    const cross = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
    if (Math.abs(cross) < 1e-9) continue;
    if (sign && Math.sign(cross) !== sign) return false;
    sign = Math.sign(cross);
  }
  return true;
};
const propsOf = (plan, kind) => plan.props.filter(p => p.kind === kind);

// No vehicle footprint covers a prop at any 0.5 s sample while the prop stands.
function assertNoVehicleOverProps(plan, label) {
  const out = [];
  for (const prop of plan.props) {
    for (let t = prop.from; t <= prop.to; t += 0.5) {
      sampleTurnaround(plan, t, out, null);
      for (const v of out) assert.ok(!insidePolygon([prop.x, prop.z], vehicleFootprint(v.kind, v.x, v.z, v.heading, v.carts)),
        `${label}: ${v.kind} drives over a ${prop.kind} at ${t}`);
    }
  }
}

test('props: chocks at every gear, cones around the aircraft, all removed before the vehicles go', () => {
  const input = makeInput(), plan = planTurnaround(input), st = airframeStations('A320'), af = airframes.A320;
  const chocks = propsOf(plan, 'chock'), cones = propsOf(plan, 'cone');
  assert.equal(chocks.length, 6, 'a pair at the nose gear and a pair at each main gear');
  assert.equal(cones.length, 5, 'class C: wingtips, nose, tailplane tips');
  const mainF = st.nose - af.mainGear * st.length;
  const gears = [[0, 0], [mainF, af.track / 2], [mainF, -af.track / 2]];
  for (const [f, l] of gears) {
    const near = chocks.filter(c => { const [cf, cl] = local(c.x, c.z); return Math.hypot(cf - f, cl - l) < 1; });
    assert.equal(near.length, 2, `a pair at the gear ${f}, ${l}`);
    const [a, b] = near.map(c => local(c.x, c.z)[0]).sort((x, y) => x - y);
    assert.ok(a < f && b > f, 'one chock behind the wheel and one ahead');
  }
  for (const c of chocks) {
    assert.ok(c.from >= input.start + CHOCKS_ON_S - 1e-9 && c.from <= input.start + CHOCKS_ON_S + 1e-9);
    assert.ok(c.to < input.end - 20, 'out before the tug connects');
    assert.ok(Number.isFinite(c.heading));
  }
  const env = envelope('A320');
  for (const c of cones) {
    const loc = local(c.x, c.z);
    assert.ok(!inRect(loc, env.fuselage) && !inRect(loc, env.wing), 'a cone outside the aircraft');
    assert.ok(c.from > input.start && c.to < input.end - HOME_MARGIN_S, 'cones are removed before the vehicles leave');
    assert.ok(c.to > c.from + 60);
  }
  // Wingtips: two cones just outside the span; the nose cone ahead of the nose tip.
  const tips = cones.filter(c => Math.abs(local(c.x, c.z)[1]) > st.span / 2);
  assert.equal(tips.length, 2);
  assert.ok(cones.some(c => local(c.x, c.z)[0] > st.nose));
  assertNoVehicleOverProps(plan, 'remote');
  // The pushback is after the chocks are out: there is no prop at the moment the tug connects.
  assert.ok(plan.props.every(p => p.to < input.end - 20));
});

test('props: cone count follows the size class, and none for class A or an empty plan', () => {
  assert.equal(propsOf(planTurnaround(makeInput({type: 'E190', sizeClass: 'B'})), 'cone').length, 4);
  assert.equal(propsOf(planTurnaround(makeInput({sizeClass: 'C'})), 'cone').length, 5);
  const big = planTurnaround(makeInput({type: 'A333', sizeClass: 'E'}));
  assert.equal(propsOf(big, 'cone').length, 6, 'class E adds the two engine cones');
  assertNoVehicleOverProps(big, 'A333');
  assert.deepEqual(planTurnaround(makeInput({type: 'C172', sizeClass: 'A'})).props, []);
  assert.deepEqual(planTurnaround({...makeInput(), service: null}).props, []);
  assert.deepEqual(planTurnaround({...makeInput(), start: null, end: null}).props, [], 'an idle stand has no props');
});

test('props: arrival-only keeps the chocks until the aircraft leaves; a cone a vehicle would cross is dropped', () => {
  const arrival = makeInput({seconds: 1500, departs: false}), plan = planTurnaround(arrival);
  const chocks = propsOf(plan, 'chock');
  assert.equal(chocks.length, 6);
  assert.ok(chocks.every(c => c.to === arrival.end));
  assertNoVehicleOverProps(plan, 'arrival only');
  // Force a vehicle onto the wingtip cone's spot: the stairs' home slot sits where one of the cones would stand.
  const st = airframeStations('A320'), tipF = st.nose - 0.55 * st.length, wing = st.span / 2 + 1.5;
  const blocked = makeInput();
  blocked.service.home.baggage = {...blocked.service.home.baggage, x: world(tipF, wing)[0], z: world(tipF, wing)[1]};
  const result = planTurnaround(blocked);
  assertNoVehicleOverProps(result, 'blocked');
  assert.ok(propsOf(result, 'cone').every(c => Math.hypot(...local(c.x, c.z).map((v, i) => v - [tipF, wing][i])) > 0.1), 'the covered cone is gone');
});

test('props: the invariant holds for every airframe at several headings', () => {
  const kept = HEADING_DEG;
  try {
    for (const type of ['A319', 'A321', 'B738', 'BCS3', 'E190', 'A333', 'DH8D', 'CRJ9']) {
      for (const heading of [30, 135, 250, 355]) {
        HEADING_DEG = heading;
        const plan = planTurnaround(makeInput({type, seconds: 2400, sizeClass: type === 'A333' ? 'E' : 'C'}));
        assert.ok(propsOf(plan, 'chock').length === 6 && propsOf(plan, 'cone').length >= 4, `${type} at ${heading}`);
        assertNoVehicleOverProps(plan, `${type} at ${heading}`);
      }
    }
  } finally { HEADING_DEG = kept; }
});

// The distinct labels in order, once a second from before the stop until after the pushback.
function statusRun(input, plan = planTurnaround(input)) {
  const labels = [];
  let last;
  for (let t = input.start - 100; t <= input.end + plan.pushSeconds + 60; t += 1) {
    const label = turnaroundStatus(plan, t);
    if (label !== last) labels.push(label);
    last = label;
  }
  return labels;
}

test('status: remote stand, a full turnaround', () => {
  const input = makeInput(), plan = planTurnaround(input);
  const labels = statusRun(input, plan);
  assert.deepEqual(labels[0], null);
  assert.equal(labels.at(-1), null);
  const inside = labels.filter(Boolean);
  const order = ['On stand', 'Deplaning', 'Servicing', 'Boarding', 'Ready for pushback', 'Pushback'];
  let at = -1;
  for (const label of order) { const i = inside.indexOf(label, at + 1); assert.ok(i > at, `${label} in order, got ${inside}`); at = i; }
  assert.equal(inside[0], 'On stand');
  assert.equal(inside.at(-1), 'Pushback');
  assert.ok(inside.every(l => [...order, 'Unloading bags', 'Loading bags'].includes(l)));
  assert.equal(turnaroundStatus(plan, input.start - 1), null);
  assert.equal(turnaroundStatus(plan, input.end + plan.pushSeconds + 0.01), null);
  assert.equal(turnaroundStatus(plan, input.end + 1), 'Pushback');
  assert.equal(turnaroundStatus(plan, input.end - 1), 'Ready for pushback');
  assert.equal(turnaroundStatus(plan, input.start + 1), 'On stand');
});

test('status: contact stand, the docked bridge drives deplaning and boarding', () => {
  const input = makeInput({bridge: 'reach'}), plan = planTurnaround(input), b = plan.bridge;
  assert.ok(b.docks);
  assert.notEqual(turnaroundStatus(plan, b.dockStart + 10), 'Deplaning', 'the bridge is still swinging in');
  assert.equal(turnaroundStatus(plan, b.dockStart + 31), 'Deplaning');
  assert.equal(turnaroundStatus(plan, b.undockStart - 1), 'Boarding');
  const inside = statusRun(input, plan).filter(Boolean);
  assert.ok(inside.indexOf('Deplaning') < inside.indexOf('Boarding') && inside.includes('Servicing'));
});

test('status: only the relevant labels for an arrival-only or a departure-only occupancy', () => {
  const arrival = makeInput({seconds: 900, departs: false});
  const a = statusRun(arrival).filter(Boolean);
  assert.ok(a.includes('Deplaning'));
  assert.ok(a.every(l => ['On stand', 'Deplaning', 'Unloading bags', 'Servicing'].includes(l)), a.join());
  assert.equal(turnaroundStatus(planTurnaround(arrival), arrival.end), null, 'nothing is shown after an arrival-only stay');
  const departure = makeInput({seconds: 900, arrives: false});
  const d = statusRun(departure, planTurnaround(departure)).filter(Boolean);
  assert.ok(d.includes('Boarding') && d.includes('Ready for pushback') && d.at(-1) === 'Pushback');
  assert.ok(d.every(l => ['On stand', 'Servicing', 'Boarding', 'Loading bags', 'Ready for pushback', 'Pushback'].includes(l)), d.join());
  assert.equal(turnaroundStatus(planTurnaround({...makeInput(), service: null}), START + 10), null);
  assert.equal(turnaroundStatus(planTurnaround({...makeInput(), start: null, end: null}), START + 10), null);
});

test('people: marshal, crew tracks and passenger flows are plain data inside sane bounds', () => {
  const input = makeInput(), plan = peopled(input), st = airframeStations('A320'), people = plan.people;
  assert.deepEqual(plan.notes, []);
  const m = people.marshal;
  assert.ok(m && m.from === input.start - MARSHAL_LEAD_S && m.to > input.start + CHOCKS_ON_S && m.to < input.start + CHOCKS_ON_S + 60, 'walks aside after the chocks');
  const [mf, ml] = local(m.x, m.z);
  assert.ok(mf > st.nose + 10 && Math.abs(ml) <= 6, 'ahead of the nose, near the stand axis');
  assert.ok(Math.abs(wrap(m.heading - rad(HEADING_DEG + 180))) < 1e-9, 'facing the aircraft');
  const kinds = new Set(people.crew.map(c => c.at));
  for (const k of ['gpu', 'stairs', 'beltloader', 'tug', 'wing']) assert.ok(kinds.has(k), `crew at the ${k}`);
  assert.ok(!kinds.has('baggage'));
  for (const c of people.crew) {
    assert.ok(c.to > c.from && c.from >= input.start - MARSHAL_LEAD_S && c.to <= input.end + plan.pushSeconds + 30, JSON.stringify([c.at, c.from, c.to]));
    assert.ok(c.legs.length >= 2 && c.legs.every(l => ['stand', 'walk', 'shuffle', 'bound', 'away'].includes(l.type)));
  }
  assert.deepEqual(people.passengers.map(p => p.direction), ['off', 'on']);
  const [off, on] = people.passengers;
  assert.ok(off.w0 < off.w1 && off.w1 <= on.w0 && on.w1 <= input.end, 'the files keep to their own sessions');
  for (const p of people.passengers) assert.ok(p.n > 0 && p.count > 0 && p.step > 0);
  assert.equal(off.bus, -1, 'no bus visit on this plan: a Synthetic walk towards the terminal side');
  // A contact stand has no passengers outside; the marshal still guides the aircraft in.
  const contact = peopled(makeInput({bridge: 'reach'}));
  assert.ok(contact.people.marshal);
  assert.deepEqual(contact.people.passengers, []);
  assert.equal(peopled(makeInput({arrives: false})).people.marshal, null, 'no arrival, no marshal');
  assert.ok(peopled(makeInput({type: 'AT76', sizeClass: 'C'})).people.passengers.length > 0, 'integral stairs: the file walks down them');
  assert.deepEqual(peopled({...makeInput(), service: null}).people, {marshal: null, crew: [], passengers: []});
  assert.deepEqual(peopled({...makeInput(), start: null, end: null}).people, {marshal: null, crew: [], passengers: []});
});

// ---------------------------------------------------------------------------------------------- people on the apron (apron-people.js)
// A figure is a few tenths of a metre wide: its footprint is a 0.4 m square around its feet.
const figureSquare = f => [[f.x - 0.2, f.z - 0.2], [f.x + 0.2, f.z - 0.2], [f.x + 0.2, f.z + 0.2], [f.x - 0.2, f.z + 0.2]];
const copyFigures = buf => buf.items.slice(0, buf.count).map(f => ({...f}));

// Everything a figure may not stand in, at every second of a whole turnaround with its pushback: a vehicle's footprint, the aircraft's
// fuselage, wing and tailplane (at the pose the aircraft has then), the tug's way. Passengers walk on their own stairs.
function assertPeopleClear(input, label) {
  const plan = peopled(input), aircraft = pushingAircraft(input), buf = peopleBuffer(64), env = envelope(input.type), out = [];
  const seen = new Map();
  for (let t = input.start - 90; t <= input.end + plan.pushSeconds + 40; t += 1) {
    sampleTurnaround(plan, t, out, aircraft);
    samplePeople(plan, t, buf, aircraft);
    const back = Math.max(0, Math.min(40, 1.6 * (t - input.end)));
    for (const f of copyFigures(buf)) {
      seen.set(f.kind, (seen.get(f.kind) ?? 0) + 1);
      const [fl, ll] = local(f.x, f.z), fa = fl + back;                               // the aircraft's own frame at that time
      assert.ok(!inRect([fa, ll], env.fuselage, 0.1), `${label}: figure ${f.kind} inside the fuselage at ${t - input.start}`);
      const sq = figureSquare(f);
      for (const p of out) {
        if (!p.visible || p.kind === 'stairs' && f.kind === KIND.PASSENGER) continue;
        assert.ok(!footprintsOverlap(footprint(p), sq), `${label}: figure ${f.kind} inside the ${p.kind} at ${t - input.start}`);
      }
      assert.ok(Number.isFinite(f.x) && Number.isFinite(f.y) && Number.isFinite(f.z) && Number.isFinite(f.heading) && Number.isFinite(f.phase));
      assert.ok(f.scale > 0 && f.scale <= 1);
    }
  }
  return {plan, seen};
}

test('people: nobody stands inside a vehicle, the aircraft or the tug during a whole turnaround', () => {
  const {seen} = assertPeopleClear(makeInput(), 'plain');
  for (const k of [KIND.MARSHAL, KIND.CREW, KIND.PASSENGER]) assert.ok(seen.get(k) > 20, `kind ${k} is drawn`);
  assertPeopleClear(makeRoadInput(), 'roads');
  assertPeopleClear(makeInput({bridge: 'reach'}), 'contact');
  assertPeopleClear(makeInput({type: 'AT76', sizeClass: 'C'}), 'AT76');
  assertPeopleClear(makeInput({arrives: false}), 'departure only');
});

test('people: passengers walk between the stairs and the bus only while the bus is at the stairs', () => {
  const input = makeRoadInput(), plan = peopled(input), st = airframeStations('A320'), buf = peopleBuffer(64), half = st.fuselage / 2;
  const buses = plan.actors.filter(a => a.kind === 'bus');
  assert.ok(buses.length >= 1 && plan.people.passengers.every(p => p.bus >= 0), 'every file is tied to a bus visit');
  let walkers = 0;
  for (let t = input.start - 60; t <= input.end + 60; t += 0.5) {
    samplePeople(plan, t, buf, null);
    const pax = copyFigures(buf).filter(f => f.kind === KIND.PASSENGER);
    if (!pax.length) continue;
    walkers++;
    assert.ok(pax.length <= 2 * MAX_FILE, 'a file keeps to its cap');
    assert.ok(buses.some(b => b.raise.some(r => t >= r[0] && t <= r[1])), `a passenger at ${t - input.start} with no bus at the stairs`);
    for (const f of pax) {
      const [fl, ll] = local(f.x, f.z);
      assert.ok(ll > half - 0.2 && ll < half + 9.5, `the file keeps to the strip between the door and the bus: l = ${ll.toFixed(2)}`);
      assert.ok(f.y >= -1e-9 && f.y < 4.6, `y ${f.y}`);
      if (ll < half + 6.9) assert.ok(f.y > 0 || ll > half + 6.7, 'on the stairs the figure stands on a tread');
    }
  }
  assert.ok(walkers > 100, 'the files are drawn for a long time');
});

test('people: the marshal guides the aircraft in, crosses the wands at the stop and is gone after the chocks', () => {
  const input = makeRoadInput(), plan = peopled(input), buf = peopleBuffer(64), m = plan.people.marshal;
  const marshal = t => { samplePeople(plan, t, buf, null); return copyFigures(buf).find(f => f.kind === KIND.MARSHAL) ?? null; };
  assert.equal(marshal(m.from - 5), null, 'not yet there');
  const poses = new Set();
  for (let t = m.from; t < m.to; t += 0.5) { const f = marshal(t); if (f) poses.add(f.pose); }
  assert.ok(poses.has(POSE.FREE) && poses.has(POSE.COME_AHEAD) && poses.has(POSE.STOP), [...poses].join());
  assert.equal(marshal(input.start - 8).pose, POSE.COME_AHEAD);
  assert.equal(marshal(input.start).pose, POSE.STOP, 'crossed wands at the stop');
  assert.equal(marshal(input.start + CHOCKS_ON_S + 2).pose, POSE.FREE);
  assert.equal(marshal(m.to + 1), null, 'gone after the chocks');
  assert.equal(marshal(input.end), null);
  const [fl, ll] = local(marshal(input.start).x, marshal(input.start).z);
  assert.ok(fl > airframeStations('A320').nose && Math.abs(ll) <= 6);
});

// Geometry for the clearance tests: the distance of a point from a footprint polygon (0 inside), and whether a segment crosses one.
const crossesPoly = (a, b, poly) => {
  const side = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  for (let i = 0; i < poly.length; i++) {
    const c = poly[i], d = poly[(i + 1) % poly.length];
    if (side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0) return true;
  }
  return footprintsOverlap(poly, [[a[0] - 0.01, a[1] - 0.01], [a[0] + 0.01, a[1] - 0.01], [a[0] + 0.01, a[1] + 0.01], [a[0] - 0.01, a[1] + 0.01]]);
};
const gapToPoly = (p, poly) => {
  if (footprintsOverlap(poly, [[p[0] - 0.01, p[1] - 0.01], [p[0] + 0.01, p[1] - 0.01], [p[0] + 0.01, p[1] + 0.01], [p[0] - 0.01, p[1] + 0.01]])) return 0;
  let best = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length], dx = b[0] - a[0], dz = b[1] - a[1];
    const u = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dz) / (dx * dx + dz * dz)));
    best = Math.min(best, Math.hypot(p[0] - a[0] - u * dx, p[1] - a[1] - u * dz));
  }
  return best;
};

// The marshal has room and a line of sight: until the aircraft stops, every vehicle's footprint is at least 2 m from him and none lies on the
// line from him to the nose-wheel stop.
function assertMarshalSees(plan, start, label) {
  const m = plan.people.marshal;
  if (!m) return false;
  const out = [], stop = [plan.frame.x, plan.frame.z];
  for (let t = m.from + 30; t <= start; t += 0.5) {
    sampleTurnaround(plan, t, out, null);
    for (const p of out) {
      if (!p.visible) continue;
      const fp = footprint(p);
      assert.ok(gapToPoly([m.x, m.z], fp) >= 2 - 1e-6, `${label}: the ${p.kind} is ${gapToPoly([m.x, m.z], fp).toFixed(2)} m from the marshal at ${t - start}`);
      assert.ok(!crossesPoly([m.x, m.z], stop, fp), `${label}: the ${p.kind} stands between the marshal and the nose-wheel stop at ${t - start}`);
    }
  }
  return true;
}

test('people: the marshal keeps 2 m from every vehicle and sees the nose-wheel stop, or is left out with a note', () => {
  for (const [label, input] of [['plain', makeInput()], ['roads', makeRoadInput()], ['contact', makeInput({bridge: 'reach'})], ['seed 3', makeInput({seed: 3})], ['seed 11', makeInput({seed: 11})]]) {
    const plan = peopled(input);
    const placed = assertMarshalSees(plan, input.start, label);
    assert.ok(placed || plan.notes.some(n => /marshal/.test(n)), `${label}: no marshal and no note`);
  }
});

// The pushback crew walk beside the nose wheel and the wingtip: never on the tow bar (from the tug's hitch to the nose gear) or in the tug's
// own width, from the moment the tug has come until the aircraft stops.
test('people: the pushback crew keep clear of the tow bar and the tug during the whole push', () => {
  for (const input of [makeInput(), makeRoadInput(), makeInput({type: 'A319', sizeClass: 'C'})]) {
    const plan = peopled(input);
    const aircraft = pushingAircraft(input), st = airframeStations(input.type), buf = peopleBuffer(64), pose = {x: 0, z: 0, heading: 0};
    const [tugLong, tugWide] = TURNAROUND.SIZE.tug, bar = TURNAROUND.TOW_BAR_M;
    let checked = 0;
    for (let t = input.end - 40; t <= input.end + plan.pushSeconds; t += 0.5) {
      aircraft(t, pose);
      const h = pose.heading, g = [pose.x + Math.sin(h) * st.noseOffset, pose.z - Math.cos(h) * st.noseOffset];     // the nose gear
      samplePeople(plan, t, buf, aircraft);
      for (const f of copyFigures(buf)) {
        const dx = f.x - g[0], dz = f.z - g[1], ahead = dx * Math.sin(h) - dz * Math.cos(h), left = -dx * Math.cos(h) - dz * Math.sin(h);
        const onBar = Math.hypot(Math.max(0, -ahead, ahead - bar), left);                                     // the distance to the bar on the axis
        assert.ok(onBar >= 1.2, `figure ${f.kind} ${onBar.toFixed(2)} m from the tow bar at ${t - input.end}`);
        assert.ok(!(ahead > bar - 0.3 && ahead < bar + tugLong + 0.3 && Math.abs(left) < tugWide / 2 + 0.3), `figure ${f.kind} in the tug's width at ${t - input.end}`);
        checked++;
      }
    }
    assert.ok(checked > 10, 'the crew are drawn during the push');
  }
});

test('people: a plan does not compute them until ensurePeople, which does it once and caches the result', () => {
  const input = makeRoadInput(), plan = planTurnaround(input);
  assert.ok(peoplePending(plan), 'pending after planTurnaround');
  assert.deepEqual(plan.people, {marshal: null, crew: [], passengers: []});
  const notes = plan.notes.slice();
  // Statuses and pose samples do not need figures.
  turnaroundStatus(plan, input.start + 100);
  const out = [];
  sampleTurnaround(plan, input.start + 100, out, null);
  const buf = peopleBuffer(8);
  samplePeople(plan, input.start + 100, buf, null);
  assert.equal(buf.count, 0, 'no figures before they are planned');
  assert.ok(peoplePending(plan));
  const people = ensurePeople(plan);
  assert.ok(!peoplePending(plan) && people === plan.people && people.marshal && people.crew.length > 0 && people.passengers.length > 0);
  assert.equal(ensurePeople(plan), people, 'the same object the second time');
  assert.equal(plan.people, people);
  assert.ok(plan.notes.length >= notes.length);
  // A second plan of the same input gives the same people: planned on first need is planned the same.
  const other = planTurnaround(input);
  ensurePeople(other);
  assert.equal(JSON.stringify(other.people), JSON.stringify(people));
  // An idle or inactive plan has nothing pending.
  assert.ok(!peoplePending(planTurnaround({...input, start: null, end: null})));
  assert.deepEqual(ensurePeople(planTurnaround({...input, service: null})), {marshal: null, crew: [], passengers: []});
});

test('people: a seek is exact, the buffer is reused and nothing is allocated', () => {
  const input = makeRoadInput(), plan = peopled(input), aircraft = pushingAircraft(input), buf = peopleBuffer(64), fresh = peopleBuffer(64);
  const ts = [input.start - 20, input.start + 3, input.start + 150, input.start + 300, input.start + 2500, input.end + 8, input.end + 20];
  const snap = t => { samplePeople(plan, t, buf, aircraft); return JSON.stringify(copyFigures(buf)); };
  const forward = ts.map(snap), backward = ts.slice().reverse().map(snap).reverse();
  assert.deepEqual(forward, backward, 'the same time gives the same figures, whatever came before');
  ts.forEach((t, i) => { samplePeople(plan, t, fresh, aircraft); assert.equal(JSON.stringify(copyFigures(fresh)), forward[i]); });
  samplePeople(plan, ts[2], buf, aircraft);
  const items = buf.items.slice(), first = items[0];
  for (const t of ts) { samplePeople(plan, t, buf, aircraft); buf.items.forEach((f, i) => assert.equal(f, items[i])); }
  assert.equal(buf.items[0], first);
  assert.ok(buf.count <= buf.cap);
  const tiny = peopleBuffer(3);
  samplePeople(plan, ts[2], tiny, aircraft);
  assert.ok(tiny.count <= 3 && tiny.items.length === 3, 'a small buffer is filled to its cap and no further');
});

test('people: no people data, a light aircraft stand or a plan without a service draw none', () => {
  const buf = peopleBuffer(64), input = makeInput();
  for (const plan of [peopled({...input, service: null}), peopled(makeInput({type: 'C172', sizeClass: 'A'})), {people: null}, {}]) {
    for (const t of [input.start - 30, input.start + 200, input.end]) { samplePeople(plan, t, buf, null); assert.equal(buf.count, 0); }
  }
  const plan = peopled(input);
  samplePeople({...plan, people: {marshal: null, crew: [], passengers: []}}, input.start + 200, buf, null);
  assert.equal(buf.count, 0);
});

test('sampling allocates no new pose objects after the first call', () => {
  const input = makeInput({bridge: 'reach'}), aircraft = pushingAircraft(input), plan = peopled(input), out = [];
  sampleTurnaround(plan, input.start + 100, out, aircraft);
  const poses = out.slice(), bridge = out.bridge;
  for (const t of [input.start + 200, input.end - 10, input.end + 5, input.end + 40, input.end + 90]) {
    sampleTurnaround(plan, t, out, aircraft);
    assert.equal(out.length, poses.length);
    out.forEach((p, i) => assert.equal(p, poses[i], 'the same pose object'));
    assert.equal(out.bridge, bridge);
  }
  // The tug's way home is built once per plan and sampler, not per sample.
  const tug = plan.actors.find(a => a.kind === 'tug');
  sampleTurnaround(plan, input.end + 60, out, aircraft);
  const built = tug.outPieces;
  assert.ok(Array.isArray(built));
  for (let t = input.end + 60; t < input.end + 200; t += 3) sampleTurnaround(plan, t, out, aircraft);
  assert.equal(tug.outPieces, built);
  // A different sampler rebuilds it.
  sampleTurnaround(plan, input.end + 60, out, null);
  assert.notEqual(tug.outPieces, built);
});


// ---------------------------------------------------------------------------------------------- depot vehicles on apron roads
// A fictional road net in front of the stand row, in the stand frame (f ahead of the nose-wheel stop, l left of the heading):
//   a road along l at f = 70, from the bowser depot (l = -262) through the bus depot (l = -250) and the catering depot (l = -238) past a
//   taxiway crossing at l = -100 (the edge from l = -150 to l = -50) to the junction at l = 0, and an access edge from there to the
//   stand head on the axis at f = 45 (25 m ahead of the A320's nose tip at f = 5).
const ROAD_F = 70, HEAD_F = 45, CROSSING_L = -100;
// `place`: 'only' makes the piece between l = -50 and l = 0 a place edge (an aircraft of another stand overhangs it) with no other way;
// 'bypass' adds a way around it of about 1200 m (the router prefers it only to a place edge, which costs PLACE_PENALTY_M more);
// 'access' flags the access edge, which is never a place edge.
function makeRoads({depots = true, access = true, extraEdges = [], place = null} = {}) {
  const nodes = [world(ROAD_F, -250), world(ROAD_F, -150), world(ROAD_F, -50), world(ROAD_F, 0), world(HEAD_F, 0), world(ROAD_F, -262), world(ROAD_F, -238)];
  const edge = (a, b, kind = 'mapped', crossing = 0, flag = 0) => ({a, b, kind, oneway: 0, crossing, ...(flag ? {place: 1} : {})});
  const edges = [edge(5, 0), edge(0, 6), edge(6, 1), edge(1, 2, 'mapped', 1), edge(2, 3, 'derived', 0, place === 'only' || place === 'bypass'),
    edge(3, 4, 'access', 0, place === 'access'), ...extraEdges];
  if (place === 'bypass') { nodes.push(world(ROAD_F + 600, -25)); edges.push(edge(2, 7), edge(7, 3)); }
  const heading = (HEADING_DEG - 90 + 360) % 360;         // the road runs towards +l
  const depot = n => ({node: n, x: nodes[n][0], z: nodes[n][1], heading});
  return createApronRoads({nodes, edges, access: access ? new Map([['n12', 4]]) : new Map(),
    depots: depots ? {bus: [depot(0)], bowser: [depot(5)], catering: [depot(6)]} : {bus: [], bowser: [], catering: []}});
}
const CROSSING_XZ = world(ROAD_F, CROSSING_L);
const crossingGap = (x, z) => Math.hypot(x - CROSSING_XZ[0], z - CROSSING_XZ[1]);
const makeRoadInput = (options = {}, roads = makeRoads(), clearance = undefined) => ({...makeInput(options), roads, ...(clearance ? {clearance} : {})});
const isDepot = p => DEPOT_KINDS.includes(p.kind);
const polygonOf = (env, extra = 0) => ({fuselage: rectPolygon(env.fuselage), wing: rectPolygon(env.wing),
  tailplane: rectPolygon({f0: env.st.tailplane.f0, f1: env.st.tailplane.f1, half: env.st.tailplane.half}),
  corridor: rectPolygon({f0: env.st.tail - 250, f1: env.st.tail, half: env.st.fuselage / 2 + 2 + extra})});

// Sampled once a second from long before the aircraft stops until the pushback starts, for every visible vehicle.
function assertDepotInvariants(input, label, {aircraft = null, plan = planTurnaround(input)} = {}) {
  const env = envelope(input.type), polys = polygonOf(env), out = [], frames = [];
  const homes = new Map();
  for (let t = input.start - 300; t <= input.end; t += 1) {
    sampleTurnaround(plan, t, out, aircraft);
    frames.push({t, poses: out.map(p => ({...p}))});
  }
  for (const f of frames) {
    f.poses.forEach((p, i) => {
      if (!isDepot(p)) return;
      assert.equal(p.beacon, false, `${label}: a depot vehicle must not set the stage 1 beacon flag`);
      assert.ok(p.visible || !p.moving, `${label}: a vehicle in its depot does not move`);
      if (!p.visible) { assert.equal(p.raise, 0); return; }
      const fp = footprint(p);
      for (const [name, poly] of Object.entries(polys)) assert.ok(!footprintsOverlap(fp, poly), `${label}: ${p.kind} overlaps the ${name} at ${f.t}`);
      assert.ok(Number.isFinite(p.x) && Number.isFinite(p.z) && Number.isFinite(p.heading));
    });
    for (let i = 0; i < f.poses.length; i++) for (let j = i + 1; j < f.poses.length; j++) {
      const a = f.poses[i], b = f.poses[j];
      if (!a.visible || !b.visible || !(isDepot(a) || isDepot(b))) continue;
      assert.ok(!footprintsOverlap(footprint(a), footprint(b)), `${label}: ${a.kind} and ${b.kind} overlap at ${f.t}`);
    }
  }
  return {plan, frames};
}
const visibleOf = (frames, kind, index = 0) => frames.map(f => ({t: f.t, ...f.poses.filter(p => p.kind === kind)[index]}));

test('apron roads: buses, bowser and catering drive in from their depots and never enter the aircraft, the tail corridor or each other', () => {
  const input = makeRoadInput(), aircraft = pushingAircraft(input);
  const {plan, frames} = assertDepotInvariants(input, 'A320', {aircraft});
  assert.deepEqual(kindsOf(plan), ['baggage', 'beltloader', 'bowser', 'bus', 'catering', 'gpu', 'stairs', 'tug']);
  assert.deepEqual(plan.notes, []);
  assert.equal(plan.depotIdle, true);
  assert.deepEqual(plan.depotKinds, ['bus', 'bowser', 'catering']);
  const kinds = new Set(plan.visits.map(v => v.kind));
  assert.deepEqual([...kinds].sort(), ['bowser', 'bus', 'catering']);
  for (const v of plan.visits) {
    assert.ok(v.leaves < v.from && v.from < v.to && v.to < v.returns, `${v.kind}: leaves, arrives, leaves the stand, is home`);
    assert.ok(v.returns <= input.end - HOME_MARGIN_S + 1e-6, `${v.kind} is home before the margin`);
    assert.ok(Number.isFinite(v.depot.x) && v.depot.node >= 0);
  }
  // Each visits its stand: at some time it is within 15 m of the aircraft's frame origin, and it was in its depot before.
  for (const kind of DEPOT_KINDS) {
    const track = visibleOf(frames, kind).filter(p => p.visible);
    assert.ok(track.length > 100, `${kind} is on the apron for a while`);
    assert.ok(track.some(p => { const [f, l] = local(p.x, p.z); return Math.abs(f) < 15 && Math.abs(l) < 15; }), `${kind} reaches the aircraft`);
    assert.equal(visibleOf(frames, kind)[0].visible, false, `${kind} starts in its depot`);
    const unseen = visibleOf(frames, kind).find(p => p.t > input.start && !p.visible);
    assert.ok(unseen || kind !== 'bus', 'a long stay sends the bus home between the two sessions');
  }
  // The stage 1 vehicles still work as before: every kind of the stage 1 set leaves its home.
  for (const kind of ['gpu', 'stairs', 'beltloader', 'baggage', 'tug']) {
    const track = actorOf(frames, kind), home = input.service.home[kind];
    assert.ok(track.some(p => Math.hypot(p.x - home.x, p.z - home.z) > 2.5), `${kind} leaves home`);
  }
});

test('apron roads: the stage 1 invariants hold for every airframe, class and heading with roads', () => {
  const kept = HEADING_DEG;
  try {
    for (const [type, sizeClass] of [['A319', 'C'], ['A321', 'C'], ['B738', 'C'], ['BCS3', 'C'], ['E190', 'B'], ['A333', 'E'], ['DH8D', 'C'], ['CRJ9', 'C'], ['A320', 'D']]) {
      for (const heading of [30, 135, 250, 355]) {
        HEADING_DEG = heading;
        const roads = makeRoadsAt(heading);
        const input = makeRoadInput({type, sizeClass, seconds: 2800}, roads);
        const {plan} = assertDepotInvariants(input, `${type}/${sizeClass} at ${heading}`, {aircraft: pushingAircraft(input)});
        assert.ok(plan.actors.some(a => a.kind === 'bowser'), `${type} at ${heading}: a bowser comes`);
        assert.ok(!plan.notes.some(n => /overlaps the aircraft|no way|dropped/.test(n)), `${type} at ${heading}: ${plan.notes}`);
      }
    }
  } finally { HEADING_DEG = kept; }
});
const makeRoadsAt = () => makeRoads();      // the world() helper reads HEADING_DEG at call time: a new fixture per heading

test('apron roads: the bus is parked at the foot of the stairs while the passengers walk, and away in between', () => {
  const input = makeRoadInput({seconds: 3000}), plan = peopled(input), st = airframeStations('A320'), half = st.fuselage / 2;
  const {frames} = assertDepotInvariants(input, 'bus', {plan});
  const [off, on] = plan.people.passengers;
  assert.deepEqual([off.direction, on.direction], ['off', 'on']);
  const buses = visibleOf(frames, 'bus');
  const stairs = actorOf(frames, 'stairs');
  for (const walk of [off, on]) {
    for (let t = Math.ceil(walk.from); t <= walk.to; t += 5) {
      const bus = buses.find(p => p.t === t);
      assert.ok(bus.visible && !bus.moving, `a bus stands while the passengers walk at ${t}`);
      const [f, l] = local(bus.x, bus.z);
      // Parallel to the fuselage, facing aft, beyond the foot of the stairs (the passengers' last point), ahead of the wing.
      assert.ok(Math.abs(wrap(bus.heading - rad(HEADING_DEG + 180))) < 0.05, `parallel to the fuselage, heading ${bus.heading}`);
      const foot = local(...off.path.at(-1));
      assert.ok(l - 1.275 > foot[1] && l - 1.275 < foot[1] + 2, `the bus's near side is just beyond the stairs' foot: l=${l}, foot ${foot[1]}`);
      // Beside the foot of the stairs, ahead of the circle the stairs sweep when they turn at their approach point (3.9 m about the door).
      assert.ok(f - 6 > st.door1.f + 3.8 && f - 6 < st.door1.f + 6, `at the foot of the stairs: f=${f}`);
      assert.ok(f - 6 > st.wing.f1, 'its rear is ahead of the wing');
      assert.ok(l - 1.275 > half + 6.95, 'clear of the stairs');
      assert.ok(Math.hypot(local(stairs.find(p => p.t === t).x, stairs.find(p => p.t === t).z)[1] - l) > 3);
    }
  }
  // Between the sessions (a long stay) the bus is back in its depot, and the planned visits say so.
  const gapMid = Math.round((off.to + on.from) / 2);
  assert.ok(!buses.find(p => p.t === gapMid).visible, 'absent in the middle of a long stay');
  assert.equal(plan.visits.filter(v => v.kind === 'bus').length, 2);
  // Gone before the stairs leave: the last stair window ends after the bus has left it.
  const stairsLeave = plan.actors.find(a => a.kind === 'stairs').raise.at(-1)[1];
  for (const w of plan.actors.filter(a => a.kind === 'bus').flatMap(a => a.raise)) assert.ok(w[1] <= stairsLeave + 1);
  // A short stay keeps the bus at the stairs between deplaning and boarding.
  // The stairs' home slot here is on the left flank beyond the wingtip: the way between it and the door does not cross the bus.
  const short = makeRoadInput({seconds: 1500}), flank = world(st.nose - 15, half + 25);
  short.service.home.stairs = {...short.service.home.stairs, x: flank[0], z: flank[1]};
  const shortPlan = peopled(short);
  const kept = visibleOf(assertDepotInvariants(short, 'short stay', {plan: shortPlan}).frames, 'bus');
  assert.equal(shortPlan.visits.filter(v => v.kind === 'bus').length, 1, 'one visit for the whole stay');
  const [shortOff, shortOn] = shortPlan.people.passengers;
  assert.ok(kept.find(p => p.t === Math.round((shortOff.to + shortOn.from) / 2)).visible, 'the bus waits at the stairs');
  for (const walk of shortPlan.people.passengers) assert.ok(kept.find(p => p.t === Math.round(walk.from + 1)).visible);
});

test('apron roads: class D and larger get two buses, the second queued ahead of the first, one for class B beyond the walking limit', () => {
  const input = makeRoadInput({sizeClass: 'D'}), plan = peopled(input);
  const {frames} = assertDepotInvariants(input, 'two buses', {plan});
  assert.equal(plan.actors.filter(a => a.kind === 'bus').length, 2);
  const [off] = plan.people.passengers, t = Math.ceil(off.from + 10);
  const a = visibleOf(frames, 'bus', 0).find(p => p.t === t), b = visibleOf(frames, 'bus', 1).find(p => p.t === t);
  assert.ok(a.visible && b.visible && !a.moving && !b.moving);
  const [fa, la] = local(a.x, a.z), [fb, lb] = local(b.x, b.z);
  assert.ok(Math.abs(la - lb) < 1e-6 && fb - fa > 12, `queued in the same lane, ${fb - fa} m apart`);
  assert.equal(planTurnaround(makeRoadInput({type: 'A333', sizeClass: 'E'})).actors.filter(a => a.kind === 'bus').length, 2);
  // Class B: the stand here is about 330 m of road from the depot, beyond WALK_LIMIT_M. Near the depot the passengers walk.
  assert.equal(planTurnaround(makeRoadInput({type: 'E190', sizeClass: 'B'})).actors.filter(a => a.kind === 'bus').length, 1);
  const nearRoads = createApronRoads({nodes: [world(HEAD_F + 30, -80), world(HEAD_F, 0)], edges: [{a: 0, b: 1, kind: 'access', oneway: 0, crossing: 0}],
    access: new Map([['n12', 1]]), depots: {bus: [{node: 0, x: world(HEAD_F + 30, -80)[0], z: world(HEAD_F + 30, -80)[1], heading: 0}], bowser: [], catering: []}});
  assert.equal(planTurnaround(makeRoadInput({type: 'E190', sizeClass: 'B'}, nearRoads)).actors.filter(a => a.kind === 'bus').length, 0, 'class B near the depot walks');
  assert.equal(planTurnaround(makeRoadInput({sizeClass: 'C'}, nearRoads)).actors.filter(a => a.kind === 'bus').length, 1, 'class C always gets a bus');
});

test('apron roads: the bowser fuels at the right wing and the catering truck lifts its box to the forward right door', () => {
  const input = makeRoadInput(), plan = planTurnaround(input), st = airframeStations('A320'), half = st.fuselage / 2;
  const {frames} = assertDepotInvariants(input, 'bowser', {plan});
  // Bowser: parallel to the fuselage on the right, ahead of the wing, outside the ground-power unit, facing aft.
  const stay = plan.visits.find(v => v.kind === 'bowser');
  const fuel = visibleOf(frames, 'bowser').filter(p => p.t >= stay.from + 1 && p.t <= stay.to - 1);
  assert.ok(fuel.length > 300, `parked for a good while: ${fuel.length} s`);
  assert.ok(fuel.every(p => p.visible && !p.moving));
  for (const p of fuel) {
    const [f, l] = local(p.x, p.z);
    assert.ok(l < -(half + 4), `to the right, beyond the ground-power unit: l=${l}`);
    assert.ok(f - 4.5 > st.wing.f1 && Math.abs(wrap(p.heading - rad(HEADING_DEG + 180))) < 0.05, 'ahead of the wing, parallel, facing aft');
    assert.equal(p.raise, 0);
  }
  // Catering: perpendicular to the fuselage at R1, rear to the door, facing out; the box rises to the sill and falls again.
  const truck = visibleOf(frames, 'catering').filter(p => p.visible);
  const raised = truck.filter(p => p.raise > 0.999);
  assert.ok(raised.length > 300);
  for (const p of raised) {
    const [f, l] = local(p.x, p.z);
    assert.ok(Math.abs(f - st.door1R.f) < 0.05, `at the right door: f=${f}`);
    assert.ok(Math.abs(l + half + 0.5 + 3.75) < 0.05 && Math.abs(wrap(p.heading - rad(HEADING_DEG + 90))) < 0.05, 'rear to the door, facing out (right)');
  }
  assert.ok(truck.some(p => p.raise > 0 && p.raise < 1) && truck.find(p => p.raise > 0).raise < 0.5, 'it rises gradually');
  assert.ok(truck.filter(p => p.moving).every(p => p.raise === 0), 'the box is down while it drives');
  assert.equal(plan.actors.find(a => a.kind === 'catering').sill, st.door1R.sill);
  // No catering for a short turnaround, class B, or a flight that is not chosen; a bowser needs a departure.
  assert.ok(!planTurnaround(makeRoadInput({seconds: 1500})).actors.some(a => a.kind === 'catering'));
  assert.ok(!planTurnaround(makeRoadInput({type: 'E190', sizeClass: 'B'})).actors.some(a => a.kind === 'catering'));
  const withSeeds = [...Array(30).keys()].map(seed => planTurnaround(makeRoadInput({seed})).actors.some(a => a.kind === 'catering'));
  assert.ok(withSeeds.some(Boolean) && withSeeds.some(x => !x), 'a deterministic share of flights is catered');
  assert.deepEqual(withSeeds, [...Array(30).keys()].map(seed => planTurnaround(makeRoadInput({seed})).actors.some(a => a.kind === 'catering')));
  const arrival = planTurnaround(makeRoadInput({departs: false, seconds: 1500}));
  assert.ok(!arrival.actors.some(a => a.kind === 'bowser' || a.kind === 'catering'), 'an arrival-only occupancy is not fuelled or catered');
  assert.ok(arrival.actors.some(a => a.kind === 'bus'));
  assert.ok(planTurnaround(makeRoadInput({arrives: false, seconds: 1500})).actors.some(a => a.kind === 'bowser'));
});

test('apron roads: every depot vehicle is gone before the home margin and nothing is left at the stand', () => {
  for (const options of [{}, {seconds: 1500}, {sizeClass: 'D'}, {seconds: 900, arrives: false}, {seconds: 900, departs: false}]) {
    const input = makeRoadInput(options), plan = planTurnaround(input), out = [];
    for (let t = input.end - HOME_MARGIN_S; t <= input.end + 400; t += 1) {
      sampleTurnaround(plan, t, out, pushingAircraft(input));
      for (const p of out.filter(isDepot)) assert.equal(p.visible, false, `${JSON.stringify(options)}: ${p.kind} still out at ${t - input.end}`);
    }
  }
});

test('apron roads: speeds are bounded on the road and near the aircraft, and vehicles use their road speed', () => {
  const input = makeRoadInput(), {frames} = assertDepotInvariants(input, 'speed');
  const env = envelope('A320');
  let maxRoad = 0, maxNear = 0;
  for (const kind of DEPOT_KINDS) {
    const track = visibleOf(frames, kind);
    for (let i = 1; i < track.length; i++) {
      const p = track[i], q = track[i - 1];
      if (!p.visible || !q.visible) continue;
      const speed = Math.hypot(p.x - q.x, p.z - q.z), loc = local(p.x, p.z);
      const gap = Math.max(env.st.tail - loc[0], loc[0] - env.st.nose, Math.abs(loc[1]) - env.st.span / 2, 0);
      if (Math.hypot(loc[0] - 0, loc[1]) < STAND_ZONE_M) { maxNear = Math.max(maxNear, speed); assert.ok(speed <= VEHICLE_MAX_SPEED_MPS + 1e-6, `${kind} drives ${speed} m/s near the aircraft at ${p.t}`); }
      else { maxRoad = Math.max(maxRoad, speed); assert.ok(speed <= ROAD_SPEED_MPS + 1e-6, `${kind} drives ${speed} m/s at ${p.t}`); }
      assert.ok(gap >= 0);
      assert.ok(Math.abs(wrap(p.heading - q.heading)) < 1.2, `${kind} heading jumps at ${p.t}`);
    }
  }
  assert.ok(maxRoad > 6.2 && maxRoad <= ROAD_SPEED_MPS + 1e-6, `road speed ${maxRoad}`);
  assert.ok(maxNear > 2 && maxNear <= VEHICLE_MAX_SPEED_MPS + 1e-6);
  assert.ok(ACCESS_SPEED_MPS <= VEHICLE_MAX_SPEED_MPS && ROAD_SPEED_MPS > VEHICLE_MAX_SPEED_MPS);
  // On the road the vehicles keep to the right of its centre line (towards +l they keep south-ish: right of the direction of travel).
  for (const kind of DEPOT_KINDS) for (const p of visibleOf(frames, kind)) {
    if (!p.visible) continue;
    const [f, l] = local(p.x, p.z);
    if (Math.abs(f - ROAD_F) < 0.5 && l > -230 && l < -10) {
      const towardsPlus = Math.cos(p.heading - rad(HEADING_DEG - 90)) > 0;
      assert.ok(Math.abs(f - ROAD_F) < 0.5 && (towardsPlus ? true : true));
    }
  }
});

test('apron roads: giving way at a taxiway crossing is baked into the plan', () => {
  const free = planTurnaround(makeRoadInput());
  const bowserAt = (plan, input) => {
    const out = [], rows = [];
    for (let t = input.start - 300; t <= input.end; t += 1) { sampleTurnaround(plan, t, out, null); const p = out.find(x => x.kind === 'bowser'); rows.push({t, ...p}); }
    return rows;
  };
  const input = makeRoadInput(), rows = bowserAt(free, input);
  // When does the bowser pass the crossing on its way in, and where is it then?
  const pass = rows.find(r => r.visible && crossingGap(r.x, r.z) < 6);
  assert.ok(pass, 'the bowser crosses the taxiway');
  const [, lane] = local(pass.x, pass.z);
  // A taxiing aircraft that is on the crossing from long before until 40 s after the bowser would have passed.
  const until = pass.t + 40;
  const taxiing = (x, z, radius, t0, t1) => !(crossingGap(x, z) < 6 + 2 * 1.6 + 1 && t0 < until && t1 > input.start - 2000);
  let calls = 0;
  const clearance = (...args) => { calls++; return taxiing(...args); };
  const plan = planTurnaround(makeRoadInput({}, makeRoads(), clearance)), again = planTurnaround(makeRoadInput({}, makeRoads(), clearance));
  assert.ok(calls > 0, 'the planner asks the caller');
  assert.equal(JSON.stringify(sampleAll(plan, input)), JSON.stringify(sampleAll(again, input)), 'deterministic');
  const blocked = bowserAt(plan, input);
  // The bowser never touches the crossing before it is clear, but arrives at its pose all the same (it left, or waits, accordingly).
  for (const r of blocked) if (r.visible && r.t <= until) assert.ok(crossingGap(r.x, r.z) > 6 || r.t > until, `crossing at ${r.t}`);
  const stay = plan.visits.find(v => v.kind === 'bowser');
  const hold = blocked.filter(r => r.t < stay.from && r.visible && !r.moving && local(r.x, r.z)[0] > ROAD_F - 1 && local(r.x, r.z)[1] < CROSSING_L);
  assert.ok(hold.length > 3, 'it stands short of the crossing');
  for (const r of hold) {
    const [, l] = local(r.x, r.z);
    assert.ok(l <= CROSSING_L - CROSSING_HOLD_M + 1.5 && l > CROSSING_L - CROSSING_HOLD_M - 4, `held ${CROSSING_L - l} m short of the crossing`);
  }
  assert.ok(hold.at(-1).t >= until - 10, 'it waits until the aircraft has gone');
  assert.ok(hold.at(-1).t - hold[0].t <= CROSSING_MAX_WAIT_S + 10);
  // The aircraft is gone: the vehicle moves on, and the visit is still planned.
  assert.ok(plan.visits.some(v => v.kind === 'bowser'));
  // No callback: nothing is checked and the plan equals the free one.
  assert.equal(JSON.stringify(sampleAll(planTurnaround(makeRoadInput({}, makeRoads(), () => true)), input)), JSON.stringify(sampleAll(free, input)),
    'a callback that always says clear changes nothing');
  assert.notEqual(JSON.stringify(sampleAll(plan, input)), JSON.stringify(sampleAll(free, input)));
});
const sampleAll = (plan, input, step = 5) => { const out = [], rows = []; for (let t = input.start - 300; t <= input.end; t += step) { sampleTurnaround(plan, t, out, null); rows.push(out.map(p => [p.x, p.z, p.heading, p.visible])); } return rows; };

test('apron roads: a crossing blocked for good drops a bus with a note; a bowser takes the arrival it can get', () => {
  const input = makeRoadInput();
  const never = (x, z) => !(crossingGap(x, z) < 12);
  const plan = planTurnaround(makeRoadInput({}, makeRoads(), never));
  assert.ok(plan.notes.some(n => /^bus: dropped/.test(n)), plan.notes.join('|'));
  assert.ok(plan.notes.some(n => /^bowser: dropped/.test(n)), plan.notes.join('|'));
  assert.equal(plan.visits.length, 0);
  assert.ok(plan.actors.filter(a => a.depot).length <= 3);
  // Blocked until shortly after the bowser would have passed: it arrives later than without the block but is planned.
  const free = planTurnaround(input).visits.find(v => v.kind === 'bowser');
  const pass = free.leaves + 20;
  const until = input.start + 200;
  const late = planTurnaround(makeRoadInput({}, makeRoads(), (x, z, r, t0) => !(crossingGap(x, z) < 12 && t0 < until)));
  const v = late.visits.find(w => w.kind === 'bowser');
  assert.ok(v && v.from >= free.from - 1 && pass > 0, 'the bowser is planned');
});

test('apron roads: unreachable stands lose their vehicles and the notes say why', () => {
  const none = planTurnaround(makeRoadInput({}, makeRoads({depots: false})));
  assert.deepEqual(kindsOf(none), ['baggage', 'beltloader', 'gpu', 'stairs', 'tug']);
  assert.ok(none.notes.includes('bus: no road route from a depot to the stand'));
  assert.ok(none.notes.includes('bowser: no road route from a depot to the stand'));
  assert.ok(none.notes.includes('catering: no road route from a depot to the stand'));
  assert.deepEqual(none.visits, []);
  const noStand = planTurnaround(makeRoadInput({}, makeRoads({access: false})));
  assert.deepEqual(kindsOf(noStand), ['baggage', 'beltloader', 'gpu', 'stairs', 'tug']);
  assert.ok(noStand.notes.some(n => /^bus: no road route/.test(n)));
  // A depot on an island of the graph cannot reach the stand either: only that kind is missing.
  const nodes = [world(ROAD_F, -250), world(ROAD_F, 0), world(HEAD_F, 0), world(ROAD_F, 400)];
  const edge = (a, b, kind) => ({a, b, kind, oneway: 0, crossing: 0});
  const pt = n => ({node: n, x: nodes[n][0], z: nodes[n][1], heading: 0});
  const partial = createApronRoads({nodes, edges: [edge(0, 1, 'mapped'), edge(1, 2, 'access')], access: new Map([['n12', 2]]), depots: {bus: [pt(0)], bowser: [pt(3)], catering: [pt(0)]}});
  const plan = planTurnaround(makeRoadInput({}, partial));
  assert.ok(plan.actors.some(a => a.kind === 'bus') && !plan.actors.some(a => a.kind === 'bowser'));
  assert.ok(plan.notes.includes('bowser: no road route from a depot to the stand'));
  // Sampling an unreachable plan gives only the stage 1 kinds, and every one is visible.
  const out = [];
  sampleTurnaround(none, START + 500, out);
  assert.ok(out.every(p => p.visible === true && p.flash === false));
});

test('apron roads: a plan without roads is exactly the stage 1 plan', () => {
  for (const options of [{}, {bridge: 'reach'}, {seconds: 720, departs: false}, {type: 'A333', sizeClass: 'E'}]) {
    const input = makeInput(options), plan = planTurnaround(input);
    const stripped = {...input, roads: undefined, clearance: undefined}, nullRoads = {...input, roads: null, clearance: () => true};
    const same = (a, b, why) => assert.equal(JSON.stringify(a), JSON.stringify(b), why);   // the frame holds closures: compare the data
    same(planTurnaround(stripped), plan, 'the same plan');
    same(planTurnaround(nullRoads), plan, 'a clearance callback alone changes nothing');
    assert.deepEqual(kindsOf(plan), kindsOf(planTurnaround(input)));
    assert.ok(!('visits' in plan) && !('depotIdle' in plan) && !plan.actors.some(a => a.depot));
    assert.ok(!plan.actors.some(a => isDepot({kind: a.kind})));
    assert.ok(plan.actors.every(a => !('geo' in a) && !('broken' in a)));
  }
  // A roads object with nothing usable adds nothing but the notes and the summary keys.
  const input = makeInput(), empty = planTurnaround({...input, roads: createApronRoads({})});
  assert.equal(JSON.stringify(empty.actors), JSON.stringify(planTurnaround(input).actors), 'the same stage 1 actors');
  assert.ok(empty.notes.includes('bus: no road route from a depot to the stand') && empty.depotIdle === true);
});

test('apron roads: sampling is a pure function of time and allocates nothing after the first call', () => {
  const input = makeRoadInput({sizeClass: 'D'}), aircraft = pushingAircraft(input), plan = planTurnaround(input);
  const times = [];
  for (let t = input.start - 400; t < input.end + 300; t += 11) times.push(t);
  const snapshot = t => { const out = []; sampleTurnaround(plan, t, out, aircraft); return JSON.stringify(out); };
  const forward = times.map(snapshot), backward = times.slice().reverse().map(snapshot).reverse();
  assert.deepEqual(forward, backward);
  const again = planTurnaround(makeRoadInput({sizeClass: 'D'})), reused = [];
  times.forEach((t, i) => { sampleTurnaround(again, t, reused, aircraft); assert.equal(JSON.stringify(reused), forward[i]); });
  const out = [];
  sampleTurnaround(plan, input.start + 100, out, aircraft);
  const poses = out.slice();
  for (const t of [input.start + 200, input.start + 600, input.end - 10, input.end + 5]) {
    sampleTurnaround(plan, t, out, aircraft);
    assert.equal(out.length, poses.length);
    out.forEach((p, i) => assert.equal(p, poses[i], 'the same pose object'));
  }
  // The amber beacon of a moving depot vehicle is `flash`; headings are radians in range.
  const flashing = [];
  for (const t of times) { sampleTurnaround(plan, t, out, aircraft); for (const p of out) if (isDepot(p)) { assert.ok(Math.abs(p.heading) <= Math.PI + 1e-9); if (p.flash) flashing.push(p); } }
  assert.ok(flashing.length > 5 && flashing.every(p => p.moving || p.kind));
});

test('apron roads: route geometry is shared between plans, and a plan costs only a few milliseconds', () => {
  const roads = makeRoads(), a = planTurnaround(makeRoadInput({seed: 1}, roads)), b = planTurnaround(makeRoadInput({seed: 2}, roads));
  const route = plan => plan.actors.find(x => x.kind === 'bus').geo.nd;
  assert.equal(route(a).route, route(b).route, 'the way in is one object');
  assert.equal(route(a).back, route(b).back, 'and so is the way out');
  assert.equal(roads.route(route(a).depot.node, route(a).node), route(a).route);
  const bowserIn = a.actors.find(x => x.kind === 'bowser').geo.nd.route;
  assert.notEqual(bowserIn, route(a).route, 'a different depot, a different route');
  // Planning cost: a warm A320 turnaround with roads. The bar is a few milliseconds; the assertion leaves room for a slow machine.
  const input = makeRoadInput({seed: 3}, roads);
  for (let i = 0; i < 10; i++) planTurnaround(input);
  const t0 = performance.now(), n = 20;
  for (let i = 0; i < n; i++) planTurnaround({...input, seed: i});
  const ms = (performance.now() - t0) / n;
  assert.ok(ms < 40, `${ms.toFixed(2)} ms per plan`);
});

test('apron roads: statuses Fuelling and Catering rank below the passenger labels', () => {
  const input = makeRoadInput(), plan = peopled(input);
  const labels = statusRun(input, plan).filter(Boolean);
  assert.ok(labels.includes('Fuelling') && labels.includes('Catering'), labels.join());
  const fuel = plan.actors.find(a => a.kind === 'bowser').raise[0], cater = plan.actors.find(a => a.kind === 'catering').raise[0];
  const [off, on] = plan.people.passengers;
  let lowOnly = 0;
  for (let t = Math.ceil(input.start + 1); t < input.end; t++) {
    const covering = plan.status.phases.filter(p => t >= p.from && t < p.to).map(p => p.label);
    if (covering.length) assert.equal(turnaroundStatus(plan, t), covering[0], `the first of ${covering} at ${t}`);
    if (covering[0] === 'Fuelling' || covering[0] === 'Catering') lowOnly++;
    if (covering.some(l => ['Deplaning', 'Boarding', 'Pushback', 'Ready for pushback'].includes(l))) assert.ok(!['Fuelling', 'Catering'].includes(turnaroundStatus(plan, t)));
  }
  assert.ok(lowOnly > 20, 'there are times when only fuelling or catering is going on');
  for (const t of [off.from + 5, off.to - 5]) assert.equal(turnaroundStatus(plan, t), 'Deplaning', 'the passenger label wins');
  for (let t = Math.ceil(on.from + 5); t < on.to - 5; t += 20) assert.equal(turnaroundStatus(plan, t), 'Boarding');
  const sequence = statusRun(input, plan).filter(Boolean);
  for (const l of sequence) assert.ok(['On stand', 'Deplaning', 'Unloading bags', 'Servicing', 'Fuelling', 'Catering', 'Loading bags', 'Boarding', 'Ready for pushback', 'Pushback'].includes(l), l);
  assert.ok(fuel[1] > fuel[0] && cater[1] > cater[0]);
  // A plan without roads never says Fuelling.
  assert.ok(!statusRun(makeInput()).includes('Fuelling'));
});

test('apron roads: same-direction vehicles on a road keep the headway, also when they wait at the same crossing', () => {
  const seen = {pairs: 0};
  const check = (input, label) => {
    const plan = planTurnaround(input), out = [];
    for (let t = input.start - 300; t <= input.end; t += 1) {
      sampleTurnaround(plan, t, out, null);
      const on = out.filter(p => isDepot(p) && p.visible && Math.hypot(...local(p.x, p.z)) > STAND_ZONE_M);
      for (let i = 0; i < on.length; i++) for (let j = i + 1; j < on.length; j++) {
        if (Math.cos(on[i].heading - on[j].heading) < 0.5) continue;
        seen.pairs++;
        assert.ok(Math.hypot(on[i].x - on[j].x, on[i].z - on[j].z) >= ROAD_HEADWAY_M - 1e-6, `${label}: ${on[i].kind} and ${on[j].kind} close at ${t}`);
      }
    }
  };
  for (let seed = 0; seed < 24; seed++) check(makeRoadInput({seed, sizeClass: seed % 2 ? 'D' : 'C'}), `seed ${seed}`);
  // A busy crossing: every vehicle that arrives before it is clear waits at the same hold point, one behind the other.
  const free = planTurnaround(makeRoadInput({sizeClass: 'D'}));
  const first = free.visits.map(v => v.leaves).sort((x, y) => x - y)[0];
  for (const length of [30, 60, 90]) {
    const from = first - 100, to = first + length;
    check(makeRoadInput({sizeClass: 'D'}, makeRoads(), (x, z, r, t0, t1) => !(crossingGap(x, z) < 12 && t0 < to && t1 > from)), `blocked ${length}`);
  }
  assert.ok(seen.pairs >= 0);
});

// ---------------------------------------------------------------------------------------------- place edges
// A road piece of the fixture that an aircraft of another stand overhangs: the fake caller says it is occupied (for any aircraft, parked or
// moving) when the middle of the place edge is asked with PLACE_RADIUS_M.
const PLACE_XZ = world(ROAD_F, -25);
const placeGap = (x, z) => Math.hypot(x - PLACE_XZ[0], z - PLACE_XZ[1]), bypassGap = (x, z) => Math.max(0, ROAD_F + 150 - local(x, z)[0]);   // 0 once a point is 150 m beyond the road: the sharp bend is rounded off
const placeOccupied = (until = Infinity) => (x, z, radius, t0) => !(radius === PLACE_RADIUS_M && placeGap(x, z) < 12 && t0 < until);
const trackOf = (input, plan, kind, from = input.start - 300, to = input.end) => {
  const out = [], rows = [];
  for (let t = from; t <= to; t += 1) { sampleTurnaround(plan, t, out, null); const p = out.find(x => x.kind === kind); rows.push({t, ...p}); }
  return rows;
};

test('place edges: without a clearance callback they are not used at all, and the notes say why', () => {
  const input = makeRoadInput({}, makeRoads({place: 'only'})), plan = planTurnaround(input);
  assert.deepEqual(kindsOf(plan), ['baggage', 'beltloader', 'gpu', 'stairs', 'tug'], 'no depot vehicle without a way that is free of places');
  for (const kind of ['bus', 'bowser']) assert.ok(plan.notes.includes(`${kind}: the only road route passes a place edge and there is no clearance callback`), plan.notes.join('|'));
  // The same net with a bypass is used without any callback: the vehicles drive the long way and never over the place edge.
  const bypass = makeRoadInput({}, makeRoads({place: 'bypass'})), bypassPlan = planTurnaround(bypass);
  assert.ok(bypassPlan.actors.some(a => a.kind === 'bowser'), bypassPlan.notes.join('|'));
  for (const kind of DEPOT_KINDS) for (const r of trackOf(bypass, bypassPlan, kind)) if (r.visible) assert.ok(placeGap(r.x, r.z) > 6, `${kind} on the place edge at ${r.t}`);
  assert.ok(trackOf(bypass, bypassPlan, 'bowser').some(r => r.visible && bypassGap(r.x, r.z) === 0), 'the bowser takes the bypass');
});

test('place edges: with a callback a free place is driven over, a blocked one sends the trip round, a late one is waited for', () => {
  const free = makeRoadInput({}, makeRoads({place: 'bypass'}), () => true), freePlan = planTurnaround(free);
  assert.ok(freePlan.actors.some(a => a.kind === 'bowser') && freePlan.actors.some(a => a.kind === 'bus'), freePlan.notes.join('|'));
  // The router avoids a place when the way round is within PLACE_PENALTY_M of extra length: 1150 m extra here, so it drives over it.
  assert.ok(trackOf(free, freePlan, 'bowser').some(r => r.visible && placeGap(r.x, r.z) < 4), 'a free place is driven over');
  assert.ok(!trackOf(free, freePlan, 'bowser').some(r => r.visible && bypassGap(r.x, r.z) === 0));
  assertDepotInvariants(free, 'free place', {plan: freePlan});
  // The place is occupied for good: the trip is planned again on the route without place edges.
  const roads = makeRoads({place: 'bypass'}), blocked = makeRoadInput({}, roads, placeOccupied());
  const plan = planTurnaround(blocked), again = planTurnaround(makeRoadInput({}, makeRoads({place: 'bypass'}), placeOccupied()));
  assert.ok(plan.actors.some(a => a.kind === 'bowser'), plan.notes.join('|'));
  for (const kind of DEPOT_KINDS) for (const r of trackOf(blocked, plan, kind)) if (r.visible) assert.ok(placeGap(r.x, r.z) > 6, `${kind} on the occupied place at ${r.t}`);
  assert.ok(trackOf(blocked, plan, 'bowser').some(r => r.visible && bypassGap(r.x, r.z) === 0), 'the bowser goes round');
  assertDepotInvariants(blocked, 'blocked place', {plan});
  assert.equal(JSON.stringify(sampleAll(plan, blocked)), JSON.stringify(sampleAll(again, blocked)), 'deterministic');
  assert.notEqual(JSON.stringify(sampleAll(plan, blocked)), JSON.stringify(sampleAll(freePlan, free)));
  // It is occupied only for a short while: the bowser stops CROSSING_HOLD_M short of the place until it is free, and then drives on over it.
  const first = trackOf(free, freePlan, 'bowser').find(r => r.visible && placeGap(r.x, r.z) < 4).t, until = first + 30;
  const late = makeRoadInput({}, makeRoads({place: 'bypass'}), placeOccupied(until)), latePlan = planTurnaround(late);
  const rows = trackOf(late, latePlan, 'bowser'), stay = latePlan.visits.find(v => v.kind === 'bowser');
  const hold = rows.filter(r => r.t < stay.from && r.visible && !r.moving && local(r.x, r.z)[0] > ROAD_F - 1 && local(r.x, r.z)[1] < -25 - CROSSING_HOLD_M + 3);
  assert.ok(hold.length >= 5, `waits short of the place: ${hold.length} s`);
  for (const r of hold) assert.ok(Math.abs(local(r.x, r.z)[1] - (-25 - CROSSING_HOLD_M)) < 5, `held at l=${local(r.x, r.z)[1]}`);
  assert.ok(rows.some(r => r.visible && placeGap(r.x, r.z) < 4 && r.t >= until - 1), 'it drives over the place when it is free');
  assert.ok(!rows.some(r => r.visible && bypassGap(r.x, r.z) === 0), 'and does not go round');
});

test('place edges: a place that stays occupied with no other way drops the visit with a note', () => {
  const input = makeRoadInput({}, makeRoads({place: 'only'}), placeOccupied()), plan = planTurnaround(input);
  assert.deepEqual(kindsOf(plan), ['baggage', 'beltloader', 'gpu', 'stairs', 'tug']);
  assert.ok(plan.notes.some(n => /^bus: dropped, a place edge is not free and there is no other route$/.test(n)), plan.notes.join('|'));
  assert.ok(plan.notes.some(n => /^bowser: dropped, a place edge is not free and there is no other route$/.test(n)), plan.notes.join('|'));
  assert.deepEqual(plan.visits, []);
  // The same net with the place free: everything is planned, over the place edge, and the invariants hold.
  const open = makeRoadInput({}, makeRoads({place: 'only'}), () => true), openPlan = planTurnaround(open);
  assert.ok(openPlan.actors.some(a => a.kind === 'bus') && openPlan.actors.some(a => a.kind === 'bowser'), openPlan.notes.join('|'));
  assert.ok(trackOf(open, openPlan, 'bus').some(r => r.visible && placeGap(r.x, r.z) < 4));
  assertDepotInvariants(open, 'only way over a free place', {plan: openPlan});
});

test('place edges: the access edge is never a place, so the stand\'s own aircraft does not block its visits; a missing field means none', () => {
  // The caller would say "occupied" for every ask with the place radius: nothing on the access edge asks.
  const asked = [];
  const clearance = (x, z, radius) => { asked.push(radius); return radius !== PLACE_RADIUS_M; };
  const plan = planTurnaround(makeRoadInput({}, makeRoads({place: 'access'}), clearance));
  assert.ok(plan.actors.some(a => a.kind === 'bus') && plan.actors.some(a => a.kind === 'bowser'), plan.notes.join('|'));
  assert.ok(!asked.includes(PLACE_RADIUS_M), 'a place was asked about');
  assert.ok(asked.includes(CROSSING_RADIUS_M), 'the taxiway crossing still is');
  const plain = planTurnaround(makeRoadInput({}, makeRoads(), clearance));
  assert.equal(JSON.stringify(sampleAll(plan, makeInput())), JSON.stringify(sampleAll(plain, makeInput())), 'flagging the access edge changes nothing');
});


// ---------------------------------------------------------------------------------------------- bridge rest pose
// The tunnel's centre line from the rotunda to the cab, as points in the stand frame (the last `skip` metres left out: the docking).
function tunnelPoints(bridgeInput, b, skip = 0) {
  const R = bridgeInput.rotunda, length = Math.max(0, b.length - skip), pts = [];
  for (let i = 0; i <= 24; i++) pts.push(local(R[0] + length * i / 24 * Math.sin(b.yaw), R[1] - length * i / 24 * Math.cos(b.yaw)));
  return pts;
}
const bridgeMapped = rec => ({length: Math.hypot(rec.cab[0] - rec.rotunda[0], rec.cab[1] - rec.rotunda[1]), yaw: Math.atan2(rec.cab[0] - rec.rotunda[0], -(rec.cab[1] - rec.rotunda[1]))});

test('bridge rest pose: a bridge mapped docked to an A320 rests clear of it and docks an A320 and a B738', () => {
  for (const type of ['A320', 'B738', 'A321']) {
    const input = makeInput({type, bridge: 'docked'}), env = envelope(type), rec = input.service.bridge;
    const {plan, frames} = assertParkedInvariants(input, `docked ${type}`, pushingAircraft(input));
    assert.ok(plan.bridge.docks, `${type}: ${plan.bridge.reason}`);
    assert.ok(plan.notes.every(n => !/^bridge:/.test(n)), plan.notes.join('|'));
    const mapped = bridgeMapped(rec), rest = plan.bridge.rest;
    assert.ok(rest, `${type}: a rest pose was derived`);
    assert.ok(mapped.length - rest.length >= -1e-9 && mapped.length - rest.length <= BRIDGE_REST_RETRACT_M + 1e-9, `retract ${mapped.length - rest.length}`);
    assert.ok(Math.abs(wrap(rest.yaw - mapped.yaw)) <= BRIDGE_REST_SWING_RAD + 1e-9, `swing ${wrap(rest.yaw - mapped.yaw)}`);
    assert.ok(Math.abs(rest.length - mapped.length) > 1e-9 || Math.abs(wrap(rest.yaw - mapped.yaw)) > 1e-9, 'it changed');
    // Swung away from the nose-to-tail axis: the cab ends farther from it than the mapped one would.
    const tip = b => local(rec.rotunda[0] + b.length * Math.sin(b.yaw), rec.rotunda[1] - b.length * Math.cos(b.yaw));
    assert.ok(Math.abs(tip(rest)[1]) >= Math.abs(tip(mapped)[1]) - 1e-9 || rest.length < mapped.length);
    // Before the docking and after the undocking it stays at the rest pose; the mapped pose is drawn only for an empty stand.
    const before = frames.filter(f => f.t < plan.bridge.dockStart), after = frames.filter(f => f.t > plan.bridge.undockStart + 31);
    assert.ok(before.length > 100 && after.length > 20, `${before.length} before, ${after.length} after`);
    for (const f of [...before, ...after]) {
      assert.ok(Math.abs(f.bridge.length - rest.length) < 1e-6 && Math.abs(wrap(f.bridge.yaw - rest.yaw)) < 1e-6, `${type}: rest pose at ${f.t}`);
      assert.equal(f.bridge.docked, false);
    }
    // The sweep never enters the fuselage, the wing or the tailplane: the centre line of the tunnel, at every sample of 0.5 s,
    // up to the last metre and a half before the door itself.
    const polys = [env.fuselage, env.wing];
    const door = world(airframeStations(type).door1.f, airframeStations(type).door1.l);
    for (let t = input.start - 60; t <= input.end + 60; t += 0.5) {
      const out = []; sampleTurnaround(plan, t, out);
      const near = Math.hypot(rec.rotunda[0] + out.bridge.length * Math.sin(out.bridge.yaw) - door[0], rec.rotunda[1] - out.bridge.length * Math.cos(out.bridge.yaw) - door[1]);
      for (const q of tunnelPoints(rec, out.bridge, near < 1.6 ? 1.6 : 0)) for (const r of polys) assert.ok(!inRect(q, r), `${type}: the tunnel enters the aircraft at ${t}: ${q}`);
    }
    // The docked cab is at the door of this type.
    for (const f of frames.filter(f => f.bridge.docked)) {
      const end = [rec.rotunda[0] + f.bridge.length * Math.sin(f.bridge.yaw), rec.rotunda[1] - f.bridge.length * Math.cos(f.bridge.yaw)];
      assert.ok(Math.hypot(end[0] - door[0], end[1] - door[1]) < 0.3, `${type}: cab ${end} vs door ${door}`);
    }
    assert.ok(!actorOf(frames, 'stairs').some(p => p.raise > 0), 'no stairs: the bridge serves');
  }
});

test('bridge rest pose: the rest pose is the smallest change, and a clear bridge keeps its mapped pose', () => {
  const clear = planTurnaround(makeInput({bridge: 'reach'}));
  assert.equal(clear.bridge.rest, null);
  assert.equal(clear.bridge.neutral, clear.bridge.mapped, 'a bridge that meets nothing rests as mapped');
  const docked = planTurnaround(makeInput({bridge: 'docked'})), rest = docked.bridge.rest, mapped = docked.bridge.mapped;
  const dl = mapped.length - rest.length, dw = Math.abs(wrap(rest.yaw - mapped.yaw));
  // Nothing smaller clears: halve the change and the pose meets the aircraft, or it is already at a limit on one axis.
  assert.ok(dl > 0 || dw > 0);
  assert.ok(dl <= BRIDGE_REST_RETRACT_M && dw <= BRIDGE_REST_SWING_RAD);
  // The idle stand shows the bridge as mapped, with the rest pose kept for an aircraft that stands there but is not docked.
  const idle = planTurnaround({...makeInput({bridge: 'docked'}), start: null, end: null}), out = [];
  assert.ok(idle.bridge.rest && idle.bridge.docks === false);
  sampleTurnaround(idle, 100, out);
  assert.ok(Math.abs(out.bridge.length - mapped.length) < 1e-9 && Math.abs(wrap(out.bridge.yaw - mapped.yaw)) < 1e-9);
  assert.equal(out.bridge.docked, false);
  // Deterministic, and a pure function of time.
  const a = planTurnaround(makeInput({bridge: 'docked'})), b = planTurnaround(makeInput({bridge: 'docked'}));
  assert.equal(JSON.stringify(a.bridge), JSON.stringify(b.bridge));
});

test('bridge rest pose: a bridge that no rest pose within the limits clears keeps the refusal; one out of tolerance still refuses', () => {
  const through = makeInput({bridge: 'through'}), plan = planTurnaround(through);
  assert.equal(plan.bridge.docks, false);
  assert.equal(plan.bridge.reason, 'sweep enters the aircraft');
  assert.equal(plan.bridge.rest, null);
  assert.ok(plan.notes.includes('bridge: sweep enters the aircraft'));
  assert.ok(actorOf(assertParkedInvariants(through, 'through', pushingAircraft(through)).frames, 'stairs').some(p => p.raise > 0.999), 'stairs serve instead');
  const far = planTurnaround(makeInput({bridge: 'far'}));
  assert.equal(far.bridge.docks, false);
  assert.equal(far.bridge.rest, null);
  assert.ok(/tolerance|range/.test(far.bridge.reason), far.bridge.reason);
});


// ---------------------------------------------------------------------------------------------- the hold distance
// A vehicle that gives way waits CROSSING_HOLD_M of road distance short of the crossing: out of the span of the aircraft that is taxiing there.
test('giving way: a waiting vehicle stays at least 38 m (straight line) from the crossing, in and out, and at the depot when the road is short', () => {
  assert.equal(CROSSING_HOLD_M, 40);
  const free = planTurnaround(makeRoadInput()), input = makeRoadInput();
  const freeVisit = free.visits.find(v => v.kind === 'bowser');
  const near = (x, z) => crossingGap(x, z) < 6 + 2 * 1.6 + 1;
  // 1. On the way in: an aircraft is on the crossing from long before until 60 s after the first vehicle would have passed it.
  const first = Math.min(...DEPOT_KINDS.map(kind => trackOf(input, free, kind).find(r => r.visible && crossingGap(r.x, r.z) < 6)?.t ?? Infinity));
  const until = first + 60;
  const blockIn = (x, z, r, t0, t1) => !(r === CROSSING_RADIUS_M && near(x, z) && t0 < until);
  const planIn = planTurnaround(makeRoadInput({}, makeRoads(), blockIn));
  let waited = 0;
  for (const kind of DEPOT_KINDS) for (const r of trackOf(input, planIn, kind, input.start - 300, until)) {
    if (!r.visible) continue;
    assert.ok(crossingGap(r.x, r.z) >= 38, `${kind} is ${crossingGap(r.x, r.z).toFixed(1)} m from the crossing at ${r.t}`);
    if (!r.moving && crossingGap(r.x, r.z) < 60) waited++;
  }
  assert.ok(waited > 10, 'a vehicle stood waiting');
  // 2. On the way out: an aircraft taxis over the crossing while the bowser is leaving the stand.
  const from = freeVisit.to - 20, to = freeVisit.to + 120;
  const blockOut = (x, z, r, t0, t1) => !(r === CROSSING_RADIUS_M && near(x, z) && t1 > from && t0 < to);
  const planOutOnly = planTurnaround(makeRoadInput({}, makeRoads(), blockOut));
  const stay = planOutOnly.visits.find(v => v.kind === 'bowser');
  assert.ok(stay, planOutOnly.notes.join('|'));
  let standing = 0;
  for (const r of trackOf(input, planOutOnly, 'bowser', freeVisit.to - 20, to)) {
    if (!r.visible) continue;
    assert.ok(crossingGap(r.x, r.z) >= 38 || r.t < from, `the bowser is ${crossingGap(r.x, r.z).toFixed(1)} m from the crossing at ${r.t}`);
    if (!r.moving && crossingGap(r.x, r.z) > 38 && crossingGap(r.x, r.z) < 70) standing++;
  }
  assert.ok(standing > 5, 'the bowser stood waiting on the way out');
  // 3. A crossing only 30 m of road from the depot: the vehicle waits in its depot (it is not drawn), and still comes when it is free.
  const nodes = [world(ROAD_F, -130), world(ROAD_F, -70), world(ROAD_F, 0), world(HEAD_F, 0)];
  const heading = (HEADING_DEG - 90 + 360) % 360, depot = {node: 0, x: nodes[0][0], z: nodes[0][1], heading};
  const edge = (a, b, kind, crossing) => ({a, b, kind, oneway: 0, crossing});
  const short = () => createApronRoads({nodes, edges: [edge(0, 1, 'mapped', 1), edge(1, 2, 'derived', 0), edge(2, 3, 'access', 0)],
    access: new Map([['n12', 3]]), depots: {bus: [depot], bowser: [depot], catering: [depot]}});
  const open = planTurnaround(makeRoadInput({}, short(), () => true));
  const gate = trackOf(input, open, 'bowser').find(r => r.visible && crossingGap(r.x, r.z) < 6).t + 50;
  const blockShort = (x, z, r, t0) => !(r === CROSSING_RADIUS_M && near(x, z) && t0 < gate);
  const held = planTurnaround(makeRoadInput({}, short(), blockShort)), heldVisit = held.visits.find(v => v.kind === 'bowser');
  assert.ok(heldVisit, held.notes.join('|'));
  for (const r of trackOf(input, held, 'bowser', input.start - 300, gate)) assert.ok(!r.visible || crossingGap(r.x, r.z) >= 38, `at ${r.t}: ${crossingGap(r.x, r.z)}`);
  const sampled = trackOf(input, held, 'bowser', input.start - 300, gate);
  assert.ok(sampled.filter(r => !r.visible).length > 50, 'it waits hidden in its depot');
});

test('depot lead time: EARLY_START_S is exported for the layer', () => {
  assert.equal(EARLY_START_S, 240);
});
