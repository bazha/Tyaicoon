// SPDX-License-Identifier: GPL-3.0-or-later
// People on the apron, as a pure function of clock time: the marshal who brings an aircraft onto its stand, the ramp crew at their
// machines, the pushback crew and the passengers who walk between the aircraft's door and the bus. No three.js, no DOM, no
// Math.random, no Date. flight-turnaround.js (planTurnaround) builds the data in `plan.people` once; samplePeople() evaluates it
// at any second in any order and writes the figures into a preallocated buffer, so scrubbing, seeking or pausing the clock needs no
// replay and nothing is allocated per call. This is NOT a pedestrian simulation: a figure has no route of its own and no
// awareness of other figures, it is where the plan puts it at that time (the principle of sampleTurnaround for the equipment).
//
// STATUS. Everything here is Synthetic: the schedule, the walking speed, the number of passengers, the crew's stations and the
// spots they stand on are estimates of how a turnaround looks, not observed data. They are separate from the street pedestrians of
// the city (a different system, issue #18).
//
// DATA (plan.people, world metres, radians, seconds of the day; the world frame of flight-turnaround.js):
//   marshal: Track | null      the apron marshal (`role` 'marshal')
//   crew: Track[]               ramp crew (`role` 'crew', `at` names the machine or job)
//   passengers: Flow[]          a file of passengers per session and bus
// A Track is one person present from `from` to `to`, as consecutive legs that cover [from, to):
//   {role, at, from, to, key (0..1), legs: Leg[]}
// A Leg {type, t0, t1, ...}:
//   'stand'   at (x0, z0), looking `face`, in arm pose `pose` (POSE)
//   'walk'    from (x0, z0) to (x1, z1) over [t0, t1] at a constant speed, looking along the way
//   'shuffle' between (x0, z0) and (x1, z1): holds `hold` s at each end, walks between, repeats; starts at the first end
//   'bound'   at (x0, z0) while the aircraft is parked; from `tPush` until `t1` (the end of the push) at (f, l) of the aircraft's
//             nose-wheel frame, walking with it, looking `face` while it is still and along its way once it moves
//   'away'    after a 'bound' leg: waits `hold` s at (f, l) of the aircraft frame at `tEnd` (the end of the push), then walks by
//             (df, dl) of that frame to the end of the leg
// every leg carries `d0`, the metres walked before it (the phase of the gait continues across legs). A Flow is one file of
// passengers along `route` between `w0` and `w1`: {direction 'off'|'on', from, to (the session), w0, w1 (the part of it in which a
// bus stands there, or the whole session when there is no bus), route, n, step, bus, seed, startRamp, endRamp}.
//
// OUTPUT. A figure {x, y, z, heading, kind, tone, phase, pose, move, scale}: x, z in metres, `y` the height of the feet above the
// ground (stairs), `heading` clockwise from north, `kind` KIND, `tone` a colour index the layer maps to a jacket colour, `phase` the
// gait in cycles (distance walked times GAIT_CYCLES_PER_M, or time for the marshal's signals), `pose` POSE, `move` 0..1 the swing of
// the walk (0 while standing), `scale` 0..1 the ramp with which a person comes out of a door or a cab and goes back into it.

export const WALK_SPEED_MPS = 1.3;            // flat ground
export const STAIRS_SPEED_MPS = 1.0;          // on the steps
export const GAIT_CYCLES_PER_M = 0.69;        // a full gait cycle (two steps) per 1.45 m
export const GAIT_RAMP_S = 0.35;              // the swing of the legs builds up and dies down this long at the ends of a walk
export const RAMP_S = 0.4;                    // a crew member steps out of a cab (or into it) in this time
export const MAX_FILE = 12;                   // passengers visible in one stand's files at once: the plan keeps below it
export const FILE_JITTER = 0.35;              // the spacing of a file varies by this fraction of a step either way
export const PEOPLE_LATERAL_M = 0.2;          // passengers keep this far (either way) from the centre line of the stairs and the lane
export const SIGNAL_CYCLES_PER_S = 1.1;       // the marshal's wands move this often

