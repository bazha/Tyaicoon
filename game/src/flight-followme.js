// SPDX-License-Identifier: GPL-3.0-or-later
// A follow-me car that leads an arriving aircraft from the runway exit towards its stand. Pure functions of clock
// time: no three.js, no DOM, no Math.random, no Date. planFollowMe() tabulates the arrival's own ground path once,
// sampleFollowMe() evaluates the car at any second in any order, without allocating.
//
// The car drives the aircraft's own curve, `lead` metres further along: its pose at time t is the aircraft's path at
// the distance the aircraft will have covered when it is `lead` metres further on. It waits on the path ahead of the
// point where the aircraft starts to taxi and eases into the aircraft's speed so that it leads from the first second.
// Two endings, both opt-in (with neither option there is no car: a car on the grass is worse than none):
// - `carryOn` (preferred): a polyline along the taxiway from the point where the aircraft's path leaves it for the stand
//   lead-in. The car follows the aircraft's curve up to that point, hands over to the polyline at its own speed, brakes
//   to a stop at its end and disappears FOLLOW_LINGER_S later. It never leaves the taxiway.
// - `sideStep: true`: the car brakes to a stop STAND_CLEAR_M before the aircraft's final centre, drifts PEEL_SIDE_M
//   (more for a wide wingspan) to one side over the PEEL_RAMP_M before it, waits and disappears FOLLOW_LINGER_S after
//   the aircraft stops. It is blind to what lies beside the line (neighbouring stands, grass).
// Neither ending drives into the stand or ahead of the nose: the stand's service area is not known to this module.
//
// ESTIMATES, not data: every number below is a named constant.
//
// What it reads of the ground path (flight-ground.js createGroundPath): `start` and `end` (seconds of the day) and
// `sample(t, out)` filling `out.x`, `out.z` (scene metres), `out.heading` (radians, clockwise from north) and
// `out.phase` ('hold' marks a wait for a runway crossing). `length` and `speed` are not used: the distance travelled
// is accumulated from the sampled positions.
const FOLLOW_LEAD_M = 60;                    // the car leads the aircraft's fuselage centre by this path distance
const FOLLOW_WAIT_S = 20;                    // the car is on its waiting spot this long before it starts to move
const FOLLOW_LINGER_S = 15;                  // and stays this long after the aircraft stops
const FOLLOW_ACCEL_MPS2 = 1.5, FOLLOW_BRAKE_MPS2 = 1.5;   // how hard the car eases into the aircraft's speed, and brakes
const PEEL_SIDE_M = 30, PEEL_RAMP_M = 90, PEEL_WING_MARGIN_M = 8, PEEL_DONE_BEFORE_STOP_M = 25;
const STAND_CLEAR_M = 80;                    // the car stops this far (along the path) before the aircraft's final centre
const SAFE_GAP_M = 25;                       // the car is never nearer than this to the aircraft's centre
const TABLE_STEP_S = 0.25;
const CARRY_MATCH_M = 5, CARRY_MIN_SPEED_MPS = 2, HANDOVER_BLEND_M = 10;
const MIN_RUN_M = SAFE_GAP_M + 5;            // a path too short to lead by this much has no follow-me car
export const FOLLOW_ME = Object.freeze({FOLLOW_LEAD_M, FOLLOW_WAIT_S, FOLLOW_LINGER_S, PEEL_SIDE_M, PEEL_RAMP_M, STAND_CLEAR_M, SAFE_GAP_M});
export {FOLLOW_LEAD_M, FOLLOW_WAIT_S, FOLLOW_LINGER_S, PEEL_SIDE_M, PEEL_RAMP_M, STAND_CLEAR_M, SAFE_GAP_M};

const wrap = a => Math.atan2(Math.sin(a), Math.cos(a));
const smooth = x => { x = x < 0 ? 0 : x > 1 ? 1 : x; return x * x * (3 - 2 * x); };
const finite = (...v) => v.every(Number.isFinite);

function hashString(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619) >>> 0;
  h ^= h >>> 15; h = Math.imul(h, 2246822507) >>> 0; h ^= h >>> 13; h = Math.imul(h, 3266489909) >>> 0; h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}
const unit = (...parts) => hashString(parts.flat().join('|'));

// Does this arrival get a follow-me car? `setting` is 'never' (the default), 'always' or a share 0..1 of the arrivals;
// the share is decided by a hash of the flight (`seedParts`: a string or an array such as [airport, flight, day]), so a
// given flight always or never has one.
export function followMeWanted(setting = 'never', seedParts = '') {
  if (setting === 'always') return true;
  if (typeof setting !== 'number' || !Number.isFinite(setting) || setting <= 0) return false;
  if (setting >= 1) return true;
  return unit('follow-me', seedParts) < setting;
}

