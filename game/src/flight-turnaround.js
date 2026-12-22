// SPDX-License-Identifier: GPL-3.0-or-later
// The ground turnaround of a parked aircraft as a pure function of clock time: ground power, stairs or a
// jet bridge, a belt loader and a baggage train, then a pushback tug. No three.js, no DOM, no Math.random,
// no Date. planTurnaround() builds a plan once; sampleTurnaround() evaluates it at any second in any order,
// so scrubbing the clock needs no replay (the principle of flight-ground.js).
//
// CONVENTIONS (verified in flight-ground.js `mappedGround`, `parked`, and flight-service.js `journey`):
// - World frame: x east, z south, north is -Z. A heading is a clockwise bearing from north: the forward
//   vector is (sin h, -cos h), the left vector (-cos h, -sin h).
// - Input headings of the stand (`stand.heading_deg`) and of the service records (`home.*.heading`, the
//   decoded harness `heading` column) are DEGREES. Output poses carry `heading` in RADIANS, like the
//   `heading` flight-ground.js writes.
// - The parked aircraft stands with its nose wheel on `stand.stop` and its fuselage centre noseOffset =
//   (0.5 - noseGear) * length behind the stop along the heading, exactly as flight-ground.js poses it. The
//   `aircraft` sampler of sampleTurnaround returns that fuselage-centre pose ({x, z, heading} radians).
// - The aircraft frame is {f ahead of the nose-wheel stop, l left of the heading}; see airframe-service.js.
//
// Everything below is an ESTIMATE of how a turnaround looks, not data: durations, speeds, service poses,
// clearances. Each number is a named constant. Nothing here is fetched from a source.
import {airframeStations, resolveAirframe} from './airframe-service.js';
import {ACCESS_SPEED_MPS, LANE_OFFSET_M, ROAD_SPEED_MPS} from './apron-roads.js';

// ---------------------------------------------------------------------------------------------- constants
// Vehicle motion.
export const VEHICLE_MAX_SPEED_MPS = 4.5;     // the speed no vehicle exceeds
const TRAIN_SPEED_MPS = 3.5, REVERSE_SPEED_MPS = 2.0, ACCELERATION_MPS2 = 1.2;
const LATERAL_ACCELERATION_MPS2 = 1.2;        // caps the speed through a corner
const TURN_RATE_RAD_S = 1.0;                  // peak yaw rate of a turn in place (smoothstep: 1.5 x the mean)
const FILLET_RADIUS_M = 4.0;                  // corner rounding of a route
const MIN_CORNER_SPEED_MPS = 0.5;
const SHARP_TURN_RAD = 80 * Math.PI / 180;     // a sharper corner is a stop, a turn in place and a new start
const HOME_EPSILON_M = 1.0;                   // a home this near its service pose never leaves it

// Timeline, seconds. Delays are measured from `start` (the aircraft stopped); holds are the nominal time an
// actor works at the aircraft, compressed in proportion when the occupancy is short.
export const HOME_MARGIN_S = 60;              // vehicles are home and the bridge is retracted this long before `end`
const LEAVE_SLACK_S = 3;                      // a vehicle is home this much earlier than the margin requires
const DELAY_S = {gpu: 25, stairs: 45, beltloader: 75, baggage: 60, bridge: 40};
const RISE_S = {stairs: 14, beltloader: 10, catering: 12};  // stairs / belt up to the door, and down again
const HOLD_S = {stairs: [480, 720], beltloader: [420, 480], baggage: [420, 480]};   // [arrival work, departure work]
const BRIDGE_DOCK_S = 30;                     // the bridge swings and telescopes this long
const TUG_READY_S = 30;                       // the tug waits at the nose this long before pushback
const MIN_HOLD_S = 8, MIN_SCALE = 0.25;       // below this scale two work periods merge into one
const SESSION_GAP_S = 10, HALL_MIN_S = 30;
const JITTER = 0.25;                          // delays vary by this fraction either way, per stand and actor
const HOLD_JITTER = 0.08;
export const PUSHBACK_DEFAULT_S = 90;         // used when the caller gives no pushback duration

// Vehicle footprints, metres [length along the front, width]: harness/airfield_objects.py VEHICLES, and for
// the pushback tug harness/airfield_service.py TUG_FOOTPRINT_M. A baggage train is a tug and carts.
// The bus and the bowser are harness VEHICLES; the catering truck (box lift truck) is an estimate of a typical one.
const SIZE = {stairs: [6.8, 2.4], beltloader: [6.6, 2.2], gpu: [2.6, 1.3], tug: [5.0, 2.4], trainTug: [2.8, 1.5], cart: [3.0, 1.9],
  bus: [12.0, 2.55], bowser: [9.0, 2.5], catering: [7.5, 2.5]};
const CART_GAP_M = 0.7, DEFAULT_CARTS = 2;

// Service poses, metres in the aircraft frame.
const STAIRS_GAP_M = 0.15, BELT_GAP_M = 0.45, GPU_GAP_M = 0.8;
// The pushback tug stands on the stand axis with the front of its body TOW_BAR_M ahead of the nose wheel: the length of the tow bar
// that joins them (about 3 m in life), so its bonnet is under the nose cone, which is high. The bar is drawn by the layer while
// the tug is attached (`tow` of the sampled pose, 0 to 1, grows out of the tug in TOW_BAR_S seconds).
const TOW_BAR_M = 3.2, TOW_BAR_S = 2.5;
const TRAIN_BELT_GAP_M = 1.0, TRAIN_WING_MARGIN_M = 1.5;
const APPROACH_M = 7, TRAIN_APPROACH_M = 12;
const HALL_DISTANCE_M = 70;                   // the baggage hall point: beyond the wingtip, out of sight
const ROUTE_CLEAR_M = 1.0, CORRIDOR_LENGTH_M = 250, CORRIDOR_MARGIN_M = 2.0;

// A jet bridge reaches a door only inside these limits (telescoping and swing from the mapped position).
export const BRIDGE_LENGTH_TOLERANCE_M = 12, BRIDGE_ANGLE_TOLERANCE_RAD = 30 * Math.PI / 180;
const BRIDGE_MIN_M = 6, BRIDGE_MAX_M = 60, BRIDGE_GUARD_M = 0.5;
// A bridge that was mapped docked to an aircraft, or rests very close to where the fuselage will be, is parked retracted and swung away
// from it while the aircraft stands there (plan.bridge.rest): shortened by up to BRIDGE_REST_RETRACT_M and/or swung about the rotunda
// by up to BRIDGE_REST_SWING_RAD towards the terminal side, the smallest change that clears the aircraft and the sweep to the door.
export const BRIDGE_REST_RETRACT_M = 6, BRIDGE_REST_SWING_RAD = 20 * Math.PI / 180;
const BRIDGE_REST_GUARD_M = 1.5;              // half the width of the tunnel: the clearance of the rest pose's centre line

// Props and people (ESTIMATES like everything here). Seconds are measured from `start` unless noted.
export const CHOCKS_ON_S = 12;                // the chocks are in place this long after the aircraft stops
export const MARSHAL_LEAD_S = 45;             // the marshal is on the stand this long before the aircraft stops
const CHOCKS_OFF_BEFORE_TUG_S = 8;            // the chocks come out this long before the tug is at the nose
const CONES_ON_S = 8, CONES_OFF_BEFORE_LEAVE_S = 4, MIN_PROP_S = 20;
const CHOCK_NOSE_OFFSET_M = 0.55, CHOCK_MAIN_OFFSET_M = 0.75;       // fore and aft of the wheel centre
const CONE_WINGTIP_M = 1.5, CONE_TAIL_BACK_M = 2.5, CONE_NOSE_AHEAD_M = 2.5, CONE_NOSE_SIDE_M = 2.6;
const CONE_TAILPLANE_M = 1.2, CONE_ENGINE_BEHIND_M = 1.5, ENGINE_LENGTH_PER_DIAMETER = 1.45, CONE_CLEAR_M = 0.4;
const TIP_CHORD_FRACTION = 0.55;              // the wingtip's mid chord, as a fraction of the length from the nose
const MARSHAL_AHEAD_M = 14;                   // ahead of the nose tip, on the stand axis
const CREW_SIDE_M = 0.9, STAIRS_FOOT_BESIDE_M = 2.5, STAIRS_FOOT_OUT_M = 0.6;

// Vehicles that come from a depot along the apron service roads (apron-roads.js), ESTIMATES like everything here. They are drawn
// only while they are on a trip or parked at the stand (`visible` of the sampled pose): the rendering layer draws the parked ones
// at the depots itself.
export const DEPOT_KINDS = Object.freeze(['bus', 'bowser', 'catering']);
export {ROAD_SPEED_MPS, LANE_OFFSET_M};
export const WALK_LIMIT_M = 250;              // a class B stand nearer than this by road to the bus depot has its passengers walk
export const FUEL_S = 600;                    // nominal time of a fuel bowser at the wing
export const CATERING_S = 540;                // nominal time of a catering truck at the door
export const CATERING_MIN_S = 2400;           // a turnaround shorter than this gets no catering
export const CATERING_SHARE = 0.6;            // the share of long class C and larger turnarounds that are catered (a hash of seed, stand, id)
export const CROSSING_HOLD_M = 40;            // a vehicle waits at least this far (road distance) short of a taxiway crossing: out of the span of a taxiing aircraft
export const CROSSING_MAX_WAIT_S = 120;       // the longest it waits there before the visit is moved or dropped
export const PLACE_RADIUS_M = 8;              // an aircraft (parked or moving) this near the middle of a place edge makes it unclear
const MARK_GAP_M = 2.2;                       // a crossing is on a trip's path within this (the first stretch from a depot is a slanted join to the lane)
export const CROSSING_RADIUS_M = 60;          // a taxiing aircraft this near the crossing makes it unclear
const CROSSING_STEP_S = 5, CROSSING_LEAD_S = 6, CROSSING_TRAIL_S = 4;
const BUS_EARLY_S = 4, BUS_ARRIVE_QUEUE_S = 6, BUS_LEAVE_QUEUE_S = 6, BUS_QUEUE_GAP_M = 1.5, BUS_FOOT_GAP_M = 1.0, BUS_STAIRS_CLEAR_M = 1.0;
const BUS_AWAY_MARGIN_S = 30, BUS_RESERVE_SLACK_S = 20, BUS_EARLY_LEAVE_S = 15, DEPOT_SNAP_M = 3.5;
const FUEL_DELAY_S = 120, CATERING_DELAY_S = 300, CATERING_GAP_M = 0.5, BOWSER_CATERING_GAP_M = 1.5, BOWSER_GPU_GAP_M = 1.2, FUEL_MIN_S = 120;
export const EARLY_START_S = 240;             // a depot vehicle may leave this long before the aircraft stops
export const ROAD_HEADWAY_M = 15;            // two depot vehicles heading the same way on a road keep this far apart
export const STAND_ZONE_M = 60;               // within this of the stand the footprint check applies instead
const ROAD_STEP_S = 1;
const ROAD_SHARP_RAD = 130 * Math.PI / 180;   // a road corner sharper than this is a stop and a turn in place
const GRID_M = 1.0;                           // spacing of a road speed table
const MAX_PLAN_TRIES = 12, DEPOT_HIDE_M = 1.5, CONE_ZONE_M = 45;   // a depot vehicle can only touch a cone this near the stand

export const TURNAROUND = Object.freeze({
  VEHICLE_MAX_SPEED_MPS, HOME_MARGIN_S, BRIDGE_DOCK_S, TUG_READY_S, PUSHBACK_DEFAULT_S, TOW_BAR_M, TOW_BAR_S,
  BRIDGE_LENGTH_TOLERANCE_M, BRIDGE_ANGLE_TOLERANCE_RAD, SIZE, DELAY_S, HOLD_S, RISE_S,
  CHOCKS_ON_S, MARSHAL_LEAD_S
});

// ---------------------------------------------------------------------------------------------- utilities
const radians = Math.PI / 180;
const wrap = a => Math.atan2(Math.sin(a), Math.cos(a));
const clamp01 = x => x < 0 ? 0 : x > 1 ? 1 : x;
const ease = x => { x = clamp01(x); return x * x * (3 - 2 * x); };
const dist = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);
const finite = (...v) => v.every(Number.isFinite);

function hashString(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619) >>> 0;
  h ^= h >>> 15; h = Math.imul(h, 2246822507) >>> 0; h ^= h >>> 13; h = Math.imul(h, 3266489909) >>> 0; h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}
// A deterministic number in [-1, 1) for a seed and a label.
const noise = (seed, ...parts) => hashString([seed, ...parts].join('|')) * 2 - 1;

function makeFrame(x, z, h) {
  const s = Math.sin(h), c = Math.cos(h);
  return {x, z, h,
    world: (f, l) => [x + f * s - l * c, z - f * c - l * s],
    local: (px, pz) => { const dx = px - x, dz = pz - z; return [dx * s - dz * c, -dx * c - dz * s]; }};
}
const bearing = (dx, dz) => Math.atan2(dx, -dz);

// ---------------------------------------------------------------------------------------------- footprints
const sizeMemo = {};
function sizeOf(kind, carts) {
  const byKind = sizeMemo[kind] ??= {};
  return byKind[carts] ??= computeSize(kind, carts);
}
function computeSize(kind, carts) {
  if (kind === 'baggage') {
    const [tl] = SIZE.trainTug, [cl, cw] = SIZE.cart, tail = carts * (cl + CART_GAP_M);
    return {length: tl + tail, width: cw, shift: -tail / 2};   // the row is the tug's place; carts follow behind it
  }
  const [length, width] = SIZE[kind];
  return {length, width, shift: 0};
}
export function vehicleFootprint(kind, x, z, heading, carts = DEFAULT_CARTS) {
  const {length, width, shift} = sizeOf(kind, carts), s = Math.sin(heading), c = Math.cos(heading);
  const cx = x + s * shift, cz = z - c * shift;
  const corner = (a, b) => [cx + s * a + c * b, cz - c * a + s * b];
  return [corner(length / 2, width / 2), corner(length / 2, -width / 2), corner(-length / 2, -width / 2), corner(-length / 2, width / 2)];
}
export function footprintsOverlap(a, b) {
  for (const poly of [a, b]) {
    for (let i = 0; i < poly.length; i++) {
      const p = poly[i], q = poly[(i + 1) % poly.length], nx = q[1] - p[1], nz = p[0] - q[0];
      let a0 = Infinity, a1 = -Infinity, b0 = Infinity, b1 = -Infinity;
      for (const v of a) { const d = v[0] * nx + v[1] * nz; a0 = Math.min(a0, d); a1 = Math.max(a1, d); }
      for (const v of b) { const d = v[0] * nx + v[1] * nz; b0 = Math.min(b0, d); b1 = Math.max(b1, d); }
      const eps = 1e-9 * Math.hypot(nx, nz);
      if (a1 <= b0 + eps || b1 <= a0 + eps) return false;
    }
  }
  return true;
}