export const KIND = Object.freeze({PASSENGER: 0, CREW: 1, MARSHAL: 2});
export const POSE = Object.freeze({FREE: 0, COME_AHEAD: 2, STOP: 3});
export const TONE = Object.freeze({HIVIS_YELLOW: 0, HIVIS_ORANGE: 1, PASSENGER: 2, PASSENGERS: 8});

const wrap = a => Math.atan2(Math.sin(a), Math.cos(a));
const clamp01 = x => (x < 0 ? 0 : x > 1 ? 1 : x);
const ease = x => { x = clamp01(x); return x * x * (3 - 2 * x); };
const bearing = (dx, dz) => Math.atan2(dx, -dz);

// A deterministic number in [0, 1) for three integers, with no allocation (the planner's seed is turned into an integer once).
export function hash3(a, b, c) {
  let h = Math.imul(a | 0, 0x9E3779B1) ^ Math.imul(b | 0, 0x85EBCA77) ^ Math.imul(c | 0, 0xC2B2AE3D);
  h ^= h >>> 15; h = Math.imul(h, 0x2C1B3C6D); h ^= h >>> 12; h = Math.imul(h, 0x297A2D39); h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}

// A buffer for samplePeople: `cap` figures, reused by every call.
export function peopleBuffer(cap = 48) {
  return {count: 0, cap, items: Array.from({length: cap}, () => ({x: 0, y: 0, z: 0, heading: 0, kind: 0, tone: 0, phase: 0, pose: 0, move: 0, scale: 1}))};
}

// ------------------------------------------------------------------------------------------------------------- legs
// The speed of a walking leg and the time one shuffle cycle takes.
export const legLength = leg => Math.hypot(leg.x1 - leg.x0, leg.z1 - leg.z0);
export const shuffleWalk = leg => legLength(leg) / WALK_SPEED_MPS;
export const shufflePeriod = leg => 2 * leg.hold + 2 * shuffleWalk(leg);

// Where a figure of a world-frame leg ('stand', 'walk', 'shuffle') is at `t`: fills {x, z, face (NaN: look along the way), walked
// (metres since the start of the leg), moving (0 or 1 before the gait ramp), t0, t1 (the start and end of the stand or walk that
// is going on)}.
const here = {x: 0, z: 0, face: 0, walked: 0, moving: 0, a: 0, b: 0};
export function legState(leg, t, o = here) {
  switch (leg.type) {
    case 'walk': {
      const u = clamp01((t - leg.t0) / (leg.t1 - leg.t0));
      o.x = leg.x0 + (leg.x1 - leg.x0) * u; o.z = leg.z0 + (leg.z1 - leg.z0) * u;
      o.face = NaN; o.walked = u * legLength(leg); o.moving = 1; o.a = leg.t0; o.b = leg.t1;
      return o;
    }
    case 'shuffle': {
      const W = shuffleWalk(leg), H = leg.hold, P = 2 * H + 2 * W, d = legLength(leg);
      const k = Math.floor((t - leg.t0) / P), r = t - leg.t0 - k * P, t0 = leg.t0 + k * P;
      o.walked = 2 * d * k; o.face = leg.face; o.moving = 0;
      let u = 0;
      if (r < H) { u = 0; o.a = t0; o.b = t0 + H; }
      else if (r < H + W) { u = (r - H) / W; o.face = NaN; o.moving = 1; o.walked += u * d; o.a = t0 + H; o.b = t0 + H + W; }
      else if (r < 2 * H + W) { u = 1; o.walked += d; o.a = t0 + H + W; o.b = t0 + 2 * H + W; }
      else { u = 1 - (r - 2 * H - W) / W; o.face = NaN; o.moving = 1; o.walked += d + (1 - u) * d; o.a = t0 + 2 * H + W; o.b = t0 + P; }
      o.x = leg.x0 + (leg.x1 - leg.x0) * u; o.z = leg.z0 + (leg.z1 - leg.z0) * u;
      if (o.moving && o.face !== o.face) o.dir = r < H + W ? 1 : -1;
      return o;
    }
    default:                                                        // 'stand'
      o.x = leg.x0; o.z = leg.z0; o.face = leg.face; o.walked = 0; o.moving = 0; o.a = leg.t0; o.b = leg.t1;
      return o;
  }
}