function inactive(reason) {
  return {active: false, reason, visibleFrom: NaN, visibleTo: NaN, n: 0};
}

// input: {ground, taxiStart, parkedAt, lead, seed, carryOn, sideStep, halfSpan, side}
//   ground: the arrival's ground path ({start, end, sample(t, out)}); taxiStart: seconds of the day when the taxi begins
//   (the aircraft has vacated the runway); parkedAt: when it stops on the stand; lead: path metres ahead of the aircraft;
//   carryOn: [[x, z], ...] world metres, starting where the aircraft's path leaves the taxiway (the nearest sample of
//   the path must be within CARRY_MATCH_M = 5 m, else it counts as not given);
//   sideStep: true to allow the side-step ending when there is no carryOn (default false: then no car);
//   seed, halfSpan, side: side-step only (the side by seed, the aircraft's half wingspan in metres, or 1 / -1 to force it).
export function planFollowMe({ground, taxiStart, parkedAt, lead = FOLLOW_LEAD_M, seed = 0, carryOn = null, sideStep = false, halfSpan = 0, side = 0} = {}) {
  if (!ground || typeof ground.sample !== 'function' || !finite(ground.start, ground.end, taxiStart, parkedAt, lead) || !(ground.end > ground.start)) {
    return inactive('no ground path');
  }
  const t0 = ground.start, n = Math.floor((ground.end - t0) / TABLE_STEP_S) + 2;
  const dist = new Float64Array(n), xs = new Float64Array(n), zs = new Float64Array(n), hs = new Float64Array(n);
  const pose = {x: NaN, z: NaN, heading: NaN, phase: ''};
  let hold = false;
  for (let i = 0; i < n; i++) {
    const t = t0 + i * TABLE_STEP_S;
    pose.x = pose.z = pose.heading = NaN;
    ground.sample(t, pose);
    if (!finite(pose.x, pose.z, pose.heading)) return inactive('bad ground sample');
    xs[i] = pose.x; zs[i] = pose.z; hs[i] = pose.heading;
    dist[i] = i ? dist[i - 1] + Math.hypot(pose.x - xs[i - 1], pose.z - zs[i - 1]) : 0;
    if (pose.phase === 'hold' && t >= taxiStart - TABLE_STEP_S) hold = true;
  }
  if (hold) return inactive('path waits at a runway crossing');
  const plan = {active: true, reason: null, t0, n, dist, xs, zs, hs, taxiStart, parkedAt, length: dist[n - 1], seed,
    sT: 0, lead: 0, cap: 0, stop: 0, ramp: 0, wait: 0, a: 0, rampStart: 0, tBrake: Infinity, sBrake: 0, vBrake: 0, brakeTime: 0,
    visibleFrom: 0, visibleTo: parkedAt + FOLLOW_LINGER_S, offset: 0, carry: null};
  plan.sT = aircraftDistance(plan, taxiStart);
  plan.carry = matchCarryOn(plan, carryOn);
  if (!plan.carry && !sideStep) return inactive('no carry-on route and no side step');
  plan.cap = plan.carry ? plan.carry.sH : plan.length - STAND_CLEAR_M;
  plan.lead = Math.min(lead, plan.cap - plan.sT);
  if (!(plan.lead >= MIN_RUN_M)) return inactive('path too short to lead');
  // Easing in: the car starts on a spot `ramp` metres short of its leading place and reaches it, at the aircraft's speed,
  // as the taxi begins.
  const v = Math.max(0, (aircraftDistance(plan, taxiStart + 1) - plan.sT) / 1);
  const ramp = Math.min(v * v / (2 * FOLLOW_ACCEL_MPS2), plan.lead - SAFE_GAP_M);
  plan.ramp = ramp > 1e-6 && v > 1e-6 ? ramp : 0;
  plan.a = plan.ramp ? v * v / (2 * plan.ramp) : 0;
  const rampTime = plan.ramp ? 2 * plan.ramp / v : 0;
  plan.wait = plan.sT + plan.lead - plan.ramp;
  plan.rampStart = taxiStart - rampTime;
  plan.visibleFrom = plan.rampStart - FOLLOW_WAIT_S;
  if (plan.carry) { finishCarry(plan); return plan; }
  // The car brakes to a stop at `cap`: it leaves the aircraft's schedule when its braking distance reaches the cap.
  plan.stop = plan.cap;
  for (let i = Math.max(0, Math.floor((taxiStart - t0) / TABLE_STEP_S)); i < n - 1; i++) {
    const speed = (dist[i + 1] - dist[i]) / TABLE_STEP_S, at = dist[i] + plan.lead;
    if (at + speed * speed / (2 * FOLLOW_BRAKE_MPS2) >= plan.cap) {
      plan.tBrake = t0 + i * TABLE_STEP_S; plan.sBrake = at; plan.vBrake = speed; plan.brakeTime = speed / FOLLOW_BRAKE_MPS2;
      plan.stop = at + speed * speed / (2 * FOLLOW_BRAKE_MPS2);
      break;
    }
  }
  const sign = side ? Math.sign(side) : unit('follow-me', seed, 'side') < 0.5 ? 1 : -1;
  plan.offset = sign * Math.max(PEEL_SIDE_M, halfSpan + PEEL_WING_MARGIN_M);
  return plan;
}