// ---------------------------------------------------------------------------------------------- obstacles and routes
// Axis-aligned rectangles in the aircraft frame {f0, f1, l0, l1} (f0 < f1, l0 < l1): fuselage, wing, tailplane
// and the corridor behind the tail that the pushback uses. A route never enters their clearance.
function obstacleRects(st) {
  const half = st.fuselage / 2, th = st.tailplane.half, w = st.wing;
  return [
    {name: 'fuselage', f0: st.tail, f1: st.nose, l0: -half, l1: half},
    {name: 'wing', f0: w.f0, f1: w.f1, l0: -w.half, l1: w.half},
    {name: 'tailplane', f0: st.tailplane.f0, f1: st.tailplane.f1, l0: -th, l1: th},
    {name: 'corridor', f0: st.tail - CORRIDOR_LENGTH_M, f1: st.tail, l0: -(half + CORRIDOR_MARGIN_M), l1: half + CORRIDOR_MARGIN_M}
  ];
}
const inside = (r, p) => p[0] > r.f0 && p[0] < r.f1 && p[1] > r.l0 && p[1] < r.l1;
function gapTo(r, p) {
  const df = Math.max(r.f0 - p[0], 0, p[0] - r.f1), dl = Math.max(r.l0 - p[1], 0, p[1] - r.l1);
  return Math.hypot(df, dl);
}
const inflate = (r, m) => ({f0: r.f0 - m, f1: r.f1 + m, l0: r.l0 - m, l1: r.l1 + m});
function segmentHitsRect(p, q, r) {   // the open interior of the rectangle
  const e = 1e-6;
  let t0 = 0, t1 = 1;
  for (const [d, lo, hi, s] of [[q[0] - p[0], r.f0 + e, r.f1 - e, p[0]], [q[1] - p[1], r.l0 + e, r.l1 - e, p[1]]]) {
    if (Math.abs(d) < 1e-12) { if (s <= lo || s >= hi) return false; continue; }
    let a = (lo - s) / d, b = (hi - s) / d;
    if (a > b) [a, b] = [b, a];
    t0 = Math.max(t0, a); t1 = Math.min(t1, b);
    if (t0 >= t1) return false;
  }
  return t1 - t0 > 1e-9;
}

// The shortest path from one point to another that keeps `clear` metres from every obstacle (a visibility
// graph over the corners of the inflated rectangles). An end point already nearer than `clear` shrinks that
// obstacle's margin to what it has; an end point inside an obstacle drops it (bad data, nothing to route by).
function routeAround(st, from, to, clear) {
  const rects = [];
  for (const raw of obstacleRects(st)) {
    let margin = clear, keep = true;
    for (const p of [from, to]) {
      if (inside(raw, p)) { keep = false; break; }
      margin = Math.min(margin, Math.max(0.02, gapTo(raw, p) - 0.05));
    }
    if (keep) rects.push(inflate(raw, margin));
  }
  const free = (p, q) => !rects.some(r => segmentHitsRect(p, q, r));
  if (free(from, to)) return [from, to];
  const nodes = [from, to];
  for (const r of rects) {
    for (const p of [[r.f0, r.l0], [r.f0, r.l1], [r.f1, r.l0], [r.f1, r.l1]]) {
      if (!rects.some(o => inside(inflate(o, -1e-6), p))) nodes.push(p);
    }
  }
  const n = nodes.length, best = new Float64Array(n).fill(Infinity), prev = new Int32Array(n).fill(-1), done = new Uint8Array(n);
  best[0] = 0;
  for (;;) {
    let u = -1;
    for (let i = 0; i < n; i++) if (!done[i] && best[i] < Infinity && (u < 0 || best[i] < best[u])) u = i;
    if (u < 0 || u === 1) break;
    done[u] = 1;
    for (let v = 0; v < n; v++) {
      if (done[v]) continue;
      const d = best[u] + dist(nodes[u], nodes[v]);
      if (d < best[v] && free(nodes[u], nodes[v])) { best[v] = d; prev[v] = u; }
    }
  }
  if (prev[1] < 0) return [from, to];
  const path = [];
  for (let i = 1; i >= 0; i = prev[i]) path.push(nodes[i]);
  return path.reverse();
}

// ---------------------------------------------------------------------------------------------- paths and motion
// Round the corners of a world polyline with quadratic fillets and tabulate it. `minRadius` caps the speed.
// A road run passes `lims` (the speed limit of each input point, for the segment that starts there) and `keep` (1: the corner at
// that point is already rounded, leave it); the path then carries `lim` per output point and the piece gets a speed table.
function buildPath(points, lims = null, keep = null) {
  const pts = [], lim = lims ? [] : null, hold = keep ? [] : null;
  points.forEach((p, k) => {
    if (pts.length && dist(pts.at(-1), p) <= 1e-6) return;
    pts.push([p[0], p[1]]);
    if (lim) lim.push(lims[k]);
    if (hold) hold.push(keep[k]);
  });
  if (pts.length < 2) return null;
  const out = [pts[0]], outLim = lim ? [lim[0]] : null;
  let minRadius = Infinity;
  for (let i = 1; i < pts.length - 1; i++) {
    const a = pts[i - 1], b = pts[i], c = pts[i + 1];
    const ab = dist(a, b), bc = dist(b, c);
    const u = [(b[0] - a[0]) / ab, (b[1] - a[1]) / ab], v = [(c[0] - b[0]) / bc, (c[1] - b[1]) / bc];
    const turn = Math.acos(Math.max(-1, Math.min(1, u[0] * v[0] + u[1] * v[1])));
    if (turn < 0.03 || (hold && hold[i])) { out.push(b); if (outLim) outLim.push(lim[i]); continue; }
    const cut = Math.min(FILLET_RADIUS_M * Math.tan(turn / 2), 0.45 * ab, 0.45 * bc);
    const p = [b[0] - u[0] * cut, b[1] - u[1] * cut], q = [b[0] + v[0] * cut, b[1] + v[1] * cut];
    minRadius = Math.min(minRadius, cut * Math.cos(turn / 2) ** 2 / Math.tan(turn / 2));
    out.push(p);
    if (outLim) outLim.push(lim[i - 1]);
    for (let j = 1; j < 12; j++) {
      const t = j / 12, w = 1 - t;
      out.push([w * w * p[0] + 2 * w * t * b[0] + t * t * q[0], w * w * p[1] + 2 * w * t * b[1] + t * t * q[1]]);
      if (outLim) outLim.push(Math.min(lim[i - 1], lim[i]));
    }
    out.push(q);
    if (outLim) outLim.push(lim[i]);
  }
  out.push(pts.at(-1));
  if (outLim) outLim.push(lim.at(-1));
  const n = out.length, cum = new Float64Array(n), hs = new Float64Array(n);
  for (let i = 1; i < n; i++) cum[i] = cum[i - 1] + dist(out[i - 1], out[i]);
  for (let i = 0; i < n; i++) {
    const a = out[Math.max(0, i - 1)], b = out[Math.min(n - 1, i + 1)];
    hs[i] = bearing(b[0] - a[0], b[1] - a[1]);
  }
  const path = {pts: out, cum, hs, length: cum[n - 1], minRadius};
  if (outLim) path.lim = Float64Array.from(outLim);
  return path;
}

function pathAt(path, s, out) {
  const {cum, pts, hs} = path;
  let lo = 0, hi = cum.length - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (cum[mid] <= s) lo = mid; else hi = mid; }
  const span = cum[hi] - cum[lo], u = span > 0 ? clamp01((s - cum[lo]) / span) : 0;
  out.x = pts[lo][0] + (pts[hi][0] - pts[lo][0]) * u;
  out.z = pts[lo][1] + (pts[hi][1] - pts[lo][1]) * u;
  out.heading = hs[lo] + wrap(hs[hi] - hs[lo]) * u;
}

// A trapezoid (triangle when short) speed profile: zero speed at both ends, `vmax` at most.
function speedProfile(length, vmax, accel) {
  const cruise = length >= vmax * vmax / accel;
  const peak = cruise ? vmax : Math.sqrt(length * accel);
  return {length, accel, peak, cruise, duration: cruise ? length / vmax + vmax / accel : 2 * peak / accel};
}
function profileDistance(p, tau) {
  if (tau <= 0) return 0;
  if (tau >= p.duration) return p.length;
  if (p.cruise) {
    const ramp = p.peak / p.accel;
    if (tau < ramp) return .5 * p.accel * tau * tau;
    if (tau < p.duration - ramp) return p.peak * p.peak / (2 * p.accel) + p.peak * (tau - ramp);
    return p.length - .5 * p.accel * (p.duration - tau) ** 2;
  }
  return tau < p.duration / 2 ? .5 * p.accel * tau * tau : p.length - .5 * p.accel * (p.duration - tau) ** 2;
}

// A road run has a speed limit that changes along it (road, access edge, near the aircraft) and a limit from its bends, so its
// time table is built on a grid of GRID_M by a forward and a backward pass with ACCELERATION_MPS2: zero speed at both ends, the
// limit everywhere else. `table.t[k]` is the time the vehicle reaches the distance k * table.ds.
function speedTable(path, cap) {
  const L = path.length, n = Math.max(3, Math.ceil(L / GRID_M) + 1), ds = L / (n - 1);
  const v = new Float64Array(n), h = new Float64Array(n), scratchPose = {};
  let j = 0;
  const limits = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    const s = k * ds;
    while (j < path.cum.length - 2 && path.cum[j + 1] <= s) j++;
    pathAt(path, s, scratchPose);
    h[k] = scratchPose.heading;
    limits[k] = Math.min(cap, path.lim ? path.lim[j] : cap);
  }
  for (let k = 1; k < n - 1; k++) {
    const dth = Math.abs(wrap(h[k + 1] - h[k - 1])), radius = dth > 1e-6 ? 2 * ds / dth : Infinity;
    v[k] = Math.max(MIN_CORNER_SPEED_MPS, Math.min(limits[k], Math.sqrt(LATERAL_ACCELERATION_MPS2 * radius)));
  }
  for (let k = 1; k < n; k++) v[k] = Math.min(v[k], Math.sqrt(v[k - 1] * v[k - 1] + 2 * ACCELERATION_MPS2 * ds));
  for (let k = n - 2; k >= 0; k--) v[k] = Math.min(v[k], Math.sqrt(v[k + 1] * v[k + 1] + 2 * ACCELERATION_MPS2 * ds));
  const t = new Float64Array(n);
  for (let k = 1; k < n; k++) t[k] = t[k - 1] + 2 * ds / Math.max(1e-3, v[k - 1] + v[k]);
  return {ds, t, length: L, duration: t[n - 1]};
}
function tableDistance(table, tau) {
  if (tau <= 0) return 0;
  if (tau >= table.duration) return table.length;
  const t = table.t;
  let lo = 0, hi = t.length - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (t[mid] <= tau) lo = mid; else hi = mid; }
  return (lo + (tau - t[lo]) / (t[hi] - t[lo])) * table.ds;
}
function tableTime(table, s) {
  if (s <= 0) return 0;
  if (s >= table.length) return table.duration;
  const x = s / table.ds, k = Math.min(table.t.length - 2, Math.floor(x));
  return table.t[k] + (table.t[k + 1] - table.t[k]) * (x - k);
}

// One leg is a list of pieces with relative durations: `drive` along a path (forward or reversing), `turn` in place.
function drivePiece(world, reverse, vmax, lims = null, keep = null) {
  const path = buildPath(world, lims, keep);
  if (!path || path.length < 0.05) return null;
  if (lims) return roadPiece(path, vmax);
  const corner = Number.isFinite(path.minRadius) ? Math.sqrt(LATERAL_ACCELERATION_MPS2 * path.minRadius) : vmax;
  const speed = Math.max(MIN_CORNER_SPEED_MPS, Math.min(vmax, reverse ? Math.min(vmax, REVERSE_SPEED_MPS) : vmax, corner));
  const profile = speedProfile(path.length, speed, ACCELERATION_MPS2);
  const h0 = reverse ? wrap(path.hs[0] + Math.PI) : path.hs[0];
  const h1 = reverse ? wrap(path.hs.at(-1) + Math.PI) : path.hs.at(-1);
  return {type: 'drive', path, reverse, profile, dur: profile.duration, h0, h1, x0: path.pts[0][0], z0: path.pts[0][1],
    x1: path.pts.at(-1)[0], z1: path.pts.at(-1)[1]};
}
// A drive along a path with a speed table (forward only).
function roadPiece(path, vmax) {
  const table = speedTable(path, vmax);
  return {type: 'drive', path, reverse: false, table, road: true, dur: table.duration, h0: path.hs[0], h1: path.hs.at(-1),
    x0: path.pts[0][0], z0: path.pts[0][1], x1: path.pts.at(-1)[0], z1: path.pts.at(-1)[1]};
}
function turnPiece(x, z, h0, h1) {
  const delta = wrap(h1 - h0);
  if (Math.abs(delta) < 0.02) return null;
  return {type: 'turn', dur: 1.5 * Math.abs(delta) / TURN_RATE_RAD_S, h0, h1: h0 + delta, x0: x, z0: z, x1: x, z1: z};
}