function findLeg(legs, t) {
  for (let i = legs.length - 1; i >= 0; i--) if (t >= legs[i].t0) return legs[i];
  return legs[0];
}

// The position of a track at `t` for the planner's checks (a world-frame leg only): fills {x, z} and returns true, or false for a leg
// that follows the aircraft ('bound', 'away'), whose place depends on the aircraft's own motion.
export function trackPosition(track, t, o) {
  const leg = findLeg(track.legs, t);
  if (leg.type === 'bound') {
    if (t > leg.tPush) return false;
    o.x = leg.x0; o.z = leg.z0;
    return true;
  }
  if (leg.type === 'away') return false;
  legState(leg, t, here);
  o.x = here.x; o.z = here.z;
  return true;
}

// ------------------------------------------------------------------------------------------------------------ routes
// A route of passengers: points with a height and the speed of the segment that starts there. Built by the planner (flight-turnaround.js).
export function makeRoute(points) {
  const n = points.length, xs = new Float64Array(n), zs = new Float64Array(n), ys = new Float64Array(n), tau = new Float64Array(n), cum = new Float64Array(n);
  const speed = new Float64Array(n);
  for (let i = 0; i < n; i++) { xs[i] = points[i][0]; zs[i] = points[i][1]; ys[i] = points[i][2]; speed[i] = points[i][3] ?? WALK_SPEED_MPS; }
  for (let i = 1; i < n; i++) {
    const d = Math.hypot(xs[i] - xs[i - 1], zs[i] - zs[i - 1]);
    cum[i] = cum[i - 1] + d;
    tau[i] = tau[i - 1] + d / speed[i - 1];
  }
  return {n, xs, zs, ys, tau, cum, speed, duration: tau[n - 1], length: cum[n - 1]};
}
export function reverseRoute(route) {
  const points = [];
  for (let i = route.n - 1; i >= 0; i--) points.push([route.xs[i], route.zs[i], route.ys[i], i > 0 ? route.speed[i - 1] : route.speed[0]]);
  return makeRoute(points);
}
const spot = {x: 0, z: 0, y: 0, heading: 0, s: 0, stairs: 0};
// The position, height, heading and distance walked at `u` seconds after the start of the route.
function routeAt(route, u, o) {
  const {n, tau} = route;
  let i = 0;
  while (i < n - 2 && tau[i + 1] <= u) i++;
  const span = tau[i + 1] - tau[i], f = span > 0 ? clamp01((u - tau[i]) / span) : 0;
  const dx = route.xs[i + 1] - route.xs[i], dz = route.zs[i + 1] - route.zs[i];
  o.x = route.xs[i] + dx * f; o.z = route.zs[i] + dz * f;
  o.y = route.ys[i] + (route.ys[i + 1] - route.ys[i]) * f;
  o.s = route.cum[i] + (route.cum[i + 1] - route.cum[i]) * f;
  let h = bearing(dx, dz);
  // the corner turns over a short time rather than at once
  if (i > 0 && u - tau[i] < 0.35) {
    const prev = bearing(route.xs[i] - route.xs[i - 1], route.zs[i] - route.zs[i - 1]);
    h = prev + wrap(h - prev) * ease(0.5 + (u - tau[i]) / 0.7);
  } else if (i < n - 2 && tau[i + 1] - u < 0.35) {
    const next = bearing(route.xs[i + 2] - route.xs[i + 1], route.zs[i + 2] - route.zs[i + 1]);
    h = h + wrap(next - h) * ease(0.5 - (tau[i + 1] - u) / 0.7);
  }
  o.heading = h;
  o.stairs = route.speed[i] < WALK_SPEED_MPS - 0.05 ? 1 : 0;
  return o;
}

// The time a passenger j of a flow enters the route.
export function flowEntry(flow, j) {
  const jitter = (hash3(flow.seed, j, 1) * 2 - 1) * FILE_JITTER;
  return Math.max(flow.w0, flow.w0 + (j + jitter) * flow.step);
}