// The carry-on polyline joined to the aircraft's path: {sH (path distance of the hand-over), xs, zs, hs, cum, length,
// and, once finishCarry has run, the hand-over time and the car's speed profile}, or null when carryOn is absent,
// invalid or not within CARRY_MATCH_M of the path.
function matchCarryOn(plan, carryOn) {
  if (!Array.isArray(carryOn) || carryOn.length < 1 || !carryOn.every(p => Array.isArray(p) && finite(p[0], p[1]))) return null;
  let best = -1, bestD = Infinity;
  for (let i = 0; i < plan.n; i++) {
    if (plan.dist[i] < plan.sT) continue;
    const d = Math.hypot(plan.xs[i] - carryOn[0][0], plan.zs[i] - carryOn[0][1]);
    if (d < bestD) { bestD = d; best = i; }
  }
  if (best < 0 || bestD > CARRY_MATCH_M) return null;
  const pts = [[plan.xs[best], plan.zs[best]]];
  for (const p of carryOn) if (Math.hypot(p[0] - pts.at(-1)[0], p[1] - pts.at(-1)[1]) > 0.05) pts.push([p[0], p[1]]);
  if (pts.length < 2) return null;
  const m = pts.length, cum = new Float64Array(m), cx = new Float64Array(m), cz = new Float64Array(m), ch = new Float64Array(m);
  for (let i = 0; i < m; i++) {
    cx[i] = pts[i][0]; cz[i] = pts[i][1];
    if (i) cum[i] = cum[i - 1] + Math.hypot(cx[i] - cx[i - 1], cz[i] - cz[i - 1]);
  }
  for (let i = 0; i < m; i++) {                  // a point's heading is that of the segment leaving it (the last: arriving)
    const k = i < m - 1 ? i : i - 1;
    ch[i] = Math.atan2(cx[k + 1] - cx[k], cz[k] - cz[k + 1]);
  }
  return {sH: plan.dist[best], xs: cx, zs: cz, hs: ch, cum, m, length: cum[m - 1], tH: 0, v: 0, tauB: 0, brakeTime: 0, decel: 0};
}

// The hand-over time (the car, leading by `lead`, reaches the polyline), its cruise speed there and its brake.
function finishCarry(plan) {
  const c = plan.carry, {dist, n, t0} = plan;
  let i = Math.max(1, Math.floor((plan.taxiStart - t0) / TABLE_STEP_S));
  while (i < n - 1 && dist[i] + plan.lead < c.sH) i++;
  const span = Math.max(1e-9, dist[i] - dist[i - 1]), f = Math.max(0, Math.min(1, (c.sH - plan.lead - dist[i - 1]) / span));
  c.tH = t0 + (i - 1 + f) * TABLE_STEP_S;
  c.v = Math.max(span / TABLE_STEP_S, CARRY_MIN_SPEED_MPS);
  c.decel = Math.max(FOLLOW_BRAKE_MPS2, c.v * c.v / (2 * c.length));
  c.brakeTime = c.v / c.decel;
  c.tauB = (c.length - c.v * c.v / (2 * c.decel)) / c.v;
  plan.visibleTo = c.tH + c.tauB + c.brakeTime + FOLLOW_LINGER_S;
}

// The aircraft's travelled distance at time t (clamped to the tabulated path).
function aircraftDistance(plan, t) {
  const u = (t - plan.t0) / TABLE_STEP_S;
  if (!(u > 0)) return 0;
  if (u >= plan.n - 1) return plan.length;
  const i = Math.floor(u), f = u - i;
  return plan.dist[i] + (plan.dist[i + 1] - plan.dist[i]) * f;
}