// ops: [{points, reverse}] in driving order. Turns in place are added wherever the heading does not meet.
function splitSharp(op) {
  const pts = [], lim = op.lims ? [] : null, keep = op.keep ? [] : null, parts = [], sharp = op.sharp ?? SHARP_TURN_RAD;
  op.points.forEach((p, k) => {
    if (pts.length && dist(pts.at(-1), p) <= 1e-6) return;
    pts.push(p);
    if (lim) lim.push(op.lims[k]);
    if (keep) keep.push(op.keep[k]);
  });
  const part = (from, to) => ({points: pts.slice(from, to), reverse: op.reverse, lims: lim ? lim.slice(from, to) : null,
    keep: keep ? keep.slice(from, to) : null, sharp: op.sharp});
  let from = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    const a = bearing(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]), b = bearing(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]);
    if (Math.abs(wrap(b - a)) > sharp) { parts.push(part(from, i + 1)); from = i; }
  }
  parts.push(part(from, undefined));
  return parts;
}

function makeLeg(startHeading, operations, endHeading, vmax) {
  const pieces = [];
  let h = startHeading, x = null, z = null;
  for (const op of operations.flatMap(splitSharp)) {
    const drive = drivePiece(op.points, op.reverse, vmax, op.lims ?? null, op.keep ?? null);
    if (!drive) continue;
    const turn = turnPiece(drive.x0, drive.z0, h, drive.h0);
    if (turn) pieces.push(turn);
    pieces.push(drive);
    h = drive.h1; x = drive.x1; z = drive.z1;
  }
  if (x !== null) {
    const turn = turnPiece(x, z, h, endHeading);
    if (turn) pieces.push(turn);
  }
  return {pieces, duration: pieces.reduce((a, p) => a + p.dur, 0)};
}

// Place a leg's pieces on the clock from `t0`.
function place(leg, t0) {
  const result = [];
  let t = t0;
  for (const p of leg.pieces) { result.push({...p, t0: t, t1: t + p.dur}); t += p.dur; }
  return result;
}

function pieceEnd(piece) { return {x: piece.x1, z: piece.z1, heading: piece.h1}; }
function pieceState(piece, t, o) {
  const tau = Math.max(0, Math.min(piece.dur, t - piece.t0));
  o.road = piece.road === true; o.visible = piece.hidden !== true;
  if (piece.type === 'rest') {
    o.x = piece.x0; o.z = piece.z0; o.heading = piece.h0; o.moving = false; o.beacon = false;
  } else if (piece.type === 'turn') {
    o.x = piece.x0; o.z = piece.z0; o.heading = piece.h0 + wrap(piece.h1 - piece.h0) * ease(piece.dur ? tau / piece.dur : 1);
    o.moving = false; o.beacon = true;
  } else {
    pathAt(piece.path, piece.table ? tableDistance(piece.table, tau) : profileDistance(piece.profile, tau), o);
    if (piece.reverse) o.heading = o.heading + Math.PI;
    o.moving = tau > 0 && tau < piece.dur; o.beacon = true;
  }
}

// Fill the gaps of an actor's pieces with rests so that one binary search finds the pose at any time.
function withRests(pieces, home) {
  pieces.sort((a, b) => a.t0 - b.t0);
  const all = [];
  let end = {x: home.x, z: home.z, heading: home.heading}, t = -Infinity;
  for (const p of pieces) {
    all.push({type: 'rest', t0: t, t1: p.t0, dur: p.t0 - t, x0: end.x, z0: end.z, h0: end.heading, x1: end.x, z1: end.z, h1: end.heading});
    all.push(p);
    end = pieceEnd(p); t = p.t1;
  }
  all.push({type: 'rest', t0: t, t1: Infinity, dur: Infinity, x0: end.x, z0: end.z, h0: end.heading, x1: end.x, z1: end.z, h1: end.heading});
  return all;
}
function findPiece(pieces, t) {
  let lo = 0, hi = pieces.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (pieces[mid].t0 <= t) lo = mid; else hi = mid - 1; }
  return pieces[lo];
}

// ---------------------------------------------------------------------------------------------- service poses
// The pose a vehicle works from, in the aircraft frame: its centre T, the yaw of its front relative to the heading
// (clockwise), whether it arrives driving forward ('forward': the front faces the aircraft and it backs out) or backs
// in ('reverse': it arrives forward past the slot and backs in, leaving forward), and the approach distance.
function servicePose(kind, st, carts) {
  const half = st.fuselage / 2;
  const [vl, vw] = kind === 'baggage' ? [0, SIZE.cart[1]] : SIZE[kind];
  switch (kind) {
    case 'stairs':
      return {T: [st.door1.f, half + STAIRS_GAP_M + vl / 2], yaw: Math.PI / 2, docking: 'forward', approach: APPROACH_M};
    case 'beltloader':
      if (!st.holdAft) return null;
      return {T: [st.holdAft.f, -(half + BELT_GAP_M + vl / 2)], yaw: -Math.PI / 2, docking: 'forward', approach: APPROACH_M};
    case 'gpu':
      if (!st.gpu) return null;
      return {T: [st.gpu.f, -(half + GPU_GAP_M + vw / 2)], yaw: Math.PI, docking: 'forward', approach: APPROACH_M};
    case 'tug':
      return {T: [TOW_BAR_M + vl / 2, 0], yaw: Math.PI, docking: 'forward', approach: APPROACH_M};
    case 'baggage': {
      if (!st.holdAft) return null;
      const {length, width} = sizeOf('baggage', carts), [tl] = SIZE.trainTug;
      const beltLength = SIZE.beltloader[0];
      // Parallel to the fuselage beyond the belt's outer end, facing aft, its forward-most cart clear of the wing.
      const front = st.wing.f0 - TRAIN_WING_MARGIN_M;
      return {T: [front - length + tl / 2, -(half + BELT_GAP_M + beltLength + TRAIN_BELT_GAP_M + width / 2)],
        yaw: Math.PI, docking: 'reverse', approach: TRAIN_APPROACH_M};
    }
    default: return null;
  }
}