// How many passengers a flow has: all of them walk the whole route inside the window, even with the jitter.
export function flowCount(w0, w1, duration, step, wanted) {
  const fit = Math.floor((w1 - w0 - duration) / step - FILE_JITTER) + 1;
  return Math.max(0, Math.min(wanted, fit));
}

function writeFlow(flow, t, out) {
  if (!(t >= flow.w0) || !(t < flow.w1) || flow.n <= 0) return;
  const D = flow.route.duration, step = flow.step;
  const lo = Math.max(0, Math.floor((t - D - flow.w0) / step - FILE_JITTER) - 1), hi = Math.min(flow.n - 1, Math.ceil((t - flow.w0) / step + FILE_JITTER) + 1);
  for (let j = lo; j <= hi; j++) {
    const u = t - flowEntry(flow, j);
    if (u < 0 || u >= D) continue;
    if (out.count >= out.cap) return;
    routeAt(flow.route, u, spot);
    const f = out.items[out.count++];
    const lateral = (hash3(flow.seed, j, 2) * 2 - 1) * PEOPLE_LATERAL_M, c = Math.cos(spot.heading), s = Math.sin(spot.heading);
    f.x = spot.x + c * lateral; f.z = spot.z + s * lateral; f.y = spot.y; f.heading = spot.heading;
    f.kind = KIND.PASSENGER; f.tone = TONE.PASSENGER + Math.floor(hash3(flow.seed, j, 3) * TONE.PASSENGERS);
    f.phase = spot.s * GAIT_CYCLES_PER_M + hash3(flow.seed, j, 5);
    f.pose = POSE.FREE; f.move = spot.stairs ? 0.8 : 1;
    f.scale = Math.min(flow.startRamp > 0 ? ease(u / flow.startRamp) : 1, flow.endRamp > 0 ? ease((D - u) / flow.endRamp) : 1);
    if (!(f.scale > 0.02)) out.count--;
  }
}

// ---------------------------------------------------------------------------------------------------- the aircraft
// The pose of the nose wheel and the heading of the aircraft at `t` from the caller's sampler (the fuselage-centre pose, as
// sampleTurnaround takes it), or where it parked without one.
const craftScratch = {x: 0, z: 0, heading: 0};
function noseGear(plan, aircraft, t, o) {
  if (aircraft) {
    craftScratch.x = craftScratch.z = craftScratch.heading = NaN;
    aircraft(t, craftScratch);
    if (Number.isFinite(craftScratch.x) && Number.isFinite(craftScratch.z) && Number.isFinite(craftScratch.heading)) {
      const h = craftScratch.heading, n = plan.st.noseOffset;
      o.x = craftScratch.x + Math.sin(h) * n; o.z = craftScratch.z - Math.cos(h) * n; o.heading = h;
      return o;
    }
  }
  o.x = plan.frame.x; o.z = plan.frame.z; o.heading = plan.frame.h;
  return o;
}
const gearNow = {x: 0, z: 0, heading: 0}, gearBefore = {x: 0, z: 0, heading: 0}, gearStart = {x: 0, z: 0, heading: 0}, gearEnd = {x: 0, z: 0, heading: 0};

// A point (f, l) of the frame of an aircraft whose nose wheel stands at `g` and which heads `g.heading`, written as {x, z}.
const framePoint = (g, f, l, o) => {
  const s = Math.sin(g.heading), c = Math.cos(g.heading);
  o.x = g.x + f * s - l * c; o.z = g.z - f * c - l * s;
  return o;
};
const point = {x: 0, z: 0};