// The car's distance along the path at time t.
function carDistance(plan, t) {
  const c = plan.carry;
  if (c && t >= c.tH) {
    const tau = t - c.tH;
    if (tau <= c.tauB) return c.sH + c.v * tau;
    const x = Math.min(tau - c.tauB, c.brakeTime);
    return c.sH + c.v * c.tauB + c.v * x - 0.5 * c.decel * x * x;
  }
  if (t >= plan.taxiStart) {
    if (t < plan.tBrake) return aircraftDistance(plan, t) + plan.lead;
    const tau = t - plan.tBrake;
    return tau >= plan.brakeTime ? plan.stop : plan.sBrake + plan.vBrake * tau - 0.5 * FOLLOW_BRAKE_MPS2 * tau * tau;
  }
  if (t <= plan.rampStart) return plan.wait;
  const tau = t - plan.rampStart;
  return plan.wait + 0.5 * plan.a * tau * tau;
}

const spot = {x: 0, z: 0, h: 0};
// The path's segment at distance s: sets `lo`, `hi` (the table indices) and `f` (0..1 between them) on `seg`.
const seg = {lo: 0, hi: 0, f: 0};
function locate(plan, s) {
  const {dist, n} = plan;
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (dist[mid] <= s) lo = mid; else hi = mid; }
  const span = dist[hi] - dist[lo];
  seg.lo = lo; seg.hi = hi; seg.f = span > 0 ? Math.max(0, Math.min(1, (s - dist[lo]) / span)) : 0;
}
const headingOnPath = (plan, s) => { locate(plan, s); return plan.hs[seg.lo] + wrap(plan.hs[seg.hi] - plan.hs[seg.lo]) * seg.f; };

// The car's pose at distance s: on the aircraft's path (with the side-step drift in that mode), or past the hand-over on the
// carry-on polyline.
function pointAt(plan, s, o) {
  const c = plan.carry;
  if (c && s > c.sH) {
    const q = s - c.sH, {cum, m} = c;
    let lo = 0, hi = m - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (cum[mid] <= q) lo = mid; else hi = mid; }
    const span = cum[hi] - cum[lo], f = span > 0 ? Math.max(0, Math.min(1, (q - cum[lo]) / span)) : 0;
    o.x = c.xs[lo] + (c.xs[hi] - c.xs[lo]) * f; o.z = c.zs[lo] + (c.zs[hi] - c.zs[lo]) * f;
    // Heading: the aircraft's at the hand-over, turning into the polyline's segment over HANDOVER_BLEND_M.
    const h0 = headingOnPath(plan, c.sH);
    o.h = wrap(h0 + wrap(c.hs[lo] - h0) * smooth(q / HANDOVER_BLEND_M));
    return;
  }
  locate(plan, s);
  const {lo, hi, f} = seg;
  const h = plan.hs[lo] + wrap(plan.hs[hi] - plan.hs[lo]) * f;
  const u = (s - (plan.stop - PEEL_DONE_BEFORE_STOP_M - PEEL_RAMP_M)) / PEEL_RAMP_M, off = plan.offset * smooth(u);
  const slope = u > 0 && u < 1 ? plan.offset * 6 * u * (1 - u) / PEEL_RAMP_M : 0;
  const sn = Math.sin(h), cs = Math.cos(h);
  o.x = plan.xs[lo] + (plan.xs[hi] - plan.xs[lo]) * f - cs * off;
  o.z = plan.zs[lo] + (plan.zs[hi] - plan.zs[lo]) * f - sn * off;
  // Velocity: forward (sin h, -cos h) plus the sideways rate along the left normal (-cos h, -sin h).
  o.h = Math.atan2(sn - slope * cs, cs + slope * sn);
}

// Fill `out` with {x, z, heading, moving, beacon, visible}. `visible` is false before the car is on its waiting spot and
// after the linger; `beacon` (the yellow flashing light) is true whenever visible.
export function sampleFollowMe(plan, t, out = {}) {
  out.x = out.z = out.heading = 0; out.moving = false; out.beacon = false; out.visible = false;
  if (!plan?.active) return out;
  pointAt(plan, carDistance(plan, t), spot);
  out.x = spot.x; out.z = spot.z; out.heading = spot.h;
  if (t >= plan.visibleFrom && t <= plan.visibleTo) {
    out.visible = true; out.beacon = true;
    out.moving = carDistance(plan, t + 0.25) - carDistance(plan, t - 0.25) > 0.01;
  }
  return out;
}