// Does a vehicle of `kind` at local pose (T, yaw) overlap the fuselage or the wing?
function clearOfAircraft(kind, frame, st, pose, carts) {
  const [x, z] = frame.world(pose.T[0], pose.T[1]);
  const fp = vehicleFootprint(kind, x, z, frame.h + pose.yaw, carts);
  for (const r0 of obstacleRects(st).slice(0, 2)) {
    // The tug's body is low: it stands under the nose cone, ahead of the nose wheel, where only the radome overhangs.
    const r = kind === 'tug' && r0.name === 'fuselage' ? {...r0, f1: Math.min(r0.f1, 0)} : r0;
    const box = [[r.f0, r.l0], [r.f0, r.l1], [r.f1, r.l1], [r.f1, r.l0]].map(p => frame.world(p[0], p[1]));
    if (footprintsOverlap(fp, box)) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------------------------- actors
function directionLocal(yaw) { return [Math.cos(yaw), -Math.sin(yaw)]; }

// How far any part of a vehicle is from its pose point.
function reachOf(kind, carts) {
  const {length, width, shift} = sizeOf(kind, carts);
  return Math.hypot(length / 2 + Math.abs(shift), width / 2);
}
const TURN_CLEAR_M = 0.3, MAX_EXTRA_APPROACH_M = 30;

// The approach point is where the vehicle turns in place, so it lies far enough out that nothing it sweeps
// while turning (a circle of `reach` about its pose point) touches the aircraft. In the aircraft frame.
function approachPoint(kind, st, pose, carts) {
  const d = directionLocal(pose.yaw), sign = pose.docking === 'forward' ? -1 : 1;
  const rects = obstacleRects(st), reach = reachOf(kind, carts) + TURN_CLEAR_M;
  let approach = pose.approach, Al;
  do {
    Al = [pose.T[0] + sign * d[0] * approach, pose.T[1] + sign * d[1] * approach];
    approach += 1;
  } while (approach < pose.approach + MAX_EXTRA_APPROACH_M && rects.some(r => gapTo(r, Al) < reach));
  return Al;
}

// Leg builder for one vehicle between a base (home or hall) and its service pose.
function legsFor(kind, frame, st, pose, base, carts) {
  const T = frame.world(pose.T[0], pose.T[1]);
  const Al = approachPoint(kind, st, pose, carts);
  const A = frame.world(Al[0], Al[1]);
  const size = sizeOf(kind, carts);
  const clear = ROUTE_CLEAR_M + size.width / 2;
  const baseLocal = frame.local(base.x, base.z);
  const local = routeAround(st, baseLocal, Al, clear);
  const toBase = local.map(p => frame.world(p[0], p[1]));            // base ... A
  toBase[0] = [base.x, base.z];
  const heading = frame.h + pose.yaw;
  const vmax = kind === 'baggage' ? TRAIN_SPEED_MPS : VEHICLE_MAX_SPEED_MPS;
  const back = toBase.slice().reverse();                               // A ... base
  let into, out;
  if (pose.docking === 'forward') {
    into = makeLeg(base.heading, [{points: [...toBase, T], reverse: false}], heading, vmax);
    out = makeLeg(heading, [{points: [T, A], reverse: true}, {points: back, reverse: false}], base.heading, vmax);
  } else {
    into = makeLeg(base.heading, [{points: toBase, reverse: false}, {points: [A, T], reverse: true}], heading, vmax);
    out = makeLeg(heading, [{points: [T, ...back], reverse: false}], base.heading, vmax);
  }
  return {into, out, T, A, heading, distance: dist(T, [base.x, base.z])};
}

// Work periods of an actor between the earliest it can be at its pose and the latest it must leave. Two periods
// (one for the arrival, one for the departure) while the occupancy allows, else one; either alone when only one half
// of the turnaround is shown.
function layout({aStart, bEnd, arrives, departs, holdA, holdB, rise, gapNeed}) {
  if (bEnd - aStart < 2 * rise + MIN_HOLD_S) return [];
  if (arrives && departs) {
    const free = bEnd - aStart - gapNeed - 4 * rise, k = Math.min(1, free / (holdA + holdB));
    if (k >= MIN_SCALE) return [[aStart, aStart + 2 * rise + k * holdA], [bEnd - 2 * rise - k * holdB, bEnd]];
    return [[aStart, bEnd]];
  }
  if (arrives) return [[aStart, Math.min(bEnd, aStart + 2 * rise + holdA)]];
  return [[Math.max(aStart, bEnd - 2 * rise - holdB), bEnd]];
}

function homeOf(record) {
  if (!record || !finite(record.x, record.z)) return null;
  return {x: record.x, z: record.z, heading: wrap((Number.isFinite(record.heading) ? record.heading : 0) * radians),
    carts: Number.isFinite(record.carts) ? Math.max(1, Math.round(record.carts)) : DEFAULT_CARTS};
}

function staticActor(kind, home, note) {
  return {kind, carts: home.carts, home, events: [], windows: [], pieces: withRests([], home), raise: [], rise: 0, sill: 0,
    note: note ?? null, priority: PRIORITY[kind]};
}

// Rebuild an actor's pieces and raise windows from its events. An event is a leg placed on the clock: an `into` leg ends
// at `t` (the vehicle is at its pose), an `out` leg starts at `t`. `shift` (seconds, negative: earlier) is what the
// conflict pass adds; an event tied to a work window (`ref` [index, edge]) moves that window's edge with it.
function assemble(actor) {
  const pieces = [];
  actor.raise = actor.windows.map(w => w.slice());
  if (actor.depot) actor.broken = false;
  actor.events.forEach((e, index) => {
    if (e.make) {                      // a depot trip: rebuilt for its start time, because the waits at the crossings depend on it
      const start = e.t + e.shift, leg = e.make(start);
      e.leg = leg;
      if (!leg) { actor.broken = true; return; }
      e.start = start; e.arrive = start + leg.duration;
      for (const p of place(leg, start)) { p.event = index; pieces.push(p); }
      if (e.ref) actor.raise[e.ref[0]][e.ref[1]] = e.into ? e.arrive : start;
      return;
    }
    const t = e.t + e.shift;
    for (const p of place(e.leg, e.into ? t - e.leg.duration : t)) { p.event = index; pieces.push(p); }
    if (e.ref) actor.raise[e.ref[0]][e.ref[1]] += e.shift;
  });
  actor.pieces = withRests(pieces, actor.home);
  if (actor.depot) {                   // parked in the depot: not drawn here
    for (const p of actor.pieces) if (p.type === 'rest' && Math.hypot(p.x0 - actor.home.x, p.z0 - actor.home.z) < DEPOT_HIDE_M) p.hidden = true;
  }
  return actor;
}

// An assembled actor is acceptable when its legs do not overlap, none starts before the aircraft stops, and every
// work window is still long enough for the lift.
function acceptable(actor) {
  if (actor.broken) return false;
  let end = -Infinity;
  for (const p of actor.pieces) {
    if (p.type === 'rest') continue;
    if (p.t0 < end - 1e-9 || p.t0 < actor.earliest || p.t1 > actor.latest) return false;
    end = p.t1;
  }
  if (actor.depot) {                   // a trip in must arrive by its limit, a trip out must not leave before its limit
    for (const e of actor.events) {
      if (e.limit !== undefined && (e.into ? e.arrive > e.limit + 1e-6 : e.start < e.limit - 1e-6)) return false;
    }
  }
  return actor.raise.every(w => w[1] - w[0] >= 2 * actor.rise + 2);
}

function planActor(kind, ctx, record) {
  const home = homeOf(record);
  if (!home) return null;
  const {frame, st, S, hi, arrives, departs, seed, id} = ctx;
  const carts = home.carts;
  const pose = servicePose(kind, st, carts);
  const stay = note => staticActor(kind, home, note);
  if (!pose) return stay('no station');
  if (!clearOfAircraft(kind, frame, st, pose, carts)) return stay('service pose overlaps the aircraft');
  const legs = legsFor(kind, frame, st, pose, home, carts);
  const delay = DELAY_S[kind] * (1 + JITTER * noise(seed, id, kind, 'delay'));
  const scale = noise(seed, id, kind, 'hold') * HOLD_JITTER + 1;
  const [holdA, holdB] = (HOLD_S[kind] ?? [0, 0]).map(h => h * scale);
  const rise = RISE_S[kind] ?? 0;
  const atPose = legs.distance < HOME_EPSILON_M;
  const tIn = atPose ? 0 : legs.into.duration, tOut = atPose ? 0 : legs.out.duration;
  const aStart = S + delay + tIn, bEnd = hi - tOut - LEAVE_SLACK_S - (kind === 'stairs' ? ctx.busReserve : 0);
  const actor = staticActor(kind, home, null);
  actor.rise = rise;
  actor.sill = kind === 'stairs' ? st.door1.sill : kind === 'beltloader' ? st.holdAft?.sill ?? 0 : 0;
  actor.earliest = S + 2; actor.latest = hi;
  const go = (leg, t, into, ref = null) => actor.events.push({leg, t, into, ref, shift: 0});
  if (kind === 'gpu') {
    if (bEnd - aStart < MIN_HOLD_S) return stay('occupancy too short');
    if (!atPose) { go(legs.into, aStart, true); go(legs.out, bEnd, false); }
  } else if (kind === 'stairs') {
    const windows = layout({aStart, bEnd, arrives, departs, holdA, holdB, rise, gapNeed: tIn + tOut + SESSION_GAP_S});
    if (!windows.length) return stay('occupancy too short');
    actor.windows = windows;
    windows.forEach((w, i) => { if (!atPose) { go(legs.into, w[0], true, [i, 0]); go(legs.out, w[1], false, [i, 1]); } });
  } else if (kind === 'beltloader') {
    const windows = layout({aStart, bEnd, arrives, departs, holdA, holdB, rise, gapNeed: 2 * rise + SESSION_GAP_S});
    if (!windows.length) return stay('occupancy too short');
    actor.windows = windows;
    if (!atPose) { go(legs.into, aStart, true, [0, 0]); go(legs.out, bEnd, false, [windows.length - 1, 1]); }
  } else if (kind === 'baggage') {
    if (atPose) return stay('home at the service pose');
    // Between the unloading and the loading the train drives to the baggage hall and back.
    const hallLocal = [pose.T[0] - pose.approach, Math.sign(pose.T[1]) * (st.span / 2 + HALL_DISTANCE_M)];
    const hallWorld = frame.world(hallLocal[0], hallLocal[1]);
    const hall = {x: hallWorld[0], z: hallWorld[1], heading: bearing(hallWorld[0] - legs.A[0], hallWorld[1] - legs.A[1]), carts};
    const trip = legsFor(kind, frame, st, pose, hall, carts);
    const windows = layout({aStart, bEnd, arrives, departs, holdA, holdB, rise: 0,
      gapNeed: trip.into.duration + trip.out.duration + HALL_MIN_S});
    if (!windows.length) return stay('occupancy too short');
    go(legs.into, windows[0][0], true);
    if (windows.length === 2) {
      go(trip.out, windows[0][1], false);
      go(trip.into, windows[1][0], true);
    }
    go(legs.out, windows.at(-1)[1], false);
  }
  return assemble(actor);
}

// The pushback tug: it drives to the nose before `end`, is carried by the aircraft's own pose during the pushback,
// then drives home from wherever the aircraft left it.
function planTug(ctx, record, pushback) {
  const home = homeOf(record);
  if (!home) return null;
  const {frame, st, E, seed, id} = ctx;
  const pose = servicePose('tug', st, 0);
  const actor = staticActor('tug', home, null);
  if (!clearOfAircraft('tug', frame, st, pose, 0)) { actor.note = 'service pose overlaps the aircraft'; return actor; }
  const legs = legsFor('tug', frame, st, pose, home, 0);
  const ready = TUG_READY_S * (1 + 0.2 * noise(seed, id, 'tug', 'ready'));
  if (E - ready - legs.into.duration < ctx.S + 2) { actor.note = 'occupancy too short'; return actor; }
  Object.assign(actor, {pose, towFront: pose.T[0], pushStart: E, pushEnd: E + pushback, attached: true,
    outReady: false, outFor: null, outPieces: null, earliest: ctx.S + 2, latest: Infinity});
  actor.events.push({leg: legs.into, t: E - ready, into: true, ref: null, shift: 0});
  return assemble(actor);
}

// The tug's way home from the aircraft pose at the end of the pushback, built once for that pose.
// The aircraft pose at `pushEnd` is constant for a plan and a sampler, so it is built once (cached by a flag and the
// sampler's identity, no key string per sample).
function tugOut(plan, actor, aircraft) {
  if (actor.outReady && actor.outFor === aircraft) return actor.outPieces;
  const craft = aircraftPose(plan, aircraft, actor.pushEnd, craftScratch);
  const frame = makeFrame(...noseGearWorld(plan.st, craft), craft.heading);
  const legs = legsFor('tug', frame, plan.st, actor.pose, actor.home, 0);
  actor.outReady = true; actor.outFor = aircraft;
  actor.outPieces = withRests(place(legs.out, actor.pushEnd), {x: legs.T[0], z: legs.T[1], heading: legs.heading});
  return actor.outPieces;
}
function noseGearWorld(st, craft) {
  return [craft.x + Math.sin(craft.heading) * st.noseOffset, craft.z - Math.cos(craft.heading) * st.noseOffset];
}

// ---------------------------------------------------------------------------------------------- conflicts
// Vehicles of one stand must never overlap. The home slots are clear of each other and the service poses are clear
// of each other, but two vehicles can meet on the way. The pass samples the plan every CHECK_STEP_S, and for the first
// conflict tries to move the lower-priority mover's leg earlier or later in steps (within the earliest start and the
// home deadline), keeping a shift only if it lowers the number of conflicting samples. A mover that cannot be separated stays at home.
const CHECK_STEP_S = 0.5;
const PRIORITY = {baggage: 0, beltloader: 1, stairs: 2, gpu: 3, tug: 4, bus: 5, bowser: 6, catering: 7};
const SHIFTS_S = [2, 4, 6, 8, 12, 16, 24, 32, 48, 64, 96];
const MAX_PASSES = 40;

// The poses of all actors at increasing times, for the conflict pass and the cones: the same poses as sampleTurnaround gives (only x, z,
// heading, visible and road are filled), but an actor that stands in a rest piece is not evaluated again. `bounds[i]` follows `out[i]`.
function makeScanner(plan) {
  const actors = plan.actors, n = actors.length, cursor = new Int32Array(n).fill(-1);
  const out = actors.map(a => ({kind: a.kind, x: 0, z: 0, heading: 0, carts: a.kind === 'baggage' ? a.carts : 0, moving: false, beacon: false,
    raise: 0, tow: 0, visible: true, flash: false, road: false}));
  const bounds = actors.map(() => [0, 0, 0]);
  const at = t => {
    for (let i = 0; i < n; i++) {
      const a = actors[i], o = out[i];
      if (a.kind === 'tug' && a.attached) { samplePose(plan, a, t, o, null); boundOf(o, bounds[i]); continue; }
      const pieces = a.pieces;
      let k = cursor[i] < 0 ? 0 : cursor[i];
      while (k + 1 < pieces.length && pieces[k + 1].t0 <= t) k++;
      const piece = pieces[k];
      if (k === cursor[i] && piece.type === 'rest') continue;
      cursor[i] = k;
      pieceState(piece, t, o);
      if (!a.depot || !(o.heading > -Math.PI && o.heading <= Math.PI)) o.heading = wrap(o.heading);
      boundOf(o, bounds[i]);
    }
  };
  return {out, bounds, at};
}
function boundOf(p, out) {
  const {length, width, shift} = sizeOf(p.kind, p.carts);
  out[0] = p.x + Math.sin(p.heading) * shift; out[1] = p.z - Math.cos(p.heading) * shift;
  out[2] = Math.hypot(length, width) / 2;
}
// {count, time, a, b}: the number of conflicting samples and the first conflict, sampled while some vehicle is moving.
function scanConflicts(plan, limit) {
  const result = {count: 0, time: NaN, a: -1, b: -1};
  if (plan.actors.length < 2) return result;
  const spans = [], stop = [plan.frame.x, plan.frame.z];
  for (const a of plan.actors) for (const p of a.pieces) {
    if (p.type === 'rest') continue;
    const w = activeSpan(p, stop);
    if (w) spans.push([w[0], Math.min(w[1], limit)]);
  }
  spans.sort((x, y) => x[0] - y[0]);
  const merged = [];
  for (const s of spans) {
    if (s[1] <= s[0]) continue;
    if (merged.length && s[0] <= merged.at(-1)[1]) merged.at(-1)[1] = Math.max(merged.at(-1)[1], s[1]);
    else merged.push([s[0], s[1]]);
  }
  const scan = makeScanner(plan), out = scan.out, bounds = scan.bounds;
  for (const [lo, hi] of merged) {
    for (let t = lo; t <= hi; t += CHECK_STEP_S) {
      scan.at(t);
      let hit = false;
      for (let i = 0; i < out.length && !hit; i++) {
        if (!out[i].visible) continue;
        for (let j = i + 1; j < out.length; j++) {
          if (!out[j].visible) continue;
          const dx = bounds[i][0] - bounds[j][0], dz = bounds[i][1] - bounds[j][1], r = bounds[i][2] + bounds[j][2];
          if (dx * dx + dz * dz >= r * r || !footprintsOverlap(footprintOf(out[i]), footprintOf(out[j]))) continue;
          hit = true;
          if (result.count === 0) { result.time = t; result.a = i; result.b = j; }
          break;
        }
      }
      if (hit) result.count++;
    }
  }
  roadHeadway(plan, result, stop);
  return result;
}

// The part of a piece that can touch anything at the stand: all of it, except a road run, which counts only within STAND_ZONE_M
// of the stand (far from it a depot vehicle meets only another depot vehicle: roadHeadway).
function activeSpan(p, stop, zone = STAND_ZONE_M) {
  if (!p.road) return [p.t0, p.t1];
  const cache = p.nz ??= {};
  if (cache[zone] === undefined) {
    const pts = p.path.pts, cum = p.path.cum;
    let first = -1, last = -1;
    for (let i = 0; i < pts.length; i++) if (dist(pts[i], stop) < zone) { if (first < 0) first = i; last = i; }
    cache[zone] = first < 0 ? null : [
      tableTime(p.table, Math.max(0, first ? Math.max(cum[first - 1], cum[first] - 2 * zone) : 0)),
      tableTime(p.table, last < pts.length - 1 ? Math.min(cum[last + 1], cum[last] + 2 * zone) : p.path.length)];
  }
  const w = cache[zone];
  return w ? [p.t0 + w[0], p.t0 + w[1]] : null;
}

// Two depot vehicles on a road follow each other at ROAD_HEADWAY_M at least when they head the same way (opposite lanes never meet).
const headA = {}, headB = {};
function roadHeadway(plan, result, stop) {
  const movers = plan.actors.filter(a => a.depot && a.events.length);
  if (movers.length < 2) return;
  for (let m = 0; m < movers.length; m++) for (let n = m + 1; n < movers.length; n++) {
    const a = movers[m], b = movers[n];
    for (const pa of a.pieces) {
      if (!pa.road) continue;
      for (const pb of b.pieces) {
        if (!pb.road) continue;
        const lo = Math.max(pa.t0, pb.t0), hi = Math.min(pa.t1, pb.t1);
        for (let t = lo; t <= hi; t += ROAD_STEP_S) {
          samplePose(plan, a, t, headA, null); samplePose(plan, b, t, headB, null);
          if (!headA.road || !headB.road || dist([headA.x, headA.z], stop) < STAND_ZONE_M || dist([headB.x, headB.z], stop) < STAND_ZONE_M) continue;
          if (Math.hypot(headA.x - headB.x, headA.z - headB.z) >= ROAD_HEADWAY_M || Math.cos(headA.heading - headB.heading) < 0.5) continue;
          if (result.count === 0) { result.time = t; result.a = plan.actors.indexOf(a); result.b = plan.actors.indexOf(b); }
          result.count++;
        }
      }
    }
  }
}
const footprintOf = p => vehicleFootprint(p.kind, p.x, p.z, p.heading, p.carts);

function settle(plan) {
  const movers = plan.actors.filter(a => a.events.length);
  if (movers.length < 1 || plan.actors.length < 2) return;
  let state = scanConflicts(plan, plan.end);
  for (let pass = 0; pass < MAX_PASSES && state.count > 0; pass++) {
    const involved = [plan.actors[state.a], plan.actors[state.b]].filter(a => a.events.length)
      .sort((a, b) => a.priority - b.priority);
    let improved = false;
    for (const actor of involved) {
      const piece = findPiece(actor.pieces, state.time);
      if (piece.type === 'rest' || piece.event === undefined) continue;
      const event = actor.events[piece.event];
      const kept = event.shift;
      for (const step of SHIFTS_S.flatMap(s => [-s, s])) {
        event.shift = kept + step;
        assemble(actor);
        if (acceptable(actor)) {
          const next = scanConflicts(plan, plan.end);
          if (next.count < state.count) { state = next; improved = true; break; }
        }
      }
      if (!improved) { event.shift = kept; assemble(actor); }
      if (improved) break;
    }
    if (!improved) {
      // Nothing separates them: the mover that gives way stays at its home.
      const give = involved.find(a => a.depot && a.events.length) ?? involved.find(a => a.events.length && a.kind !== 'tug') ?? involved[0];
      if (!give) break;
      give.events.length = 0; give.windows = [];
      give.note = give.depot ? 'conflict: stays at the depot' : 'conflict: stays at home';
      assemble(give);
      state = scanConflicts(plan, plan.end);
    }
  }
}

// ---------------------------------------------------------------------------------------------- depot vehicles
// Buses, fuel bowsers and catering trucks come from a depot along the apron service roads (apron-roads.js) and go back. A trip is
// one leg: depot parking pose, the lane line of the road route to the stand's head point, the local approach (the same visibility
// graph that keeps the stage 1 vehicles out of the wings and the tail corridor) to the approach point A, then the service pose
// (and the same way back). The speed along it comes from a table: the road limit, the access limit near the stand, the
// vehicle limit near the aircraft and the bends. Giving way at a taxiway crossing is baked into the leg for its start time.
//
// Service poses in the aircraft frame (f ahead of the nose-wheel stop, l left), all ESTIMATES:
// - bus: parallel to the fuselage on the left, 1 m beyond the foot of the stairs and ahead of the stairs' turning circle, facing aft; it
//   drives in nose first and leaves in reverse to A, then forward. A second bus stands BUS_QUEUE_GAP_M ahead of the first.
// - bowser: parallel to the fuselage on the right, ahead of the wing and outside the ground-power unit, its rear
//   BOWSER_CATERING_GAP_M ahead of the catering truck, facing aft, in and out like the bus.
// - catering: at the forward right door, perpendicular to the fuselage, rear to the door, facing out; it backs in and leaves forward.
function depotPose(kind, st, k = 0) {
  const half = st.fuselage / 2, [vl, vw] = SIZE[kind];
  switch (kind) {
    case 'bus': {
      const foot = half + STAIRS_GAP_M + SIZE.stairs[0] + STAIRS_FOOT_OUT_M;
      // Ahead of the circle the stairs sweep when they turn at their own approach point, so that they can come and go with the bus parked.
      const shift = reachOf('stairs', 0) + TURN_CLEAR_M + vl / 2 + BUS_STAIRS_CLEAR_M;
      return {T: [st.door1.f + shift + k * (vl + BUS_QUEUE_GAP_M), foot + BUS_FOOT_GAP_M + vw / 2], yaw: Math.PI, docking: 'forward', approach: APPROACH_M};
    }
    case 'bowser':
      return {T: [st.door1R.f + SIZE.catering[1] / 2 + BOWSER_CATERING_GAP_M + vl / 2,
        -(half + GPU_GAP_M + SIZE.gpu[1] + BOWSER_GPU_GAP_M + vw / 2)], yaw: Math.PI, docking: 'forward', approach: APPROACH_M};
    case 'catering':
      return {T: [st.door1R.f, -(half + CATERING_GAP_M + vl / 2)], yaw: Math.PI / 2, docking: 'reverse', approach: APPROACH_M};
    default: return null;
  }
}

function nearestOnPath(path, x, z) {
  let best = {gap: Infinity, s: 0};
  for (let i = 0; i < path.pts.length - 1; i++) {
    const a = path.pts[i], b = path.pts[i + 1], ex = b[0] - a[0], ez = b[1] - a[1], el = ex * ex + ez * ez;
    const t = el > 0 ? clamp01(((x - a[0]) * ex + (z - a[1]) * ez) / el) : 0;
    const gap = Math.hypot(x - (a[0] + ex * t), z - (a[1] + ez * t));
    if (gap < best.gap) best = {gap, s: path.cum[i] + t * Math.sqrt(el)};
  }
  return best;
}

// The route's lane line and the local approach as one list of points with limits and keep flags, for the leg between a depot and A.
function tripPoints(route, depot, approach, into, snap) {
  const rp = route.points, m = rp.length, D = [depot.x, depot.z];
  const points = [], lims = [], keep = [];
  const add = (p, lim, hold) => { points.push(p); lims.push(lim); keep.push(hold); };
  if (into) {
    if (!snap) add(D, ACCESS_SPEED_MPS, 0);
    for (let k = 0; k < m; k++) add(k === 0 && snap ? D : rp[k], route.lim[k], k >= 1 && k <= m - 2 ? 1 : 0);
    for (let k = 1; k < approach.length; k++) add(approach[k], VEHICLE_MAX_SPEED_MPS, 0);
  } else {
    for (let k = approach.length - 1; k >= 1; k--) add(approach[k], VEHICLE_MAX_SPEED_MPS, 0);
    for (let k = 0; k < m; k++) add(k === m - 1 && snap ? D : rp[k], route.lim[k], k >= 1 && k <= m - 2 ? 1 : 0);
    if (!snap) add(D, ACCESS_SPEED_MPS, 0);
  }
  return {points, lims, keep};
}

// The road route of a kind to the stand: {nd, alt}. Without a `clearance` callback place edges are not used at all (nd is the best route
// without them). With one, nd is the best route (it avoids place edges when it can) and alt, when nd passes a place, is the best route
// without any, if there is one. Null with a note when the kind has no route.
function depotRoute(ctx, kind, notes) {
  const {roads, key, clearance} = ctx;
  const nd = clearance ? roads.nearestDepot(kind, key) : roads.nearestDepot(kind, key, {clear: true});
  if (!nd) {
    notes.push(!clearance && roads.nearestDepot(kind, key)
      ? `${kind}: the only road route passes a place edge and there is no clearance callback`
      : `${kind}: no road route from a depot to the stand`);
    return null;
  }
  const alt = clearance && nd.used ? roads.nearestDepot(kind, key, {clear: true}) : null;
  return {nd, alt};
}

// Everything about one parked place of one depot vehicle that does not depend on the clock: the two legs (without any wait at a
// crossing) and where the crossings lie in them.
function depotGeometry(kind, ctx, pose, route) {
  const {frame, st} = ctx, {nd, alt} = route;
  if (!clearOfAircraft(kind, frame, st, pose, 0)) return {note: 'service pose overlaps the aircraft'};
  const T = frame.world(pose.T[0], pose.T[1]), Al = approachPoint(kind, st, pose, 0), A = frame.world(Al[0], Al[1]);
  const heading = frame.h + pose.yaw, clear = ROUTE_CLEAR_M + sizeOf(kind, 0).width / 2;
  const depot = {x: nd.depot.x, z: nd.depot.z, heading: wrap((Number.isFinite(nd.depot.heading) ? nd.depot.heading : 0) * radians)};
  const geo = {kind, pose, T, A, heading, depot, nd, base: {}, marks: {}, footprint: vehicleFootprint(kind, T[0], T[1], heading, 0), alt: null};
  // The same trips on the route without place edges, built when a place is not free (see addVisit).
  if (alt) geo.makeAlt = () => (geo.alt ??= depotGeometry(kind, ctx, pose, {nd: alt, alt: null}));
  for (const into of [true, false]) {
    const route = into ? nd.route : nd.back, head = into ? route.points.at(-1) : route.points[0];
    const local = routeAround(st, frame.local(head[0], head[1]), Al, clear).map(p => frame.world(p[0], p[1]));
    local[0] = [head[0], head[1]];
    const snap = dist([depot.x, depot.z], into ? route.points[0] : route.points.at(-1)) < DEPOT_SNAP_M;
    const run = tripPoints(route, depot, local, into, snap);
    const roadOp = {points: run.points, lims: run.lims, keep: run.keep, reverse: false, sharp: ROAD_SHARP_RAD};
    let ops;
    if (into) {
      if (pose.docking === 'forward') { roadOp.points.push(T); roadOp.lims.push(VEHICLE_MAX_SPEED_MPS); roadOp.keep.push(0); ops = [roadOp]; }
      else ops = [roadOp, {points: [A, T], reverse: true}];
    } else if (pose.docking === 'forward') ops = [{points: [T, A], reverse: true}, roadOp];
    else { roadOp.points.unshift(T); roadOp.lims.unshift(VEHICLE_MAX_SPEED_MPS); roadOp.keep.unshift(0); ops = [roadOp]; }
    const leg = into ? makeLeg(depot.heading, ops, heading, ROAD_SPEED_MPS) : makeLeg(heading, ops, depot.heading, ROAD_SPEED_MPS);
    const marks = [];
    for (const [list, place] of [[route.crossings, false], [route.places ?? [], true]]) list.forEach(c => {
      leg.pieces.forEach((piece, index) => {
        if (!piece.table) return;
        const hit = nearestOnPath(piece.path, c.x, c.z);
        if (hit.gap < MARK_GAP_M) marks.push({piece: index, s: hit.s, x: c.x, z: c.z, place, hold: null});
      });
    });
    marks.sort((a, b) => a.piece - b.piece || a.s - b.s);
    for (const m of marks) m.hold = holdPoint(leg.pieces, m);
    geo.base[into ? 'in' : 'out'] = leg; geo.marks[into ? 'in' : 'out'] = marks;
  }
  return geo;
}

// The path between two distances of a road piece, as a new road piece (its own table, from rest to rest).
function cutPiece(piece, s0, s1) {
  const {path} = piece, pts = [], lim = [], tmp = {};
  const limitAt = s => { let j = 0; while (j < path.cum.length - 2 && path.cum[j + 1] <= s) j++; return path.lim[j]; };
  const at = s => { pathAt(path, s, tmp); return [tmp.x, tmp.z]; };
  pts.push(at(s0)); lim.push(limitAt(s0));
  for (let i = 0; i < path.pts.length; i++) if (path.cum[i] > s0 + 1e-6 && path.cum[i] < s1 - 1e-6) { pts.push(path.pts[i]); lim.push(path.lim[i]); }
  pts.push(at(s1)); lim.push(limitAt(s1));
  const n = pts.length, cum = new Float64Array(n), hs = new Float64Array(n);
  for (let i = 1; i < n; i++) cum[i] = cum[i - 1] + dist(pts[i - 1], pts[i]);
  for (let i = 0; i < n; i++) {
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(n - 1, i + 1)];
    hs[i] = bearing(b[0] - a[0], b[1] - a[1]);
  }
  return roadPiece({pts, cum, hs, length: cum[n - 1], lim: Float64Array.from(lim), minRadius: Infinity}, ROAD_SPEED_MPS);
}

// Where a vehicle gives way for a mark (a crossing or a place): CROSSING_HOLD_M of road distance before it, as {piece, s} of the leg, or
// {start: true} when the road before the mark is shorter than that (the vehicle then waits where the trip starts: in its depot or at
// its stand). A hold point inside a piece that has no speed table (a reversing approach) moves back to that piece's start.
function holdPoint(pieces, m) {
  let remaining = CROSSING_HOLD_M, k = m.piece, s = m.s;
  while (remaining > s + 1e-9) {
    remaining -= s;
    do k--; while (k >= 0 && !pieces[k].path);
    if (k < 0) return {start: true};
    s = pieces[k].path.length;
  }
  const at = s - remaining;
  return {piece: k, s: pieces[k].table && at > 0.5 ? at : 0};
}

// The leg of a trip that starts at `tStart`, with the waits at the taxiway crossings that `clearance(x, z, radius, t0, t1)` asks for:
// a crossing that is not clear while the vehicle passes it (from CROSSING_LEAD_S before to CROSSING_TRAIL_S after) makes it stop
// CROSSING_HOLD_M of road distance short of it (or where the trip starts) and wait, in CROSSING_STEP_S steps, until the crossing is
// clear for the whole passage from a standing start. A place edge (a road piece that an aircraft overhangs) is checked the same way
// at its middle, with PLACE_RADIUS_M and the same hold distance.
// Null when it would wait longer than CROSSING_MAX_WAIT_S. Without a callback or marks it is the base leg.
function tripLeg(geo, into, tStart, clearance) {
  const base = geo.base[into ? 'in' : 'out'], marks = geo.marks[into ? 'in' : 'out'];
  if (!clearance || !marks.length) return base;
  // The working list: pieces of the leg, cut at hold points, with the waits; `base` is the index in the leg and `off` the distance
  // of the entry's start from the start of that piece.
  const work = base.pieces.map((piece, i) => ({piece, base: i, off: 0}));
  const entryAt = (index, s) => {
    for (let k = work.length - 1; k >= 0; k--) if (work[k].base === index && work[k].off <= s + 1e-9) return k;
    return -1;
  };
  const timeBefore = k => { let t = tStart; for (let j = 0; j < k; j++) t += work[j].piece.dur; return t; };
  for (const m of marks) {
    const k = entryAt(m.piece, m.s), entry = work[k], local = m.s - entry.off;
    const at = timeBefore(k) + tableTime(entry.piece.table, local);
    const radius = m.place ? PLACE_RADIUS_M : CROSSING_RADIUS_M;
    if (clearance(m.x, m.z, radius, at - CROSSING_LEAD_S, at + CROSSING_TRAIL_S)) continue;
    // The hold point: cut the piece that holds it there (a no-op at a piece start); the wait goes in front of the tail.
    let hold = 0;
    if (!m.hold.start) {
      const h = entryAt(m.hold.piece, m.hold.s), he = work[h], hs = m.hold.s - he.off;
      hold = h;
      if (hs > 0.5 && he.piece.table) {
        const tail = {piece: cutPiece(he.piece, hs, he.piece.path.length), base: he.base, off: he.off + hs};
        work[h] = {piece: cutPiece(he.piece, 0, hs), base: he.base, off: he.off};
        work.splice(h + 1, 0, tail);
        hold = h + 1;
      }
    }
    const markEntry = entryAt(m.piece, m.s), after = work[markEntry];
    let pass = tableTime(after.piece.table, m.s - after.off);
    for (let j = hold; j < markEntry; j++) pass += work[j].piece.dur;
    const t = timeBefore(hold);
    let wait = 0;
    while (wait <= CROSSING_MAX_WAIT_S && !clearance(m.x, m.z, radius, t + wait, t + wait + pass + CROSSING_TRAIL_S)) wait += CROSSING_STEP_S;
    if (wait > CROSSING_MAX_WAIT_S) return null;
    if (wait > 0) {
      const p = work[hold].piece;
      work.splice(hold, 0, {piece: {type: 'rest', road: true, dur: wait, x0: p.x0, z0: p.z0, h0: p.h0, x1: p.x0, z1: p.z0, h1: p.h0}, base: -1, off: 0});
    }
  }
  const pieces = work.map(e => e.piece);
  return {pieces, duration: pieces.reduce((sum, p) => sum + p.dur, 0)};
}

// A trip in, arriving by `arrive`: the start time and the leg. When it would be late, leaving earlier (not before `earliest`) is tried
// while it helps; a wait at a crossing absorbs the earlier start, and then a visit that may start `later` seconds late (a bowser, a
// catering truck) takes the arrival it can get, and any other is dropped. A crossing that stays blocked for longer than
// CROSSING_MAX_WAIT_S is passed later instead.
function planIn(geo, ctx, arrive, earliest, later = 0) {
  const limit = arrive + later;
  let depart = Math.max(earliest, arrive - geo.base.in.duration), best = null;
  for (let i = 0; i < MAX_PLAN_TRIES; i++) {
    const leg = tripLeg(geo, true, depart, ctx.clearance);
    if (!leg) {
      if (best) break;
      depart += 2 * CROSSING_STEP_S;
      if (depart + geo.base.in.duration > limit) return null;
      continue;
    }
    const at = depart + leg.duration;
    if (at <= arrive + 1e-6) return {depart, leg, arrive};
    if (best && at >= best.at - 1e-6) break;
    best = {depart, leg, at};
    if (depart <= earliest + 1e-6) break;
    depart = Math.max(earliest, depart - (at - arrive) - 0.5);
  }
  return best && best.at <= limit ? {depart: best.depart, leg: best.leg, arrive: best.at} : null;
}
// A trip out, starting at `depart` and home by `latest`: later when the crossing is blocked, earlier (not before `minDepart`) when it
// would be late and that helps.
function planOut(geo, ctx, depart, latest, minDepart) {
  let best = null;
  for (let i = 0; i < MAX_PLAN_TRIES; i++) {
    const leg = tripLeg(geo, false, depart, ctx.clearance);
    if (!leg) {
      if (best) break;
      depart += 2 * CROSSING_STEP_S;
      if (depart + geo.base.out.duration > latest) return null;
      continue;
    }
    const end = depart + leg.duration;
    if (end <= latest + 1e-6) return {depart, leg};
    if (best && end >= best.end - 1e-6) break;
    best = {depart, leg, end};
    depart -= end - latest + 0.5;
    if (depart < minDepart - 1e-6) break;
  }
  return null;
}

function depotActor(kind, geo, ctx, rise = 0) {
  const home = {x: geo.depot.x, z: geo.depot.z, heading: geo.depot.heading, carts: 0};
  const actor = staticActor(kind, home, null);
  Object.assign(actor, {depot: true, broken: false, rise, sill: kind === 'catering' ? ctx.st.door1R.sill : 0, geo,
    earliest: ctx.S - EARLY_START_S, latest: ctx.hi});
  return actor;
}
// One visit: the vehicle is at its pose from `in.arrive` to `out.depart`. Returns false (and a note) when a trip cannot be planned.
// The route may pass a place edge that is not free; the visit is then planned again on the route without place edges, if there is one.
function addVisit(actor, ctx, notes, want) {
  const primary = actor.geo;
  let failed = null;
  for (const geo of [primary, primary.makeAlt ? 'alt' : null]) {
    if (!geo) continue;
    const use = geo === 'alt' ? primary.makeAlt() : geo;
    if (use.note) break;
    const ins = planIn(use, ctx, want.arrive, actor.earliest, want.later ?? 0);
    if (!ins) { failed ??= `${actor.kind}: dropped, no way in on time`; continue; }
    const stay = Math.max(want.stay ?? 0, 0);
    const leaveAt = Math.max(want.leave, ins.arrive + stay);
    const outs = planOut(use, ctx, leaveAt, actor.latest, want.minLeave ?? leaveAt);
    if (!outs) { failed ??= `${actor.kind}: dropped, no way home in time`; continue; }
    const index = actor.windows.length;
    actor.windows.push([ins.arrive, outs.depart]);
    actor.events.push(
      {leg: ins.leg, t: ins.depart, into: true, ref: [index, 0], shift: 0, limit: ins.arrive, make: tt => tripLeg(use, true, tt, ctx.clearance)},
      {leg: outs.leg, t: outs.depart, into: false, ref: [index, 1], shift: 0, limit: want.minLeave ?? leaveAt, make: tt => tripLeg(use, false, tt, ctx.clearance)});
    return true;
  }
  const places = primary.marks.in.some(m => m.place) || primary.marks.out.some(m => m.place);
  notes.push(places && !primary.makeAlt ? `${actor.kind}: dropped, a place edge is not free and there is no other route` : failed ?? `${actor.kind}: dropped, no way in on time`);
  return false;
}

// A bus for every stand served by stairs: class C and larger always, class B only beyond WALK_LIMIT_M of road from the depot.
// Decided before the stage 1 vehicles are planned, because a bus that leaves after the last boarding must be home by the margin: the
// stairs' last window ends `reserve` seconds earlier.
function prepareBus(ctx, bridge, homes, notes) {
  const {st, sizeClass} = ctx;
  if (bridge?.docks || !(st.integralStairs || homes.stairs)) return null;
  const route = depotRoute(ctx, 'bus', notes);
  if (!route) return null;
  if (sizeClass === 'B' && route.nd.route.length <= WALK_LIMIT_M) return null;
  const count = sizeClass === 'D' || sizeClass === 'E' || sizeClass === 'F' ? 2 : 1;
  const geos = [];
  for (let k = 0; k < count; k++) {
    const geo = depotGeometry('bus', ctx, depotPose('bus', st, k), route);
    if (geo.note) { notes.push('bus: ' + geo.note); break; }
    geos.push(geo);
  }
  if (!geos.length) return null;
  const reserve = Math.max(...geos.map(g => g.base.out.duration)) + (geos.length - 1) * BUS_LEAVE_QUEUE_S + BUS_RESERVE_SLACK_S;
  return {geos, reserve};
}

function passengerSessions(plan, ctx) {
  const stairs = plan.actors.find(a => a.kind === 'stairs' && a.raise.length);
  const {S, hi, arrives, departs, st} = ctx;
  let windows = stairs?.raise, rise = stairs?.rise;
  if (!windows) {
    if (!st.integralStairs) return [];
    rise = RISE_S.stairs;
    windows = layout({aStart: S + DELAY_S.stairs, bEnd: hi - LEAVE_SLACK_S - ctx.busReserve, arrives, departs,
      holdA: HOLD_S.stairs[0], holdB: HOLD_S.stairs[1], rise, gapNeed: SESSION_GAP_S});
  }
  const {arr, dep} = splitWindows(windows, arrives, departs, HOLD_S.stairs[0] / (HOLD_S.stairs[0] + HOLD_S.stairs[1]));
  return [arr, dep].map(w => w && [w[0] + rise, w[1] - rise]).filter(w => w && w[1] > w[0]);
}

function planBuses(plan, ctx, job, notes) {
  const sessions = passengerSessions(plan, ctx);
  if (!sessions.length) return [];
  const K = job.geos.length, actors = [];
  job.geos.forEach((geo, k) => {
    const lead = (K - 1 - k);
    let list = sessions;
    if (sessions.length === 2) {
      const gap = sessions[1][0] - sessions[0][1];
      if (gap < geo.base.out.duration + geo.base.in.duration + BUS_AWAY_MARGIN_S) list = [[sessions[0][0], sessions[1][1]]];
    }
    const actor = depotActor('bus', geo, ctx);
    for (const [s0, s1] of list) {
      addVisit(actor, ctx, notes, {arrive: s0 - BUS_EARLY_S - lead * BUS_ARRIVE_QUEUE_S, leave: s1 + lead * BUS_LEAVE_QUEUE_S, early: BUS_EARLY_LEAVE_S, minLeave: s1 - BUS_EARLY_LEAVE_S});
    }
    actors.push(actor);
  });
  return actors;
}

function planBowser(plan, ctx, notes) {
  const {S, hi, seed, id} = ctx;
  const route = depotRoute(ctx, 'bowser', notes);
  if (!route) return null;
  const geo = depotGeometry('bowser', ctx, depotPose('bowser', ctx.st), route);
  if (geo.note) { notes.push('bowser: ' + geo.note); return null; }
  const actor = depotActor('bowser', geo, ctx);
  const arrive = S + FUEL_DELAY_S * (1 + JITTER * noise(seed, id, 'bowser', 'delay'));
  const hold = FUEL_S * (1 + HOLD_JITTER * noise(seed, id, 'bowser', 'hold'));
  const latestWork = hi - geo.base.out.duration - CROSSING_STEP_S - LEAVE_SLACK_S;
  const k = Math.min(1, (latestWork - arrive) / hold);
  if (k < MIN_SCALE || k * hold < FUEL_MIN_S) { notes.push('bowser: occupancy too short'); return null; }
  addVisit(actor, ctx, notes, {arrive, leave: arrive + k * hold, stay: k * hold, later: CROSSING_MAX_WAIT_S + 60});
  return actor;
}

function planCatering(plan, ctx, notes) {
  const {S, hi, seed, id, sizeClass} = ctx;
  if (sizeClass === 'B' || !ctx.departs || hi - S < CATERING_MIN_S) return null;
  if ((noise(seed, id, 'catering', 'share') + 1) / 2 >= CATERING_SHARE) return null;
  const route = depotRoute(ctx, 'catering', notes);
  if (!route) return null;
  const geo = depotGeometry('catering', ctx, depotPose('catering', ctx.st), route);
  if (geo.note) { notes.push('catering: ' + geo.note); return null; }
  const rise = RISE_S.catering, actor = depotActor('catering', geo, ctx, rise);
  const arrive = S + CATERING_DELAY_S * (1 + JITTER * noise(seed, id, 'catering', 'delay'));
  const hold = CATERING_S * (1 + HOLD_JITTER * noise(seed, id, 'catering', 'hold'));
  const latestWork = hi - geo.base.out.duration - CROSSING_STEP_S - LEAVE_SLACK_S;
  const k = Math.min(1, (latestWork - arrive - 2 * rise) / hold);
  if (k < MIN_SCALE) { notes.push('catering: occupancy too short'); return null; }
  addVisit(actor, ctx, notes, {arrive, leave: arrive + 2 * rise + k * hold, stay: 2 * rise + k * hold, later: CROSSING_MAX_WAIT_S + 60});
  return actor;
}

// The depot vehicles of a stand, added after the stage 1 conflict pass. A vehicle whose service pose overlaps the pose of another
// working vehicle, or whose every visit fails, is left out with a note.
function addDepotVehicles(plan, ctx, job, notes) {
  const added = [];
  const taken = plan.actors.filter(a => a.events.length && !a.depot).map(a => {
    const pose = servicePose(a.kind, ctx.st, a.carts);
    if (!pose) return null;
    const T = ctx.frame.world(pose.T[0], pose.T[1]);
    return {kind: a.kind, fp: vehicleFootprint(a.kind, T[0], T[1], ctx.frame.h + pose.yaw, a.carts)};
  }).filter(Boolean);
  const accept = actor => {
    if (!actor) return;
    if (!actor.events.length) { notes.push(actor.kind + ': no visit planned'); return; }
    const clash = taken.find(o => footprintsOverlap(o.fp, actor.geo.footprint));
    if (clash) { notes.push(`${actor.kind}: service pose overlaps the ${clash.kind}`); return; }
    taken.push({kind: actor.kind, fp: actor.geo.footprint});
    assemble(actor);
    added.push(actor);
  };
  if (job) for (const bus of planBuses(plan, ctx, job, notes)) accept(bus);
  if (ctx.departs) accept(planBowser(plan, ctx, notes));
  accept(planCatering(plan, ctx, notes));
  return added;
}

// ---------------------------------------------------------------------------------------------- jet bridge
function planBridge(ctx, record) {
  const {frame, st, S, hi, seed, id} = ctx;
  if (!record || !Array.isArray(record.rotunda) || !Array.isArray(record.cab) || !finite(...record.rotunda, ...record.cab)) return null;
  const R = record.rotunda, C = record.cab;
  const mapped = {yaw: bearing(C[0] - R[0], C[1] - R[1]), length: dist(R, C)};
  const bridge = {object: record.object ?? null, rotunda: R, mapped, rest: null, neutral: mapped, docks: false, dockStart: NaN, undockStart: NaN,
    dock: null, sill: st.door1.sill, reason: null};
  if (st.integralStairs) { bridge.reason = 'integral stairs'; return bridge; }
  const door = frame.world(st.door1.f, st.door1.l);
  const target = {yaw: bearing(door[0] - R[0], door[1] - R[1]), length: dist(R, door)};
  if (target.length < BRIDGE_MIN_M || target.length > BRIDGE_MAX_M) { bridge.reason = 'door out of range'; return bridge; }
  if (Math.abs(target.length - mapped.length) > BRIDGE_LENGTH_TOLERANCE_M) { bridge.reason = 'length tolerance'; return bridge; }
  if (Math.abs(wrap(target.yaw - mapped.yaw)) > BRIDGE_ANGLE_TOLERANCE_RAD) { bridge.reason = 'angle tolerance'; return bridge; }
  bridge.dock = target;
  // Neither the pose nor the sweep may enter the aircraft: the sweep is checked at its end and middle before the docking itself.
  const rects = obstacleRects(st).slice(0, 3);
  const guarded = rects.map(r => inflate(r, BRIDGE_GUARD_M));
  const tipOf = (g) => [R[0] + g.length * Math.sin(g.yaw), R[1] - g.length * Math.cos(g.yaw)];
  const bodyHits = (pose, margin) => {      // the centre line of the tunnel, from the rotunda to the cab
    const p = frame.local(R[0], R[1]), tip = tipOf(pose), q = frame.local(tip[0], tip[1]);
    return rects.some(r => segmentHitsRect(p, q, inflate(r, margin)));
  };
  const sweepHits = (from, strict) => {
    const path = {mapped: from, dock: target};
    for (let i = 0; i <= 60; i++) {
      const g = bridgeGeometry(path, i / 60), tip = tipOf(g);
      if (dist(tip, door) < 3 * BRIDGE_GUARD_M) continue;      // the last metre is the docking itself
      if (strict ? bodyHits(g, BRIDGE_GUARD_M) : (() => {
        const end = frame.local(tip[0], tip[1]), mid = frame.local(R[0] + g.length * .5 * Math.sin(g.yaw), R[1] - g.length * .5 * Math.cos(g.yaw));
        return guarded.some(r => inside(r, end) || inside(r, mid));
      })()) return true;
    }
    return false;
  };
  if (bodyHits(mapped, BRIDGE_GUARD_M) || sweepHits(mapped, false)) {
    const rest = restPose(bridge, frame, bodyHits, sweepHits, st);
    if (!rest) { bridge.dock = null; bridge.reason = 'sweep enters the aircraft'; return bridge; }
    bridge.rest = rest; bridge.neutral = rest;
  }
  const delay = DELAY_S.bridge * (1 + JITTER * noise(seed, id, 'bridge', 'delay'));
  const dockStart = S + delay, undockStart = hi - BRIDGE_DOCK_S;
  if (undockStart - (dockStart + BRIDGE_DOCK_S) < MIN_HOLD_S) { bridge.dock = null; bridge.reason = 'occupancy too short'; return bridge; }
  bridge.docks = true; bridge.dockStart = dockStart; bridge.undockStart = undockStart;
  return bridge;
}

// The candidate changes of a rest pose, the smallest first: [retract (m), swing (rad)] on a grid of 0.5 m and 1 degree, ranked by the
// larger share of its limit, then by the sum of the shares.
const REST_CHOICES = (() => {
  const list = [];
  for (let r = 0; r <= BRIDGE_REST_RETRACT_M + 1e-9; r += 0.5) for (let w = 0; w <= BRIDGE_REST_SWING_RAD + 1e-9; w += Math.PI / 180) {
    if (r === 0 && w === 0) continue;
    const x = r / BRIDGE_REST_RETRACT_M, y = w / BRIDGE_REST_SWING_RAD;
    list.push({r, w, rank: Math.max(x, y), sum: x + y});
  }
  return list.sort((a, b) => a.rank - b.rank || a.sum - b.sum || a.r - b.r);
})();

// The rest pose {yaw, length} of a bridge whose mapped pose or sweep meets the parked aircraft, or null when none within the limits is
// clear: the pose itself keeps BRIDGE_REST_GUARD_M off the aircraft, and the sweep from it to the door is clear.
function restPose(bridge, frame, bodyHits, sweepHits, st) {
  const {mapped, rotunda: R} = bridge;
  const lateral = yaw => frame.local(R[0] + mapped.length * Math.sin(yaw), R[1] - mapped.length * Math.cos(yaw))[1];
  const sign = Math.abs(lateral(mapped.yaw + 0.05)) >= Math.abs(lateral(mapped.yaw - 0.05)) ? 1 : -1;   // away from the nose-to-tail axis
  for (const c of REST_CHOICES) {
    const pose = {yaw: wrap(mapped.yaw + sign * c.w), length: mapped.length - c.r};
    if (pose.length < BRIDGE_MIN_M) continue;
    if (bodyHits(pose, BRIDGE_REST_GUARD_M) || sweepHits(pose, true)) continue;
    return pose;
  }
  return null;
}

// Yaw and length for the dock progress p in 0..1: telescope to the shorter of the two lengths, swing, telescope out. The bridge starts
// from its neutral pose: the mapped one, or the rest pose while an aircraft stands there that the mapped pose would meet.
function bridgeGeometry(bridge, p, out = {}) {
  const {dock} = bridge, mapped = bridge.neutral ?? bridge.mapped;
  if (!dock) { out.yaw = mapped.yaw; out.length = mapped.length; return out; }
  const short = Math.min(mapped.length, dock.length);
  const a = ease(p * 3), b = ease(p * 3 - 1), c = ease(p * 3 - 2);
  out.yaw = mapped.yaw + wrap(dock.yaw - mapped.yaw) * b;
  out.length = p < 1 / 3 ? mapped.length + (short - mapped.length) * a
    : p < 2 / 3 ? short : short + (dock.length - short) * c;
  return out;
}
function bridgeProgress(bridge, t) {
  if (!bridge.docks) return 0;
  return ease((t - bridge.dockStart) / BRIDGE_DOCK_S) * (1 - ease((t - bridge.undockStart) / BRIDGE_DOCK_S));
}

// ---------------------------------------------------------------------------------------------- props, people, status
// Everything below is built once per plan, after the conflict pass, and only read while sampling.
const emptyPeople = () => ({marshal: null, crew: [], passengers: []});

// A prop is {kind: 'chock'|'cone', x, z, heading, from, to} in world metres, radians and seconds of the day. A chock's
// heading is the way its sloped face points: towards the wheel it holds (the chock ahead of a wheel faces aft).
function planChocks(plan, af, from, to) {
  const {frame, st} = plan, props = [];
  const add = (f, l, off) => {
    for (const sign of [1, -1]) {
      const [x, z] = frame.world(f + sign * off, l);
      props.push({kind: 'chock', x, z, heading: wrap(frame.h + (sign > 0 ? Math.PI : 0)), from, to});
    }
  };
  add(0, 0, CHOCK_NOSE_OFFSET_M);
  if (Number.isFinite(af.mainGear) && Number.isFinite(af.track)) {
    const f = st.nose - af.mainGear * st.length;
    for (const l of [af.track / 2, -af.track / 2]) add(f, l, CHOCK_MAIN_OFFSET_M);
  }
  return props;
}

// Cone stations in the aircraft frame, in priority order: wingtips, nose, then by size class the tail or the tailplane tips
// (class C), or the tail and both engines (class D and up): 4, 5 and 6 cones. A station lists a few nudges ([df, dl]
// metres) tried in order when a vehicle would cross the first spot.
function coneStations(st, af, sizeClass) {
  const wing = st.span / 2 + CONE_WINGTIP_M, tipF = st.nose - TIP_CHORD_FRACTION * st.length;
  const along = (sign = 1) => [[0, 0], [3, 0], [-3, 0], [0, sign * 4], [0, sign * 8], [3, sign * 4], [-3, sign * 4]];
  const out = (sign, d) => [[0, 0], [0, sign * d], [0, sign * 2 * d], [2, sign * d], [-2, sign * d]];
  const list = [{p: [tipF, wing], alt: along(1)}, {p: [tipF, -wing], alt: along(-1)},
    {p: [st.nose + CONE_NOSE_AHEAD_M, CONE_NOSE_SIDE_M], alt: out(1, 1.5)}];
  const tail = {p: [st.tail - CONE_TAIL_BACK_M, 0], alt: [[0, 0], [-2, 0], [-4, 0], [0, 2], [0, -2]]};
  const tipTail = (st.tailplane.f0 + st.tailplane.f1) / 2, tailHalf = st.tailplane.half + CONE_TAILPLANE_M;
  if (sizeClass === 'B') list.push(tail);
  else if (sizeClass === 'D' || sizeClass === 'E' || sizeClass === 'F') {
    list.push(tail);
    if (af.engines >= 2 && Number.isFinite(af.engineStation) && Number.isFinite(af.engineOffset)) {
      const f = st.nose - af.engineStation * st.length - ENGINE_LENGTH_PER_DIAMETER * af.engineDiameter - CONE_ENGINE_BEHIND_M;
      const l = af.engineOffset + af.engineDiameter / 2 + CONE_ENGINE_BEHIND_M;
      list.push({p: [f, l], alt: along(1)}, {p: [f, -l], alt: along(-1)});
    }
  } else list.push({p: [tipTail, tailHalf], alt: out(1, 1.5)}, {p: [tipTail, -tailHalf], alt: out(-1, 1.5)});
  return list;
}

// Does a vehicle at `pose` cover the world point (x, z) with `margin` metres to spare?
function covers(pose, x, z, margin) {
  const {length, width, shift} = sizeOf(pose.kind, pose.carts), s = Math.sin(pose.heading), c = Math.cos(pose.heading);
  const dx = x - (pose.x + s * shift), dz = z - (pose.z - c * shift);
  return Math.abs(dx * s - dz * c) < length / 2 + margin && Math.abs(dx * c + dz * s) < width / 2 + margin;
}

// Keep, for every station, the first candidate spot that no vehicle passes over (or rests on) between `from` and `to`; a
// station with no free spot loses its cone. The vehicles stand still between moves, so the sampling is 0.5 s while
// something drives plus the edges of each move.
function surviving(plan, stations, from, to) {
  const times = [from, to];
  const stop = [plan.frame.x, plan.frame.z];
  for (const a of plan.actors) for (const p of a.pieces) {
    if (p.type === 'rest') continue;
    const w = activeSpan(p, stop, CONE_ZONE_M);
    if (!w) continue;
    const lo = Math.max(from, w[0]), hi = Math.min(to, w[1]);
    if (hi < lo) continue;
    for (let t = lo; t < hi; t += CHECK_STEP_S) times.push(t);
    times.push(lo, hi);
  }
  const spots = stations.map(s => s.alt.map(([df, dl]) => {
    const [x, z] = plan.frame.world(s.p[0] + df, s.p[1] + dl);
    return {x, z, hit: false};
  })), scan = makeScanner(plan), out = scan.out, live = [];
  times.sort((x, y) => x - y);
  let reach = 0;
  for (const list of spots) for (const spot of list) reach = Math.max(reach, dist([spot.x, spot.z], stop));
  for (const t of times) {
    scan.at(t);
    // The vehicles that can reach a spot at all (a visible one near the stand), with what `covers` needs of each.
    live.length = 0;
    for (const p of out) {
      if (p.visible === false) continue;
      const {length, width, shift} = sizeOf(p.kind, p.carts), r = Math.hypot(length / 2 + CONE_CLEAR_M, width / 2 + CONE_CLEAR_M) + Math.abs(shift);
      if (dist([p.x, p.z], stop) > reach + r) continue;
      live.push(p);
    }
    if (!live.length) continue;
    for (const list of spots) for (const spot of list) {
      if (spot.hit) continue;
      for (const p of live) if (covers(p, spot.x, spot.z, CONE_CLEAR_M)) { spot.hit = true; break; }
    }
  }
  const cones = [];
  for (const list of spots) {
    const free = list.find(s => !s.hit);
    if (free) cones.push({kind: 'cone', x: free.x, z: free.z, heading: plan.frame.h, from, to});
  }
  return cones;
}

// The work periods of a lifting vehicle, split into the arrival's and the departure's: {arr, dep} of [from, to] or null.
function splitWindows(windows, arrives, departs, fraction) {
  const none = {arr: null, dep: null};
  if (!windows.length) return none;
  if (windows.length >= 2) return {arr: windows[0], dep: windows.at(-1)};
  const w = windows[0];
  if (arrives && departs) { const mid = w[0] + fraction * (w[1] - w[0]); return {arr: [w[0], mid], dep: [mid, w[1]]}; }
  return arrives ? {arr: w, dep: null} : {arr: null, dep: w};
}

// The spot of a crew member beside a vehicle at its service pose, on the side farther from the aircraft, facing it.
function crewSpot(plan, kind, carts, from, to, at) {
  const {frame, st} = plan, pose = servicePose(kind, st, carts);
  if (!pose) return null;
  const [vl, vw] = kind === 'baggage' ? [0, SIZE.cart[1]] : SIZE[kind];
  const T = frame.world(pose.T[0], pose.T[1]), hv = frame.h + pose.yaw, s = Math.sin(hv), c = Math.cos(hv);
  const lat = vw / 2 + CREW_SIDE_M;
  let best = null, bestGap = -1;
  for (const sign of [1, -1]) {
    const p = [T[0] + sign * lat * c, T[1] + sign * lat * s];
    const q = frame.local(p[0], p[1]);
    const gap = Math.min(...obstacleRects(st).slice(0, 3).map(r => gapTo(r, q)));
    if (gap > bestGap) { best = p; bestGap = gap; }
  }
  return {x: best[0], z: best[1], heading: wrap(bearing(T[0] - best[0], T[1] - best[1])), from, to, at};
}

function planPeople(plan, ctx) {
  const {frame, st, S, E, arrives, departs} = ctx, people = emptyPeople();
  if (arrives && !plan.bridge) {
    const [x, z] = frame.world(st.nose + MARSHAL_AHEAD_M, 0);
    people.marshal = {x, z, heading: wrap(frame.h + Math.PI), from: S - MARSHAL_LEAD_S, to: S + CHOCKS_ON_S};
  }
  const stairsServe = plan.actors.find(a => a.kind === 'stairs' && a.windows.length);
  for (const a of plan.actors) {
    const add = (from, to, at) => { const spot = crewSpot(plan, a.kind, a.carts, from, to, at); if (spot) people.crew.push(spot); };
    if (a.kind === 'gpu' && a.events.length >= 2) {
      const [e0, e1] = [a.events[0], a.events.at(-1)];
      add(e0.t + e0.shift, e1.t + e1.shift, 'gpu');
    } else if (a.kind === 'stairs' || a.kind === 'beltloader') {
      for (const w of a.raise) add(w[0], w[1], a.kind);
    } else if (a.kind === 'tug' && a.events.length) add(a.events[0].t + a.events[0].shift, a.pushStart, 'tug');
  }
  // Passengers walk door 1 -> down the stairs -> a point beside the stairs' foot, only at a remote stand with stairs.
  if (stairsServe && !plan.bridge?.docks) {
    const half = st.fuselage / 2, f = st.door1.f;
    const foot = half + STAIRS_GAP_M + SIZE.stairs[0] + STAIRS_FOOT_OUT_M;
    const down = [[f, half + 0.3], [f, half + STAIRS_GAP_M + SIZE.stairs[0] * 0.5], [f, half + STAIRS_GAP_M + SIZE.stairs[0]],
      [f + STAIRS_FOOT_BESIDE_M, foot]].map(p => frame.world(p[0], p[1]));
    const {arr, dep} = splitWindows(stairsServe.raise, arrives, departs, HOLD_S.stairs[0] / (HOLD_S.stairs[0] + HOLD_S.stairs[1]));
    const rise = stairsServe.rise;
    if (arr) people.passengers.push({path: down, from: arr[0] + rise, to: arr[1] - rise, direction: 'off'});
    if (dep) people.passengers.push({path: down.slice().reverse(), from: dep[0] + rise, to: dep[1] - rise, direction: 'on'});
  }
  return people;
}

// The status periods in priority order, and the span in which the stand is being worked.
function planPhases(plan, ctx, tugReady) {
  const {S, E, arrives, departs} = ctx, phases = [], work = [];
  const push = (label, w) => { if (w && w[1] > w[0]) { phases.push({label, from: w[0], to: w[1]}); work.push(w); } };
  if (departs) {
    phases.push({label: 'Pushback', from: E, to: E + plan.pushSeconds});
    phases.push({label: 'Ready for pushback', from: tugReady, to: E});
  }
  const b = plan.bridge;
  let people;
  if (b?.docks) people = splitWindows([[b.dockStart + BRIDGE_DOCK_S, b.undockStart]], arrives, departs,
    HOLD_S.stairs[0] / (HOLD_S.stairs[0] + HOLD_S.stairs[1]));
  else {
    const stairs = plan.actors.find(a => a.kind === 'stairs');
    people = splitWindows(stairs?.raise ?? [], arrives, departs, HOLD_S.stairs[0] / (HOLD_S.stairs[0] + HOLD_S.stairs[1]));
  }
  const belt = plan.actors.find(a => a.kind === 'beltloader');
  const bags = splitWindows(belt?.raise ?? [], arrives, departs, 0.5);
  push('Deplaning', people.arr); push('Boarding', people.dep);
  push('Unloading bags', bags.arr); push('Loading bags', bags.dep);
  push('Fuelling', plan.actors.find(a => a.kind === 'bowser')?.raise[0]);
  push('Catering', plan.actors.find(a => a.kind === 'catering')?.raise[0]);
  const gpu = plan.actors.find(a => a.kind === 'gpu');
  if (gpu?.events.length >= 2) work.push([gpu.events[0].t + gpu.events[0].shift, gpu.events.at(-1).t + gpu.events.at(-1).shift]);
  const order = ['Pushback', 'Ready for pushback', 'Deplaning', 'Boarding', 'Unloading bags', 'Loading bags', 'Fuelling', 'Catering'];
  phases.sort((x, y) => order.indexOf(x.label) - order.indexOf(y.label));
  const from = work.length ? Math.min(...work.map(w => w[0])) : NaN, to = work.length ? Math.max(...work.map(w => w[1])) : NaN;
  return {phases, servicing: [from, departs ? E : to], occupancyEnd: departs ? E + plan.pushSeconds : E};
}

function decorate(plan, ctx, af) {
  const {S, E, hi, departs} = ctx;
  plan.arrives = ctx.arrives; plan.departs = departs;
  plan.props = []; plan.people = emptyPeople();
  plan.status = {phases: [], servicing: [NaN, NaN], occupancyEnd: NaN};
  if (!plan.active) return;
  const tug = plan.actors.find(a => a.kind === 'tug');
  const tugReady = tug?.events.length ? tug.events[0].t + tug.events[0].shift : E - TUG_READY_S;
  plan.status = planPhases(plan, ctx, tugReady);
  plan.people = planPeople(plan, ctx);
  const chocksFrom = S + CHOCKS_ON_S, chocksTo = departs ? tugReady - CHOCKS_OFF_BEFORE_TUG_S : E;
  if (chocksTo - chocksFrom >= MIN_PROP_S) plan.props.push(...planChocks(plan, af, chocksFrom, chocksTo));
  let leave = hi;
  for (const a of plan.actors) {
    if (a.kind === 'tug' || a.depot) continue;
    const outs = a.events.filter(e => !e.into);
    if (outs.length) leave = Math.min(leave, outs.at(-1).t + outs.at(-1).shift);
  }
  const conesFrom = S + CONES_ON_S, conesTo = leave - CONES_OFF_BEFORE_LEAVE_S;
  if (conesTo - conesFrom >= MIN_PROP_S) {
    plan.props.push(...surviving(plan, coneStations(plan.st, af, ctx.sizeClass), conesFrom, conesTo));
  }
}

// With roads the plan says what the depot vehicles do: `depotIdle` is true, a depot vehicle is drawn only while its sampled pose is
// `visible`, and the parked ones at the depots are the rendering layer's; `visits` lists every stay at the stand.
function depotSummary(plan) {
  plan.depotIdle = true;
  plan.depotKinds = DEPOT_KINDS;
  plan.visits = [];
  plan.actors.forEach((a, index) => {
    if (!a.depot) return;
    a.raise.forEach((w, i) => {
      const depart = a.events[2 * i], back = a.events[2 * i + 1];
      if (!depart || !back) return;
      const d = a.geo.nd.depot;
      plan.visits.push({kind: a.kind, actor: index, depot: {node: d.node, x: d.x, z: d.z, heading: d.heading ?? 0}, from: w[0], to: w[1],
        leaves: depart.start, returns: back.arrive});
    });
  });
}

// One short label for the flight card, or null outside the occupancy (the aircraft on the stand until `end`, and the pushback).
export function turnaroundStatus(plan, t) {
  const st = plan?.status;
  if (!plan?.active || !st || !(t >= plan.start) || !(t < st.occupancyEnd)) return null;
  for (const p of st.phases) if (t >= p.from && t < p.to) return p.label;
  return t >= st.servicing[0] && t <= st.servicing[1] ? 'Servicing' : 'On stand';
}

// ---------------------------------------------------------------------------------------------- the plan
function emptyPlan(input, reason) {
  return {active: false, reason, start: input.start ?? NaN, end: input.end ?? NaN, stand: input.stand?.id ?? null,
    actors: [], bridge: null, suppressed: [], notes: [], props: [], people: emptyPeople(), arrives: input.arrives !== false,
    departs: input.departs !== false, status: {phases: [], servicing: [NaN, NaN], occupancyEnd: NaN}};
}

// input: {start, end, arrives, departs, pushback: {seconds, length}, type | airframe, sizeClass,
//   stand: {id, stop: [x, z], heading_deg, bridge}, service: {home: {stairs, beltloader, baggage, gpu, tug}, bridge}, seed}
// Times are seconds of the day: `start` the aircraft stops on the stand, `end` its pushback starts. A non-finite
// start or end plans an idle stand (every actor at its home, the bridge as mapped).
export function planTurnaround(input) {
  const stand = input?.stand, service = input?.service;
  if (!stand || !service || input.sizeClass === 'A' || !Array.isArray(stand.stop) || !finite(stand.stop[0], stand.stop[1], stand.heading_deg)) {
    return emptyPlan(input ?? {}, !service ? 'no service record' : input?.sizeClass === 'A' ? 'class A stand' : 'no stand');
  }
  const st = airframeStations(input.airframe ?? input.type);
  const h = stand.heading_deg * radians;
  // The nose-wheel stop is the frame origin: ahead = along the heading, as flight-ground.js poses the aircraft.
  const frame = makeFrame(stand.stop[0], stand.stop[1], h);
  const idle = !finite(input.start, input.end) || !(input.end > input.start);
  const S = input.start, E = input.end;
  const arrives = input.arrives !== false, departs = input.departs !== false;
  const pushSeconds = Number.isFinite(input.pushback?.seconds) ? input.pushback.seconds
    : Number.isFinite(input.pushback?.length) ? input.pushback.length / 1.6 + 8 : PUSHBACK_DEFAULT_S;
  const roads = typeof input.roads?.nearestDepot === 'function' ? input.roads : null;
  const ctx = {frame, st, S, E, hi: E - HOME_MARGIN_S, arrives, departs, seed: input.seed ?? 0, id: String(stand.id ?? ''),
    sizeClass: typeof input.sizeClass === 'string' ? input.sizeClass : null, key: stand.id, roads, busReserve: 0,
    clearance: typeof input.clearance === 'function' ? input.clearance : null};
  const homes = service.home ?? {};
  const actors = [], suppressed = [], notes = [];
  let bridge = null;
  if (service.bridge && stand.bridge !== false) {
    bridge = planBridge(idle ? {...ctx, S: 0, hi: 1e9} : ctx, service.bridge);
    if (bridge && idle) { bridge.docks = false; bridge.neutral = bridge.mapped; }    // empty stand: the bridge as mapped, the rest pose is kept for a parked aircraft
    else if (bridge?.reason) notes.push('bridge: ' + bridge.reason);
  }
  const busJob = roads && !idle ? prepareBus(ctx, bridge, homes, notes) : null;
  ctx.busReserve = busJob ? busJob.reserve : 0;
  for (const kind of ['gpu', 'stairs', 'beltloader', 'baggage', 'tug']) {
    const record = homes[kind];
    const home = homeOf(record);
    if (!home) continue;
    if (kind === 'stairs' && st.integralStairs) { suppressed.push('stairs'); continue; }
    let actor;
    if (idle) actor = staticActor(kind, home, 'idle');
    else if (kind === 'stairs' && bridge?.docks) actor = staticActor(kind, home, 'jet bridge in use');
    else if (kind === 'tug') actor = departs ? planTug(ctx, record, pushSeconds) : staticActor(kind, home, 'no departure shown');
    else actor = planActor(kind, ctx, record);
    if (!actor) continue;
    if (actor.note && actor.note !== 'idle') notes.push(kind + ': ' + actor.note);
    actors.push(actor);
  }
  const plan = {active: !idle, start: S, end: E, stand: stand.id ?? null, type: st.type, st, frame,
    integralStairs: st.integralStairs, actors, bridge, suppressed, notes, pushSeconds};
  if (!idle) {
    if (roads) {
      // The depot vehicles are planned with the stairs' windows before the conflict pass and in the same pass; when that pass moves
      // the stairs (rare) the passengers' windows have moved, and the depot vehicles are planned again for the final ones.
      const stage = actors.length, key = () => passengerSessions(plan, ctx).map(w => w.map(x => x.toFixed(2))).join();
      const before = key();
      let local = [];
      actors.push(...addDepotVehicles(plan, ctx, busJob, local));
      settle(plan);
      if (actors.length > stage && key() !== before) {
        actors.length = stage;
        local = [];
        actors.push(...addDepotVehicles(plan, ctx, busJob, local));
        settle(plan);
      }
      notes.push(...local);
    } else settle(plan);
    for (const a of actors) if (a.note && !notes.some(n => n.startsWith(a.kind + ':'))) notes.push(a.kind + ': ' + a.note);
  }
  if (roads) depotSummary(plan);
  decorate(plan, ctx, resolveAirframe(input.airframe ?? input.type));
  return plan;
}

// ---------------------------------------------------------------------------------------------- sampling
const scratch = {};
const craftScratch = {};

// Fill `out` (a reusable array) with one pose per actor: {kind, x, z, heading (radians), carts, moving, beacon,
// raise (0..1, stairs or belt lifted to the door), tow (0..1, the tow bar of a tug that is attached)}, and `out.bridge` with {object, yaw, length, docked, sill} or null.
// `aircraft(t, pose)` is optional: it fills {x, z, heading} with the aircraft's fuselage-centre pose at t, as the
// ground path of the flight service does, and carries the tug through the pushback and fixes where it drives home
// from; without it the aircraft is taken to stay where it parked.
// `visible` is false only for a depot vehicle (bus, bowser, catering truck) that is parked in its depot: the rendering layer
// draws those itself. `road` is true while a depot vehicle drives a road run (internal to the conflict pass). `flash` is the amber
// beacon of a depot vehicle that moves: `beacon` stays false for those kinds so that a renderer that knows only the stage 1
// vehicles ignores them.
export function sampleTurnaround(plan, t, out = [], aircraft = null) {
  const actors = plan.actors;
  out.length = actors.length;
  for (let i = 0; i < actors.length; i++) {
    const a = actors[i];
    const o = out[i] ?? (out[i] = {kind: a.kind, x: 0, z: 0, heading: 0, carts: 0, moving: false, beacon: false, raise: 0, tow: 0,
      visible: true, flash: false, road: false});
    samplePose(plan, a, t, o, aircraft);
  }
  const b = plan.bridge;
  if (b) {
    const g = bridgeGeometry(b, bridgeProgress(b, t), scratch);
    const o = out.bridge ?? (out.bridge = {object: null, yaw: 0, length: 0, docked: false, sill: 0});
    o.object = b.object; o.yaw = g.yaw; o.length = g.length; o.sill = b.sill;
    o.docked = b.docks && t >= b.dockStart + BRIDGE_DOCK_S && t <= b.undockStart;
  } else out.bridge = null;
  return out;
}

function samplePose(plan, a, t, o, aircraft) {
  o.kind = a.kind; o.carts = a.kind === 'baggage' ? a.carts : 0; o.raise = 0; o.tow = 0;
  if (a.kind === 'tug' && a.attached && t >= a.pushStart) {
    if (t < a.pushEnd) { tugCarried(plan, a, t, aircraft, o); }
    else {
      pieceState(findPiece(tugOut(plan, a, aircraft), t), t, o);
    }
  } else pieceState(findPiece(a.pieces, t), t, o);
  if (!a.depot || !(o.heading > -Math.PI && o.heading <= Math.PI)) o.heading = wrap(o.heading);
  if (a.kind === 'tug' && a.attached && a.events.length) {      // the tow bar: out of the tug when it stops at the nose, back in when it lets go
    const e = a.events[0], arrived = e.t + e.shift + e.leg.duration;
    o.tow = ease((t - arrived) / TOW_BAR_S) * (1 - ease((t - a.pushEnd) / TOW_BAR_S));
  }
  if (a.raise.length && a.rise > 0) {
    let r = 0;
    for (const [t0, t1] of a.raise) r = Math.max(r, ease((t - t0) / a.rise) * (1 - ease((t - (t1 - a.rise)) / a.rise)));
    o.raise = r;
  }
  o.flash = false;
  if (a.depot) { o.flash = o.beacon; o.beacon = false; }
}

// The aircraft's fuselage-centre pose at `t` from the caller's sampler (its return value is ignored: the flight
// service's sampler returns the movement, not the pose), or the parked pose without one.
function aircraftPose(plan, aircraft, t, pose) {
  if (aircraft) {
    pose.x = pose.z = pose.heading = NaN;
    aircraft(t, pose);
    if (finite(pose.x, pose.z, pose.heading)) return pose;
  }
  const {frame, st} = plan;
  const centre = frame.world(-st.noseOffset, 0);
  pose.x = centre[0]; pose.z = centre[1]; pose.heading = frame.h;
  return pose;
}

// While the pushback runs the tug sits ahead of the nose gear, facing the aircraft, wherever the aircraft is.
function tugCarried(plan, a, t, aircraft, o) {
  const craft = aircraftPose(plan, aircraft, t, craftScratch);
  const [gx, gz] = noseGearWorld(plan.st, craft);
  const h = craft.heading, s = Math.sin(h), c = Math.cos(h);
  o.x = gx + s * a.towFront; o.z = gz - c * a.towFront;
  o.heading = h + Math.PI;
  o.moving = !!aircraft; o.beacon = true;
}