// ------------------------------------------------------------------------------------------------------------ sampling
function writeTrack(plan, track, t, aircraft, out) {
  if (!(t >= track.from) || !(t < track.to) || out.count >= out.cap) return;
  const leg = findLeg(track.legs, t), f = out.items[out.count++];
  let x, z, face = NaN, walked = 0, move = 0;
  if (leg.type === 'bound') {
    if (t <= leg.tPush) { x = leg.x0; z = leg.z0; face = leg.face; }             // still parked: the stand frame
    else {                                                                      // carried by the aircraft: its own pose, walking with it
      noseGear(plan, aircraft, Math.min(t, leg.t1), gearNow);
      noseGear(plan, aircraft, Math.max(leg.tPush, Math.min(t, leg.t1) - 0.4), gearBefore);
      noseGear(plan, aircraft, leg.tPush, gearStart);
      const dt = Math.max(0.05, Math.min(0.4, Math.min(t, leg.t1) - leg.tPush));
      move = Math.min(1, Math.hypot(gearNow.x - gearBefore.x, gearNow.z - gearBefore.z) / dt / WALK_SPEED_MPS);
      walked = Math.hypot(gearNow.x - gearStart.x, gearNow.z - gearStart.z);
      framePoint(gearNow, leg.f, leg.l, point); x = point.x; z = point.z;
      face = leg.face;
      if (move > 0.05) {
        const along = bearing(gearNow.x - gearBefore.x, gearNow.z - gearBefore.z);
        face = leg.face + wrap(along - leg.face) * ease(move);
      }
    }
  } else if (leg.type === 'away') {                                             // after the push: a pause, then a walk out of the aircraft frame at that moment
    noseGear(plan, aircraft, leg.tEnd, gearEnd);
    const u = clamp01((t - leg.t0 - leg.hold) / (leg.t1 - leg.t0 - leg.hold));
    framePoint(gearEnd, leg.f + leg.df * u, leg.l + leg.dl * u, point);
    x = point.x; z = point.z;
    const s = Math.sin(gearEnd.heading), c = Math.cos(gearEnd.heading);
    face = u > 0 ? bearing(leg.df * s - leg.dl * c, -leg.df * c - leg.dl * s) : gearEnd.heading + (leg.faceRel ?? 0);
    walked = u * Math.hypot(leg.df, leg.dl);
    if (u > 0 && u < 1) move = ease((t - leg.t0 - leg.hold) / GAIT_RAMP_S) * ease((leg.t1 - t) / GAIT_RAMP_S);
  } else {
    legState(leg, t, here);
    x = here.x; z = here.z; walked = here.walked; move = here.moving;
    face = here.face;
    if (face !== face) {
      const d = leg.type === 'walk' || here.dir > 0 ? 1 : -1;
      face = bearing(d * (leg.x1 - leg.x0), d * (leg.z1 - leg.z0));
    }
    if (move) move = ease((t - here.a) / GAIT_RAMP_S) * ease((here.b - t) / GAIT_RAMP_S);
  }
  if (!Number.isFinite(face)) face = 0;
  const key = track.key, marshal = track.role === 'marshal';
  f.x = x; f.z = z; f.y = 0; f.heading = face;
  f.kind = marshal ? KIND.MARSHAL : KIND.CREW;
  f.tone = marshal || key >= 0.5 ? TONE.HIVIS_ORANGE : TONE.HIVIS_YELLOW;
  f.pose = leg.type === 'stand' ? leg.pose ?? POSE.FREE : POSE.FREE;
  f.phase = f.pose === POSE.FREE ? (leg.d0 + walked) * GAIT_CYCLES_PER_M + key : (t - track.from) * SIGNAL_CYCLES_PER_S + key;
  f.move = f.pose === POSE.FREE ? move : 0;
  f.scale = Math.min(ease((t - track.from) / RAMP_S), ease((track.to - t) / RAMP_S));
  if (!(f.scale > 0.02)) out.count--;
}

// Fill `out` (a peopleBuffer) with the figures of the plan at `t`. `aircraft(t, pose)` is the aircraft's sampler, as sampleTurnaround
// takes it: it is read only while the pushback crew walk with the aircraft. Returns `out`.
export function samplePeople(plan, t, out, aircraft = null) {
  out.count = 0;
  const people = plan?.people;
  if (!people) return out;
  if (people.marshal) writeTrack(plan, people.marshal, t, aircraft, out);
  if (Array.isArray(people.crew)) for (const track of people.crew) writeTrack(plan, track, t, aircraft, out);
  if (Array.isArray(people.passengers)) for (const flow of people.passengers) writeFlow(flow, t, out);
  return out;
}
