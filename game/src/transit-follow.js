// transitFollow (traffic/knot-corrections): timetable transit with one-dimensional following, for the timetable path
// (serviceIndex without the lane simulation). The timetable stays primary; following is cosmetic.
//
// - Every second (a tick) each running trip's shown metre moves toward its timetable metre, never backwards, and stays
//   behind its leader by the stop gap plus a speed-dependent buffer when possible. A leader is a vehicle on
//   the same shape ahead of it, or a vehicle that lies on its shape (within `tolerance` metres, heading the same way)
//   0-`reach` metres ahead, which covers shared stretches of two routes and merges. The shown metre is never further
//   back than where the timetable had the trip `budget` seconds ago, so no vehicle can be stuck and lateness is
//   bounded by construction. A pressed leader near a reviewed crossing may advance by up to eight seconds
//   on the open leg, with the next stop as a hard limit. Residual overlaps remain possible.
// - Off the lane network (this path has none) vehicles are drawn `side` metres right of the shape centreline.
// - Blocks (GTFS block_id, the seventh field of a trip row): one vehicle runs the trips of a block in order. Between
//   an arrival and the block's next departure it waits in a slot at its hub (arrival stops within `hubMetres`), ranked
//   by next departure and laid back along its own arriving shape. A side bay must fit the drawn carriageway.
//   When the usual spaces are full, layovers queue in the approach lane. A block keeps its vehicle even if
//   the queue is full. Between trips it follows a baked service link where available. Unmapped links use an
//   estimated direct segment. The next trip inherits the physical position at a zero-duration changeover.
//   A block's first trip appears at its first stop `arriveBefore` seconds before departure, its last trip goes on
//   arrival.
// - Seeks: the state is a function of the tick sequence. A jump of more than `stepLimit` seconds (either way)
//   restarts from the timetable `replay` seconds (the budget: no hold lasts longer) before the new time and replays to it, so the same seek always
//   gives the same positions. Consecutive jumps (a fast clock) replay only `fastReplay` seconds.
//   The replay is the costly part (about 45 ticks). Through ready(time) it runs in slices of `catchUpMs` on the
//   frames before it is needed, and the caller draws nothing until ready() is true; active() and state() still
//   finish it at once if they are asked first. `catchUpMs: 0` keeps the replay in one call (screenshot runs).
import {pointAlong} from './transit-service.js';
import {terminalBend,transitStaticFootprints} from './transit-footprints.js';

const BUS_WIDTH = 2.55;
const BAY_OFFSET = 2.8;
const LANE_OFFSET = 1.75;
const DEFAULTS = {side: LANE_OFFSET, gap: 2, budget: 45, cap: 4, hubMetres: 150, tolerance: 2.5, reach: 60, catchUp: 1.25,
  maxStep: 16, bay: BAY_OFFSET, replay: 45, carBudget: 45, sliceMs: 2, roomMetres: 150, fastReplay: 10, catchUpMs: 8, stepLimit: 30, driveSpeed: 6, arriveBefore: 15, cell: 64};

// Metres travelled in one simulation second. Open the following gap
// gradually on departure and let a stopped queue close up again.
function movingSpace(metre, last) {
  if (!last) return 0;
  const stride = Math.max(0, metre - last.metre);
  return Math.min(8, .8 * stride, last.space + .5 * stride);
}

export function createTransitFollow(index, options = {}) {
  const o = {...DEFAULTS, ...options}, data = index.data;
  const lat0 = data.trips.length ? (data.stops[data.patterns[data.trips[0][4]].stops[0]]?.[2] ?? 54.7) : 54.7;
  const mx = 111320 * Math.cos(lat0 * Math.PI / 180), mz = 111132;
  const xz = (lon, lat) => [lon * mx, -lat * mz];
  const shapeOf = trip => data.shapes[data.patterns[trip[4]].shape];
  const lastMetre = trip => data.patterns[trip[4]].matches.at(-1)?.[0] ?? 0;
  const firstMetre = trip => data.patterns[trip[4]].matches[0]?.[0] ?? 0;
  const lengthOf = trip => index.body(trip)?.length ?? 12;
  const depart = trip => trip[5][1];
  const arrive = trip => trip[5].at(-2);

  // The scene certifies centres whose entire bus footprint fits the drawn carriageway. Each shape's rows are
  // [first centre metre, last centre metre, maximum body length], for the standard lane offset and bay width.
  const terminalBays = o.terminalBays ?? data.terminalBays;
  const approaches = o.terminalSpaces?.approaches;
  const junctions = new Map();
  for (const [stop, bounds] of Object.entries(o.terminalSpaces?.noWait ?? {})) {
    if (!Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(Number.isFinite)) continue;
    const [west,south,east,north] = bounds;
    if (west >= east || south >= north) continue;
    const [x,z] = xz((west+east)/2, (south+north)/2);
    junctions.set(stop, {x,z,dx:1,dz:0,length:(east-west)*mx,width:(north-south)*mz});
  }
  const laneOffsets = o.laneOffsets ?? data.laneOffsets;
  function laneSide(trip, m) {
    const limits = laneOffsets?.[data.patterns[trip[4]].shape];
    let side = o.side;
    if (limits) for(const [a,b,cap] of limits) {
      if (m < a-18) break;
      if (m > b+18) continue;
      const weight=Math.min(1,Math.max(0,(Math.max(a-m,m-b)-7)/11));
      side=Math.min(side,cap+(o.side-cap)*weight);
    }
    return side;
  }
  function bayAt(trip, metre, length) {
    if (!terminalBays || o.bay !== BAY_OFFSET || o.side !== LANE_OFFSET) return false;
    const shapeId = data.patterns[trip[4]].shape;
    if (!Object.hasOwn(terminalBays, shapeId)) return false;
    const ranges = terminalBays[shapeId];
    if ((index.body(trip)?.width ?? BUS_WIDTH) > BUS_WIDTH) return false;
    return Array.isArray(ranges) && ranges.some(range => Array.isArray(range) && range.length === 3 &&
      range.every(Number.isFinite) && metre >= range[0] && metre <= range[1] && length <= range[2]);
  }

  const crossingLegs = new Map();
  const crossingYields = o.crossingYields ?? data.crossingYields;
  for (const pair of Array.isArray(crossingYields) ? crossingYields : []) {
    if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(leg => Array.isArray(leg) &&
      Object.hasOwn(data.shapes, leg[0]) && Number.isFinite(leg[1]) && Number.isFinite(leg[2]) && leg[1] <= leg[2]) ||
      pair[0][0] === pair[1][0]) continue;
    for (const [shape, from, to] of pair) {
      const legs = crossingLegs.get(shape) ?? [];
      legs.push({pair, from, to});
      crossingLegs.set(shape, legs);
    }
  }

  // Blocks: previous and next trip of each trip, and the layovers between them.
  const prev = new Map(), next = new Map(), byBlock = new Map();
  for (const trip of data.trips) if (trip.length > 6) (byBlock.get(trip[6]) ?? byBlock.set(trip[6], []).get(trip[6])).push(trip);
  for (const list of byBlock.values()) {
    list.sort((a, b) => a[5][0] - b[5][0] || (a[0] < b[0] ? -1 : 1));
    for (let i = 1; i < list.length; i++) { prev.set(list[i][0], list[i - 1]); next.set(list[i - 1][0], list[i]); }
  }
  // Layovers sorted by start (the timetabled arrival), each ending when its vehicle shows as the next trip.
  const layovers = [];
  for (const [id, to] of next) { const from = index.byId.get(id); layovers.push({from, to, start: arrive(from), end: Math.max(depart(to) - o.arriveBefore, to[5][0])}); }
  layovers.sort((a, b) => a.start - b.start || (a.from[0] < b.from[0] ? -1 : 1));
  const longest = layovers.reduce((m, l) => Math.max(m, l.end - l.start), 0);

  // Hubs: arrival stops clustered (single linkage) within hubMetres.
  const hubOf = new Map();
  { const ids = [...new Set(data.trips.map(t => data.patterns[t[4]].stops.at(-1)))].filter(id => data.stops[id]).sort();
    const parent = new Map(ids.map(id => [id, id])), at = new Map(ids.map(id => [id, xz(data.stops[id][1], data.stops[id][2])]));
    const find = x => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
    const sorted = [...ids].sort((a, b) => at.get(a)[0] - at.get(b)[0]);
    for (let i = 0; i < sorted.length; i++) for (let j = i + 1; j < sorted.length; j++) {
      const a = at.get(sorted[i]), b = at.get(sorted[j]);
      if (b[0] - a[0] >= o.hubMetres) break;
      if (Math.hypot(a[0] - b[0], a[1] - b[1]) < o.hubMetres) { const ra = find(sorted[i]), rb = find(sorted[j]); if (ra !== rb) parent.set(ra < rb ? rb : ra, ra < rb ? ra : rb); }
    }
    for (const id of ids) hubOf.set(id, find(id)); }
  const hubKey = trip => hubOf.get(data.patterns[trip[4]].stops.at(-1)) ?? 'none';

  // Timetables often round multiple departures at one hub to the same minute.
  // Stagger the transfers, keeping the time of the next trip unchanged.
  if (approaches) {
    const arrivals = new Map();
    for (const l of layovers) {
      const turn = o.terminalSpaces?.loops?.[l.from[4]+':'+l.to[4]];
      if (!turn?.access) continue;
      const key = hubKey(l.from) + '/' + l.start;
      l.entryDelay = (arrivals.get(key) ?? 0) * 6;
      arrivals.set(key, (arrivals.get(key) ?? 0) + 1);
    }
    const groups = new Map();
    for (const l of layovers) {
      const key = hubKey(l.from) + '/' + l.end;
      const group = groups.get(key) ?? [];
      group.push(l);
      groups.set(key, group);
    }
    for (const group of groups.values()) if (group.length > 1) {
      group.forEach((l,i) => { l.cruise = o.driveSpeed * (.8 + .4*i/(group.length-1)); });
    }
  }
  // A fixed acceleration interval keeps long transfers from crawling out
  // of a stand for most of the turn, or racing through the middle.
  function transferProgress(elapsed, duration) {
    const u = Math.max(0, Math.min(1, elapsed/duration));
    if (!approaches || duration < 45) return u*u*(3-2*u);
    const ramp = Math.min(.5, 4/duration);
    const tail = Math.min(u, 1-u);
    const distance = (tail < ramp ? tail*tail/(2*ramp) : tail-ramp/2)/(1-ramp);
    return u < .5 ? distance : 1-distance;
  }
  // Shape geometry in local metres, cached per shape: vertex x, z.
  const shapeXZ = new Map();
  function verts(shape) {
    let v = shapeXZ.get(shape); if (v) return v;
    v = new Float64Array(shape.length * 2);
    for (let i = 0; i < shape.length; i++) { const [x, z] = xz(shape[i][0], shape[i][1]); v[2 * i] = x; v[2 * i + 1] = z; }
    shapeXZ.set(shape, v); return v;
  }
  function place(shape, metre, lateral = 0) {
    const p = pointAlong(shape, metre, lateral), [x, z] = xz(p[0], p[1]);
    return {x, z, dx: Math.cos(p[2]), dz: -Math.sin(p[2])};
  }
  // The metre on `shape` within [from, from+reach] whose point is nearest to pos, when within tolerance and heading
  // the same way; else null. Walks the shape's own vertices.
  function along(shape, from, pos) {
    const v = verts(shape), n = shape.length;
    let lo = 1; { let a = 1, b = n - 1; while (a < b) { const m = (a + b) >> 1; if (shape[m][2] < from) a = m + 1; else b = m; } lo = a; }
    let best = o.tolerance * o.tolerance, at = null;
    for (let i = lo; i < n && shape[i - 1][2] <= from + o.reach; i++) {
      const ax = v[2 * i - 2], az = v[2 * i - 1], bx = v[2 * i], bz = v[2 * i + 1], sx = bx - ax, sz = bz - az, l2 = sx * sx + sz * sz;
      if (!l2) continue;
      const f = Math.max(0, Math.min(1, ((pos.x - ax) * sx + (pos.z - az) * sz) / l2));
      const qx = ax + f * sx - pos.x, qz = az + f * sz - pos.z, q = qx * qx + qz * qz;
      if (q >= best) continue;
      const l = Math.sqrt(l2);
      if ((sx * pos.dx + sz * pos.dz) / l < .9) continue;
      const m = shape[i - 1][2] + f * (shape[i][2] - shape[i - 1][2]);
      if (m < from || m > from + o.reach) continue;
      best = q; at = m;
    }
    return at;
  }

  // Through roads at terminals: a slot box (centreline position, length, a bus width plus margin) is "on a through
  // road" if another shape's segment, not within the last 40 m of that shape, passes through it. Precomputed lazily
  // per (pattern, slot metre) from a grid of shape segments near hubs.
  let segGrid = null;
  // Built by the start-up warm-up in slices (warmSteps), or at once if a tick needs it first.
  function segmentsNearHubs() { const saved = deadline; deadline = Infinity; const g = segmentSteps(); while (!g.next().done); deadline = saved; }
  function* segmentSteps() {
    const grid = new Map(), near = new Set();
    for (const id of new Set(hubOf.values())) { const q = data.stops[id]; if (!q) continue; const [x, z] = xz(q[1], q[2]);
      for (let i = -4; i <= 4; i++) for (let j = -4; j <= 4; j++) near.add((Math.floor(x / o.cell) + i) + ',' + (Math.floor(z / o.cell) + j)); }
    for (const [key, shape] of Object.entries(data.shapes)) {
      if (performance.now() > deadline) yield;
      const v = verts(shape), total = shape.at(-1)[2];
      for (let i = 1; i < shape.length; i++) {
        if (shape[i - 1][2] > total - 40) break;
        const k = Math.floor((v[2 * i - 2] + v[2 * i]) / 2 / o.cell) + ',' + Math.floor((v[2 * i - 1] + v[2 * i + 1]) / 2 / o.cell);
        if (near.has(k)) (grid.get(k) ?? grid.set(k, []).get(k)).push([key, i]);
      }
    }
    if (!segGrid) segGrid = grid;
  }
  const throughCache = new Map(), endsAt = new Map();
  // Hubs where a shape's patterns end or start (a first stop within hubMetres of an arrival stop of the hub).
  const hubNear = new Map();
  { const roots = [...new Set(hubOf.values())].map(id => [id, xz(data.stops[id][1], data.stops[id][2])]);
    for (const p of data.patterns) for (const id of [p.stops.at(-1), p.stops[0]]) {
      if (hubNear.has(id) || !data.stops[id]) continue;
      if (hubOf.has(id)) { hubNear.set(id, hubOf.get(id)); continue; }
      const [x, z] = xz(data.stops[id][1], data.stops[id][2]); let best = null, d = o.hubMetres;
      for (const [r, q] of roots) { const e = Math.hypot(q[0] - x, q[1] - z); if (e < d) { d = e; best = r; } }
      hubNear.set(id, best);
    } }
  for (const p of data.patterns) for (const id of [p.stops.at(-1), p.stops[0]]) { const h = hubNear.get(id); if (h) (endsAt.get(p.shape) ?? endsAt.set(p.shape, new Set()).get(p.shape)).add(h); }
  function throughRoad(trip, metre, length, lateral = o.side) {
    const shape = shapeOf(trip), key = trip[4] + ':' + metre + ':' + length + ':' + lateral;
    if (throughCache.has(key)) return throughCache.get(key);
    if (!segGrid) segmentsNearHubs();
    // Both as drawn: the slot `side` metres right of its shape, a passing vehicle `side` metres right of its own
    // direction, so the opposite direction of a two-way street never counts; bodies overlap when the centres are
    // closer than a bus width sideways.
    const c = place(shape, metre, lateral), own = data.patterns[trip[4]].shape, half = length / 2 + 1, wide = 2.6;
    let hit = false;
    const cx = Math.floor(c.x / o.cell), cz = Math.floor(c.z / o.cell);
    for (let i = -1; i <= 1 && !hit; i++) for (let j = -1; j <= 1 && !hit; j++) for (const [key, s] of segGrid.get((cx + i) + ',' + (cz + j)) ?? []) {
      // Routes that end or start at this hub queue and depart by following; only routes passing by count.
      if (key === own || endsAt.get(key)?.has(hubKey(trip))) continue;
      const v = verts(data.shapes[key]);
      // Sample the segment every metre against the slot's box.
      const l = Math.hypot(v[2 * s] - v[2 * s - 2], v[2 * s + 1] - v[2 * s - 1]) || 1, nx = -(v[2 * s + 1] - v[2 * s - 1]) / l * o.side, nz = (v[2 * s] - v[2 * s - 2]) / l * o.side;
      const ax = v[2 * s - 2] + nx, az = v[2 * s - 1] + nz, bx = v[2 * s] + nx, bz = v[2 * s + 1] + nz, steps = Math.ceil(l) + 1;
      for (let k = 0; k <= steps; k++) { const f = k / steps, rx = ax + f * (bx - ax) - c.x, rz = az + f * (bz - az) - c.z;
        const u = rx * c.dx + rz * c.dz, w = rz * c.dx - rx * c.dz;
        if (Math.abs(u) < half && Math.abs(w) < wide) { hit = true; break; } }
      if (hit) break;
    }
    throughCache.set(key, hit); return hit;
  }
  const boxOverlap = (a, b) => {
    // Oriented boxes {x, z, dx, dz, length, width}: separating axis test.
    for (const [ux, uz] of [[a.dx, a.dz], [-a.dz, a.dx], [b.dx, b.dz], [-b.dz, b.dx]]) {
      const ra = Math.abs(a.length / 2 * (a.dx * ux + a.dz * uz)) + Math.abs(a.width / 2 * (-a.dz * ux + a.dx * uz));
      const rb = Math.abs(b.length / 2 * (b.dx * ux + b.dz * uz)) + Math.abs(b.width / 2 * (-b.dz * ux + b.dx * uz));
      if (Math.abs((b.x - a.x) * ux + (b.z - a.z) * uz) >= ra + rb - .05) return false;
    }
    return true;
  };

  // Drive from a slot to the first stop of the next trip: a path of the arriving shape's vertices from the slot to
  // the shape's end (or its last stop), then a straight join to the next trip's first stop. Cached per layover+metre.
  const slotsByShape = new WeakMap();
  function parked(trip, shape, m, offset) {
    const spec = index.body(trip) ?? {length: 12, width: BUS_WIDTH};
    let slotBodies = slotsByShape.get(shape);
    if (!slotBodies) slotsByShape.set(shape, slotBodies = new Map());
    const key = [spec.length,spec.width,spec.joint,m,offset].join('/');
    if (!slotBodies.has(key)) {
      const xy = pointAlong(shape,m,offset);
      const bodies = transitStaticFootprints({trip,xy,shape,meter:m,offset},spec,([lon,lat])=>xz(lon,lat));
      slotBodies.set(key,bodies);
    }
    return slotBodies.get(key);
  }
  const drives = new Map();
  function drivePath(l, slotMetre) {
    const key = l.from[0] + ':' + Math.round(slotMetre * 10);
    if (drives.has(key)) return drives.get(key);
    const shape = shapeOf(l.from), stop = pointAlong(shapeOf(l.to), firstMetre(l.to)), end = Math.max(slotMetre, lastMetre(l.from));
    const pts = [pointAlong(shape, slotMetre)];
    for (const v of shape) if (v[2] > slotMetre && v[2] < end) pts.push(v);
    pts.push(pointAlong(shape, end));
    const join = o.joins?.[l.from[4] + ':' + l.to[4]];
    if (Array.isArray(join)) for (const point of join) {
      if (Array.isArray(point) && point.length === 2 && point.every(Number.isFinite)) pts.push(point);
    }
    pts.push(stop);
    const path = [];
    let m = 0;
    for (let i = 0; i < pts.length; i++) {
      if (i) { const [ax, az] = xz(pts[i - 1][0], pts[i - 1][1]), [bx, bz] = xz(pts[i][0], pts[i][1]); const d = Math.hypot(bx - ax, bz - az); if (d < .05) continue; m += d; }
      path.push([pts[i][0], pts[i][1], m]);
    }
    if (path.length < 2) path.push([stop[0], stop[1], m + .01]);
    const [jx, jz] = xz(pointAlong(shape, end)[0], pointAlong(shape, end)[1]), [sx, sz] = xz(stop[0], stop[1]);
    const result = {path, join: Math.hypot(sx - jx, sz - jz)};
    drives.set(key, result); return result;
  }

  // Lateral offset of an entry at a metre: a bay slot eases back into the lane over the first 12 m of its drive.
  function lateralAt(e, metre) {
    if (e.kind === 'slot') return e.lateral;
    if (e.loop) {
      if (!e.access) return e.lateral;
      const [entry, exit] = e.access;
      // A 6.4 m road leaves 1.35 m beside the centreline after allowing
      // for half a bus, the baked alignment tolerance and a small margin.
      return 1.35 * Math.min(1, Math.max(0, entry-metre, metre-exit)/12);
    }
    if (e.kind === 'drive' && !e.entering) {
      const running = e.lateral < 0 ? laneSide(e.trip, e.reservation.metre + metre) : o.side;
      return running + (e.lateral-running)*Math.max(0, 1-metre/(e.lateral < 0 ? 24 : 12));
    }
    const running = laneSide(e.trip, metre), space = e.reservation;
    if (!approaches || !space || space.loop || space.lateral > o.side) return running;
    const remaining = Math.max(0, space.metre-metre);
    return running + (space.lateral-running)*Math.max(0, 1-remaining/24);
  }
  // Start-up warm-up, in slices of sliceMs on timers (phones run this path): the segment grid near hubs, then the
  // through-road test of every spot a layover could take (in the lane, at the stand, at the off-street end).
  function* warmSteps() {
    if (!segGrid) yield* segmentSteps();
    const done = new Set();
    for (const l of layovers) {
      const length = lengthOf(l.from), key = l.from[4] + '/' + length;
      if (done.has(key)) continue; done.add(key);
      const shape = shapeOf(l.from), last = lastMetre(l.from), total = shape.at(-1)[2];
      const spots = [];
      for (let j = 0; (j + 1) * (length + o.gap) <= Math.max(o.roomMetres, o.cap * (length + o.gap)); j++) spots.push(last - j * (length + o.gap) - length / 2);
      for (let j = 0; total - last >= (j + 1) * (length + o.gap); j++) spots.push(total - j * (length + o.gap) - length / 2);
      for (const m of spots) { if (m - length / 2 < 0) continue;
        if (performance.now() > deadline) yield;
        throughRoad(l.from, m, length);
        if (bayAt(l.from, m, length)) {
          if (performance.now() > deadline) yield;
          throughRoad(l.from, m, length, o.side + o.bay);
        }
      }
    }
  }
  const warm = {done: false, maxSliceMs: 0, slices: 0, promise: null};
  warm.promise = o.warmUp === false ? Promise.resolve() : new Promise(resolve => {
    const g = warmSteps();
    const run = () => {
      const begun = performance.now(), saved = deadline; deadline = begun + o.sliceMs * .3;  // its units are larger
      const r = g.next(); deadline = saved;
      const spent = performance.now() - begun; warm.maxSliceMs = Math.max(warm.maxSliceMs, spent); warm.slices++;
      if (r.done) { warm.done = true; resolve(); } else setTimeout(run, 0);
    };
    setTimeout(run, 0);
  });
  // ---- state ----
  let ticks = null, lastTick = -Infinity, jumped = 0, previousKeys = null, eventsUpTo = -Infinity;
  const events = [], hiddenByHub = new Map();
  let previousShown = new Map();
  const actual = new Map();           // trip id -> shown metre at the last tick
  const stats = {ticks: 0, resets: 0, hiddenSlots: 0, appear: 0, vanish: 0, offStreet: 0, bay: 0, roomed: 0, queued: 0, crossingHolds: 0, kept: 0, sliceMs: 0, syncMs: 0, tickBusyMs: 0, catchUpMs: 0, catchUpSlices: 0, hiddenWhy: {}};

  // A tick is a generator that yields when the slice's deadline passes (sliced across frames, see advance); run to
  // the end at once it is the same computation, so the result does not depend on the slicing.
  let deadline = Infinity;
  function tick(t) { deadline = Infinity; const g = tickSteps(t); let r = g.next(); while (!r.done) r = g.next(); return r.value; }
  function* tickSteps(t) {
    const entries = [];   // {trip, kind: 'move'|'slot'|'drive', shape, metre, pos, length}
    const crossings = crossingLegs.size ? new Map() : null;
    // Layovers that cover t, and the trips they replace.
    const inLayover = new Set();
    const live = [];
    // binary search the first layover that could still cover t
    let lo = 0, hi = layovers.length; while (lo < hi) { const m = (lo + hi) >> 1; if (layovers[m].start < t - longest) lo = m + 1; else hi = m; }
    const approaching = new Map();
    for (let i = lo; i < layovers.length && layovers[i].start <= t + (approaches ? 80 : 25); i++) {
      const l = layovers[i];
      if (t >= l.end || l.end <= l.start) continue;
      live.push(l);
      if(t<l.start)approaching.set(l.from[0],null);
      else { inLayover.add(l.from[0]); inLayover.add(l.to[0]); }
    }
    // Running trips.
    for (const trip of index.active(t)) {
      if (performance.now() > deadline) yield;
      if (inLayover.has(trip[0])) continue;
      const st = index.state(trip, t); if (!st || st.meter == null) continue;
      // A block's last trip goes on arrival, its first appears at its first stop shortly before departure. A trip
      // without a block (another city's feed, an older bundle) is both: no layover, no slot.
      if (!next.has(trip[0]) && t >= arrive(trip)) continue;
      if (!prev.has(trip[0]) && t < depart(trip) - o.arriveBefore) continue;
      const shape = st.shape ?? shapeOf(trip);
      const was = actual.get(trip[0]);
      const step = was ? Math.max(0, st.meter - was.target) : 0;
      let metre = was ? Math.min(st.meter, was.metre + Math.min(o.maxStep, step * o.catchUp + 2)) : st.meter;
      // A slow service may share its approach with a faster one that has
      // used up the following budget. Gain a little room on the open leg,
      // never taking time from a stop or passing the next scheduled arrival.
      if (approaches && was && (was.pressed || was.metre > was.target)) {
        metre = Math.max(metre, was.metre);
        if (!st.stopped && st.eta > t && was.metre >= was.target) {
          const limit = index.state(trip, Math.min(t+8, st.eta-.001))?.meter;
          const stride = was.pressed ? step+1.5 : step*.8;
          if (limit > metre) metre = Math.max(metre, Math.min(limit, was.metre + Math.min(o.maxStep, stride)));
        }
      }
      // A slow catch-up after a hold must not fall behind the moving time floor.
      if (approaches && was && metre < st.meter) {
        const floor = index.state(trip, t-o.budget)?.meter ?? 0;
        // After a longer car hold, the ordinary transit floor can be a
        // street ahead. Catch up at the same bounded step as free travel.
        const limit = o.externalAhead ? was.metre + o.maxStep : Infinity;
        metre = Math.min(st.meter, limit, Math.max(metre, floor));
      }
      const e = {trip, kind: 'move', shape, metre, target: st.meter, first: !was, floor: null, length: lengthOf(trip)};
      entries.push(e);
      if(approaching.has(trip[0]))approaching.set(trip[0],e);
    }
    // Slots per hub. Vehicles leaving first queue closest to the exit.
    const hubs = new Map();
    for (const l of live) { const k = hubKey(l.from); (hubs.get(k) ?? hubs.set(k, []).get(k)).push(l); }
    // The back of an articulated vehicle can sweep into a second queue at the next hub.
    // Test both halves against reserved bodies, including stands across the hub boundary.
    const occupied = new Map();
    const cell = v => Math.floor(v / 32);
    const occupiedAt = (x,z) => x*1048576+z;
    const conflicts = (body, ignore) => {
      const x=cell(body.x), z=cell(body.z);
      for(let i=x-1;i<=x+1;i++)for(let j=z-1;j<=z+1;j++){
        const items=occupied.get(occupiedAt(i,j));
        if(items?.some(other=>!ignore?.includes(other) && boxOverlap(body,other)))return true;
      }
      return false;
    };
    const reserved = new Map();
    function occupy(box) {
      for(const body of box){
        const key=occupiedAt(cell(body.x),cell(body.z));
        (occupied.get(key) ?? occupied.set(key,[]).get(key)).push(body);
      }
    }
    // Reserve a physical space on final approach. A departure or a new arrival must not
    // reorder the buses already standing there. Keep the reservation until it drives out.
    for(const l of live){
      const previous=previousShown.get(l.from[0]);
      const space=previous?.reservation;
      if(!space || space.box.some(body=>conflicts(body)))continue;
      occupy(space.box);
      reserved.set(l,space);
    }
    // On a surveyed multi-track loop, release space at the back by bringing
    // parked vehicles forward, front first. Never pass a reserved vehicle.
    const queues = new Map();
    const trackKey = (l, track) => data.patterns[l.from[4]].stops.at(-1) + '/' + track;
    function enqueue(l, track) {
      const key = trackKey(l,track);
      const queue = queues.get(key) ?? [];
      queue.push(l);
      queues.set(key,queue);
    }
    for (const [l, space] of reserved) if (space.track != null) {
      enqueue(l,space.track);
    }
    for (const queue of queues.values()) {
      queue.sort((a,b) => reserved.get(b).metre - reserved.get(a).metre);
      let front = Infinity;
      for (const l of queue) {
        if (performance.now() > deadline) yield;
        const space = reserved.get(l), prior = previousShown.get(l.from[0]);
        if (prior.kind === 'slot' && l.end-t > (space.loop.at(-1)[2]-space.metre)/o.driveSpeed + 30) {
          const length = lengthOf(l.from);
          for (const [m, limit] of space.route.spaces) {
            if (m <= space.metre) break;
            if (m >= front || length !== limit || m < 24) continue;
            if (m > space.loop.at(-1)[2]-24) continue;
            const candidate = parked(l.from, space.loop, m, 0);
            const junction = junctions.get(String(data.patterns[l.from[4]].stops.at(-1)));
            if (candidate.some(body=>conflicts(body,space.box) || (junction && boxOverlap(body,junction)))) continue;
            reserved.set(l, {...space, metre:m, box:candidate});
            occupy(candidate);
            break;
          }
        }
        front = reserved.get(l).metre;
      }
    }
    for (const list of hubs.values()) {
      list.sort((a, b) => a.end - b.end || a.start - b.start || (a.from[0] < b.from[0] ? -1 : 1));
      let back = 0, extBack = 0;
      for (let r = 0; r < list.length; r++) {
        if (performance.now() > deadline) yield;
        const l = list[r], length = lengthOf(l.from), shape = shapeOf(l.from), last = lastMetre(l.from), total = shape.at(-1)[2];
        let metre = null, loop = null;
        let why = r < o.cap ? 'start of shape' : 'cap';
        const slotBox = (m, lateral) => parked(l.from, shape, m, lateral);
        const junction = junctions.get(String(data.patterns[l.from[4]].stops.at(-1)));
        const blocked = body => conflicts(body) || (junction && boxOverlap(body,junction));
        const fits = (m, lateral = o.side, allowThroughRoad = false) => {
          if (!allowThroughRoad && throughRoad(l.from, m, length, lateral)) { why = 'through road'; return null; }
          const box = slotBox(m, lateral);
          if (box.some(blocked)) { why = 'clash'; return null; }
          return box;
        };
        let box = null, lateral = o.side;
        const placeSlot = (m, allowBay) => {
          if (m - length / 2 < 0) return false;
          lateral = laneSide(l.from,m);
          box = fits(m,lateral);
          if (!box && allowBay && bayAt(l.from, m, length)) {
            box = fits(m, o.side + o.bay);
            if (box) lateral = o.side + o.bay;
          }
          if (box) metre = m;
          return Boolean(box);
        };
        // Prefer a free lane position, then a certified bay or the end of the arriving shape.
        if (reserved.has(l)) ({metre,lateral,box,loop}=reserved.get(l));
        // A reviewed turnaround follows the unused tail of this trip and
        // the unused prefix of its successor. Preserve the boarding approach.
        const turn = o.terminalSpaces?.loops?.[l.from[4]+':'+l.to[4]];
        let access = reserved.get(l)?.access, track, selected;
        if (metre == null && turn && (index.body(l.from)?.width ?? BUS_WIDTH) <= BUS_WIDTH) {
          let best = Infinity;
          const variants = turn.alternatives ? [turn, ...turn.alternatives] : [turn];
          for (const [i, route] of variants.entries()) {
            const end = route.path.at(-1)[2];
            if (l.end-l.start <= end/o.driveSpeed + 30) continue;
            for (const [m, limit] of route.spaces) {
              if (m < 24 || m > end-24 || length !== limit ||
                  Boolean(index.body(l.from)?.joint) !== (limit === 18)) continue;
              const candidate = parked(l.from, route.path, m, 0);
              if (candidate.some(blocked)) continue;
              // Prefer joining the tail of a queue that will clear in time.
              // A gap ahead of an occupied stand requires passing that bus.
              const queue = queues.get(trackKey(l,i)) ?? [];
              let passes = 0;
              if (turn.alternatives) for (const other of queue) {
                const ahead = reserved.get(other).metre > m;
                if (!ahead || other.end > l.end) passes++;
              }
              const score = passes * end + end-m;
              if (score < best) {
                best = score;
                if (turn.alternatives) { track = i; selected = route; }
                metre = m; lateral = 0; box = candidate; loop = route.path; access = route.access;
              }
              break;
            }
          }
        }
        // Try the same-direction parallel lane first, then checked spaces in
        // the approach lane. Prefer a site clear of through services. If all
        // sites share the route, retain the first one clear of crossings.
        const spaces = approaches?.[l.from[4]];
        if (metre == null && Array.isArray(spaces) && o.side === LANE_OFFSET &&
            (index.body(l.from)?.width ?? BUS_WIDTH) <= BUS_WIDTH && l.end-l.start >= 60) {
          l.floor ??= index.state(l.from,l.start-o.budget)?.meter ?? 0;
          const min = Math.max(length/2, l.floor, actual.get(l.from[0])?.metre ?? 0);
          let fallback;
          for (const row of spaces) {
            if (performance.now() > deadline) yield;
            if (!Array.isArray(row) || row.length !== 3 || !row.every(Number.isFinite)) continue;
            const [m, limit, offset] = row;
            if (m < min || m > last-length/2 || limit < length || limit > 18 ||
                ![-1.55,0,1.55].includes(offset)) continue;
            const candidate = slotBox(m, offset);
            if (candidate.some(blocked)) continue;
            if (offset >= 0 && throughRoad(l.from, m, length, offset)) {
              fallback ??= {metre:m, lateral:offset, box:candidate};
              continue;
            }
            metre = m; lateral = offset; box = candidate;
            break;
          }
          if (metre == null && fallback) ({metre,lateral,box} = fallback);
        }
        if (metre == null && r < o.cap && placeSlot(last - back - length / 2, true)) back += length + o.gap;
        if (metre == null && total - last >= length + extBack && placeSlot(total - extBack - length / 2, false)) {
          extBack += length + o.gap;
          stats.offStreet++;
        }
        const spacing = length + o.gap;
        for (let j = 0; metre == null && (j + 1) * spacing <= o.roomMetres; j++) {
          if (performance.now() > deadline) yield;
          const m = last - j * spacing - length / 2;
          if (placeSlot(m, true)) stats.roomed++;
        }
        // A terminal with no clear stand queues in its approach lane. Running buses on that same lane see the
        // queued vehicles as leaders. Leave the established room limit on the usual slot search, then extend the
        // queue by one body space per layover so removing an unverified bay does not remove its capacity.
        const queueLimit = Math.min(last, Math.max(o.roomMetres, o.cap * spacing) + list.length * spacing);
        for (let j = 0; metre == null && j * spacing + length <= queueLimit; j++) {
          if (performance.now() > deadline) yield;
          const m = last - j * spacing - length / 2;
          lateral = laneSide(l.from,m);
          if ((box = fits(m, lateral, true))) { metre = m; stats.queued++; }
        }
        // For an exceptionally short or saturated link, keep the body visible at the queue tail.
        // Count any overlap in the audit instead of making it disappear.
        if (metre == null) {
          metre = Math.max(0, last - queueLimit + length / 2);
          lateral = laneSide(l.from,metre);
          box = slotBox(metre, lateral);
          stats.kept++;
        }
        if (lateral > o.side) stats.bay++;
        if(!reserved.has(l))occupy(box);
        const reservation = reserved.get(l) ?? {metre,lateral,box,loop,access,track,route:selected};
        if (track != null) {
          reserved.set(l, reservation);
          enqueue(l,track);
        }
        if(t<l.start){
          const inbound=approaching.get(l.from[0]);
          if(inbound){
            inbound.reservation=reservation;
            if (loop) continue;
            // A reservation must respect the same lateness bound as following.
            if (inbound.metre > metre) {
              const previous = actual.get(l.from[0])?.metre ?? 0;
              const floor = approaches ? index.state(l.from,t-o.budget)?.meter ?? 0 : 0;
              inbound.metre = Math.min(inbound.metre, Math.max(previous, floor, metre));
            }
          }
          continue;
        }
        if (loop) {
          const end = loop.at(-1)[2];
          const outbound = (end-metre)/((access && l.cruise) || o.driveSpeed) + 3;
          const inbound = metre/o.driveSpeed + 3;
          const wait = access ? Math.min(l.entryDelay ?? 0, Math.max(0,l.end-l.start-inbound-outbound)) : 0;
          const enter = Math.max(0,t-l.start-wait), leave = l.end-t;
          const ease = u => u*u*(3-2*u);
          const prior = previousShown.get(l.from[0]);
          const advancing = access && prior?.loop === loop && (prior.kind === 'slot' || prior.rolling);
          const at = leave < outbound ? end-(end-metre)*ease(leave/outbound) :
            advancing ? Math.min(metre,prior.metre+2) :
            enter < inbound ? metre*(access ? transferProgress(enter, inbound) : ease(enter/inbound)) : metre;
          const rolling = advancing && at < metre;
          entries.push({trip:l.from, layover:l, kind:at===metre?'slot':'drive',
            shape:loop, metre:at, length, lateral, reservation, loop, access, rolling});
          continue;
        }
        // Drive to the next trip's first stop, arriving arriveBefore seconds before its departure.
        // Once the vehicle has set off a change in queue rank cannot restart the drive.
        const previous = previousShown.get(l.from[0]);
        // A queue can hold the arriving bus upstream of its reserved place.
        // Follow the remaining bends to it instead of sliding across the block.
        if (approaches && previous?.shape === shape && previous.metre < metre &&
            (previous.kind === 'move' || previous.entering)) {
          const from=previous.metre;
          const entering={trip:l.from,layover:l,kind:'drive',entering:true,shape,
            metre:Math.min(from+o.driveSpeed,metre),length,lateral,reservation};
          // The shift change does not give the driver a clear road to a stand.
          // Keep the reservation but wait behind the actual queue. Leave time
          // to finish the terminal approach and the next departure connection.
          if(o.externalAhead){
            const distance=drivePath(l,metre).path.at(-1)[2]+metre-from;
            if(l.end-t>distance/(l.cruise??o.driveSpeed)+6){
              const lead=o.externalAhead(entering,t,from,m=>pointAlong(shape,m,lateralAt(entering,m)));
              if(lead)entering.metre=Math.max(from,Math.min(entering.metre,
                entering.metre+lead.ahead-(lead.length+length)/2-o.gap));
            }
          }
          if(entering.metre<metre){
            entries.push(entering);
            continue;
          }
        }
        const drive = previous?.drive ?? drivePath(l, metre);
        const driveTime = Math.min(l.end - l.start, drive.path.at(-1)[2] / (l.cruise ?? o.driveSpeed) + 4);
        if (t < l.end - driveTime) { entries.push({trip: l.from, layover: l, kind: 'slot', shape, metre, length, lateral, reservation}); continue; }
        const eased = transferProgress(t - (l.end - driveTime), driveTime);
        entries.push({trip: l.from, layover: l, kind: 'drive', drive, reservation, shape: drive.path, metre: eased * drive.path.at(-1)[2], length,
          lateral: previous?.drive ? previous.lateral : lateral});
      }
    }
    // A delayed arrival may still be driving towards its stand when its
    // scheduled run ends. Keep it in the same crossing until it clears.
    if (crossings) for (const e of entries) {
      if (performance.now() > deadline) yield;
      if (e.kind !== 'move' && !e.entering) continue;
      const {trip, metre} = e;
      const was = previousShown.get(trip[0]);
      for (const leg of crossingLegs.get(data.patterns[trip[4]].shape) ?? []) {
        const margin = e.length / 2 + o.gap;
        const stopAt = leg.from - margin, previous = was?.metre ?? metre;
        if (metre <= stopAt || previous >= leg.to + margin) continue;
        const candidates = crossings.get(leg.pair) ?? [];
        candidates.push({e, leg, stopAt, previous, inside: previous > stopAt});
        crossings.set(leg.pair, candidates);
      }
    }
    // Clear the crossing before allowing arrivals from its other leg. Priority is deterministic when both arrive
    // in the same tick. The usual timetable floor and previous position still bound the hold.
    if (crossings) for (const candidates of crossings.values()) {
      if (performance.now() > deadline) yield;
      if (candidates.length < 2) continue;
      candidates.sort((a, b) => Number(b.inside) - Number(a.inside) || a.stopAt - a.previous - (b.stopAt - b.previous) ||
        (a.e.trip[0] < b.e.trip[0] ? -1 : 1));
      const priority = candidates[0].leg;
      for (const {e, leg, stopAt, previous, inside} of candidates) {
        if (leg === priority || inside || e.metre <= stopAt) continue;
        let floor;
        if (e.entering) {
          const l = e.layover, stand = e.reservation.metre;
          const driveTime = drivePath(l,stand).path.at(-1)[2] / (l.cruise ?? o.driveSpeed) + 4;
          floor = Math.max(previous, stand - o.driveSpeed * (l.end-t-driveTime));
        } else floor = Math.max(previous, index.state(e.trip, t - o.budget)?.meter ?? -Infinity);
        const metre = Math.max(stopAt, floor);
        if (metre >= e.metre) continue;
        e.floor = floor;
        e.floorBudget = o.budget;
        e.metre = metre;
        stats.crossingHolds++;
      }
    }
    // Positions on the centreline (for leaders) and a grid.
    const grid = new Map(), cellOf = (x, z) => Math.floor(x / o.cell) + ',' + Math.floor(z / o.cell);
    for (const e of entries) { e.pos = place(e.shape, e.metre);
      const extra = lateralAt(e, e.metre) - o.side; if (extra) e.pos = {...e.pos, x: e.pos.x - e.pos.dz * extra, z: e.pos.z + e.pos.dx * extra};
      const k = cellOf(e.pos.x, e.pos.z); (grid.get(k) ?? grid.set(k, []).get(k)).push(e); }
    // Following: three passes, in a fixed order.
    for (let pass = 0; pass < 3; pass++) for (const e of entries) {
      if (performance.now() > deadline) yield;
      if (e.kind !== 'move') continue;
      let ahead = Infinity, lead = null;
      const cx = Math.floor(e.pos.x / o.cell), cz = Math.floor(e.pos.z / o.cell);
      for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) for (const f of grid.get((cx + i) + ',' + (cz + j)) ?? []) {
        if (f === e) continue;
        let d;
        const start = f.kind === 'move' ? e.metre : Math.min(e.metre, actual.get(e.trip[0])?.metre ?? e.metre);
        if (f.shape === e.shape && (f.lateral > o.side ||
            (approaches && Math.abs(lateralAt(f,f.metre)-lateralAt(e,e.metre)) >= BUS_WIDTH))) continue;
        if (f.shape === e.shape) d = f.metre - e.metre;
        else { const m = along(e.shape, start, f.pos); if (m == null) continue; d = m - e.metre; }
        if ((d > start-e.metre || d === 0 && f.trip[0] < e.trip[0]) && d < ahead && d <= o.reach) { ahead = d; lead = f; }
      }
      // Other leaders (the bubble's cars on the vehicle's lane, transit-follow-traffic.js), under the same budget.
      // Searched from where the vehicle was at the last tick, so a step cannot pass a stopped car unseen.
      const other = o.externalAhead?.(e, t, e.first ? e.metre : Math.min(e.metre, actual.get(e.trip[0]).metre));
      let byCar = false;
      if (other && other.ahead < ahead) { ahead = other.ahead; lead = other; byCar = true; }
      if (!lead) continue;
      // Leave space behind moving transit. Use the leader's progress
      // along its own path, not its timetable speed while held in a queue.
      // Ease into the gap after a stop. A car already reports a clearance
      // limit and terminal slots use fixed spacing.
      const extra = !byCar && lead.kind === 'move' ? movingSpace(lead.metre, actual.get(lead.trip[0])) : 0;
      const deficit = (lead.length + e.length) / 2 + o.gap + extra - ahead;
      if (deficit <= 0) continue;
      // Behind a car (the bubble) the budget is carBudget: a queue at a red signal outlasts 45 s.
      const budget = byCar ? o.carBudget : o.budget;
      if (e.floor == null || e.floorBudget !== budget) { e.floorBudget = budget;
        e.timeFloor = index.state(e.trip, t - budget)?.meter ?? -Infinity;
        e.floor = Math.max(approaches ? 0 : -Infinity, e.first ? -Infinity : actual.get(e.trip[0]).metre, e.timeFloor);
      }
      if (approaches && lead.kind === 'move' && !byCar && e.metre - deficit < e.timeFloor + 12) {
        const legs = crossingLegs.get(data.patterns[lead.trip[4]].shape);
        if (legs?.some(leg => leg.to + 40 >= lead.metre && leg.from - lead.metre <= 300)) lead.pressed = true;
      }
      // Changing leaders in a later pass cannot accelerate through a car.
      const metre = Math.min(o.externalAhead ? e.metre : Infinity, Math.max(e.floor, e.metre - deficit));
      if (metre !== e.metre) {
        const k0 = cellOf(e.pos.x, e.pos.z); e.metre = metre; e.pos = place(e.shape, metre, approaches ? lateralAt(e,metre)-o.side : 0); const k1 = cellOf(e.pos.x, e.pos.z);
        if (k0 !== k1) { const a = grid.get(k0); a.splice(a.indexOf(e), 1); (grid.get(k1) ?? grid.set(k1, []).get(k1)).push(e); }
      }
    }
    // Commit.
    const shown = new Map(), seen = new Set();
    for (const e of entries) {
      if (e.kind === 'move') {
        const id = e.trip[0], space = movingSpace(e.metre, actual.get(id));
        actual.set(id, {metre: e.metre, target: e.target, pressed: e.pressed, space});
        seen.add(id);
      }
      // A late arrival, a queue advancing several places or a zero-dwell trip change can move a
      // timetable target by an entire street in one second. Keep continuity across block identities.
      const prior = previousShown.get(e.trip[0]) ?? previousShown.get(prev.get(e.trip[0])?.[0]);
      if (prior && (prior.blend || prior.shape !== e.shape || prior.kind !== e.kind ||
          Math.abs(e.metre - prior.metre) > o.maxStep || e.lateral !== prior.lateral)) {
        const a = prior.blend ?? pointAlong(prior.shape, prior.metre, lateralAt(prior, prior.metre));
        const b = pointAlong(e.shape, e.metre, lateralAt(e, e.metre));
        const distance = Math.hypot((a[0]-b[0])*mx, (a[1]-b[1])*mz);
        const speed = e.kind === 'slot' ? o.driveSpeed : o.maxStep;
        if (distance > speed) e.blend = mixPose(a, b, speed / distance);
      }
      shown.set(e.trip[0], e);
    }
    for (const id of [...actual.keys()]) if (!seen.has(id)) actual.delete(id);
    // Appear and vanish events of physical vehicles (a block's trips are one vehicle), for the count.
    const keys = new Map();
    for (const e of entries) keys.set(e.trip.length > 6 ? 'b' + e.trip[6] : e.trip[0], e.pos);
    if (previousKeys && o.recordEvents && t > eventsUpTo) { eventsUpTo = t;
      for (const [k, p] of keys) if (!previousKeys.has(k)) { stats.appear++; events.push(['appear', t, p.x, p.z]); }
      for (const [k, p] of previousKeys) if (!keys.has(k)) { stats.vanish++; events.push(['vanish', t, p.x, p.z]); }
    }
    previousKeys = keys;
    stats.ticks++;
    previousShown = shown;
    return {t, shown};
  }

  // The tick after b, computed in slices on the frames before it is needed; finished at once when it is needed.
  let pending = null;
  function slice(ms) {
    const at = ticks.b.t + 1;
    if (pending?.t !== at) { pending = {t: at, gen: tickSteps(at), value: null}; }
    if (pending.value) return;
    // The deadline is checked between units of work, so a slice ends up to one unit past it: aim at 60 % of the slice.
    const begun = performance.now(); deadline = begun + ms * .6;
    const r = pending.gen.next();
    const spent = performance.now() - begun; stats.sliceMs = Math.max(stats.sliceMs, spent); stats.tickBusyMs += spent;
    if (r.done) pending.value = r.value;
  }
  function nextTick() {
    const at = ticks.b.t + 1;
    if (pending?.t === at) {
      const begun = performance.now(); deadline = Infinity;
      if (!pending.value) { const r = pending.gen.next(); pending.value = r.value; }
      const spent = performance.now() - begun; if (spent > .05) stats.syncMs = Math.max(stats.syncMs, spent);
      const value = pending.value; pending = null; return value;
    }
    const begun = performance.now(), value = tick(at); stats.syncMs = Math.max(stats.syncMs, performance.now() - begun);
    return value;
  }
  // A seek restarts from the timetable and replays to k. It is a generator like a tick, so the same ticks run in the
  // same order whether it is run to the end at once (advance) or in slices (ready): the result is the same.
  let seek = null;
  function* seekSteps(k, replay) {
    actual.clear(); previousShown = new Map(); previousKeys = null;   // a new map: the shown ticks stay intact meanwhile
    let s = yield* tickSteps(k - replay);
    for (let t = k - replay + 1; t <= k; t++) s = yield* tickSteps(t);
    return {a: s, b: yield* tickSteps(k + 1)};
  }
  function beginSeek(k) {
    pending = null;
    stats.resets++;
    const replay = jumped ? o.fastReplay : o.replay; jumped++;
    seek = {k, gen: seekSteps(k, replay)};
  }
  function endSeek(result) { ticks = result; lastTick = seek.k; seek = null; }
  const reachable = k => ticks && k >= ticks.a.t && k <= ticks.a.t + o.stepLimit && k >= lastTick - 0;
  // One slice of the running seek, at most catchUpMs of main-thread time (the deadline is checked between units, so
  // aim at 60 %); true when the seek has finished.
  function seekSlice() {
    const begun = performance.now(); deadline = begun + o.catchUpMs * .6;
    const r = seek.gen.next();
    const spent = performance.now() - begun; stats.catchUpMs = Math.max(stats.catchUpMs, spent); stats.catchUpSlices++;
    if (!r.done) return false;
    endSeek(r.value);
    return true;
  }
  // The ready() calls come at the road tick (25 Hz), too rarely to finish in about half a second: a timer runs the
  // slices between them, as the warm-up does.
  let landed = false;
  function pump() { if (!seek) return; if (seekSlice()) landed = true; else setTimeout(pump, 0); }
  // True when the state covers `time`. Otherwise the seek goes on by one slice and callers draw nothing from the
  // follower until it is true. A seek still running when the clock has moved on is finished first (the state is the
  // one a seek at its own time gives), then advance() steps on from there.
  function ready(time) {
    if (!(o.catchUpMs > 0)) return true;
    if (!seek) {
      if (reachable(Math.floor(time)) || landed) { landed = false; return true; }
      beginSeek(Math.floor(time));
      setTimeout(pump, 0);
    }
    return seekSlice();
  }
  // Advance to cover time: ticks at whole seconds k <= time < k+1.
  function advance(time) {
    const k = Math.floor(time);
    if (seek) { deadline = Infinity; let r; while (!(r = seek.gen.next()).done); endSeek(r.value); }
    if (reachable(k)) {
      while (ticks.b.t <= k) { ticks.a = ticks.b; ticks.b = nextTick(); }
      lastTick = k; jumped = 0;
      // Begin (or go on with) the tick after b in a slice of at most sliceMs on this frame.
      if (o.sliceMs > 0) slice(o.sliceMs);
      return;
    }
    beginSeek(k);
    deadline = Infinity; let r; while (!(r = seek.gen.next()).done);
    endSeek(r.value);
  }

  function mixPose(a, b, f) {
    const turn = b[2] - a[2];
    return [a[0]+(b[0]-a[0])*f, a[1]+(b[1]-a[1])*f, a[2]+Math.atan2(Math.sin(turn), Math.cos(turn))*f];
  }

  // Shown state of a trip at `time`, interpolated between ticks; null when hidden; the timetable's state when the
  // trip is not handled (another time than the clock's).
  function stateAt(trip, time) {
    if (!ticks || Math.abs(time - (ticks.a.t + .5)) > 2) return index.state(trip, time);
    const ea = ticks.a.shown.get(trip[0]), eb = ticks.b.shown.get(trip[0]) ?? ticks.b.shown.get(next.get(trip[0])?.[0]) ?? ea;
    if (!ea) return null;   // hidden: at the depot, waiting for its first tick, or carried by its block's slot
    const f = Math.max(0, Math.min(1, time - ticks.a.t));
    const same = eb.kind === ea.kind && eb.shape === ea.shape;
    const e = ea, metre = same ? ea.metre + f * (eb.metre - ea.metre) : e.metre;
    const transition = !same || ea.blend || eb.blend || ea.lateral !== eb.lateral;
    const pose = lateral => transition ? mixPose(
      ea.blend ?? pointAlong(ea.shape, ea.metre, lateralAt(ea, ea.metre)),
      eb.blend ?? pointAlong(eb.shape, eb.metre, lateralAt(eb, eb.metre)), f) : pointAlong(e.shape, metre, lateral);
    if (e.kind === 'move') {
      const st = index.state(trip, time); if (!st) return null;
      const offset=lateralAt(e,metre),xy = pose(offset);
      const speed = same ? Math.max(0, eb.metre - ea.metre) : st.speed;
      return {...st, xy, meter: metre, offset, roadOffset: undefined, xyAt: undefined, speed,
        braking: speed < .5 || st.braking, followHeld: metre < st.meter - .5, atBudget: ea.floor != null && ea.metre <= ea.floor + .01, floorBudget: ea.floorBudget, lagMetres: st.meter - metre};
    }
    // A slot or a drive: the arriving trip's last state, moved.
    const base = index.state(trip, Math.min(time, trip[5].at(-1) - .001)) ?? {};
    const lateral = lateralAt(e, metre), xy = pose(lateral), speed = e.kind === 'drive' && same ? Math.max(0, eb.metre - ea.metre) : 0;
    let turnBend;
    if (e.access && e.kind === 'drive' && !transition && metre > e.length/2 && metre < e.shape.at(-1)[2]-e.length/2) {
      const path = m => pointAlong(e.shape,m,lateralAt(e,m));
      turnBend = terminalBend(xy,path,metre,e.length,index.body(trip)?.joint);
    }
    return {...base, trip, shape: e.shape, xy, meter: metre, offset: lateral, roadOffset: undefined, xyAt: undefined, speed, turnBend,
      stopped: speed === 0, braking: speed < .5, indicator: null, holding: false, layover: e.kind, nextTrip: e.layover?.to[0],
      boardingLane: null, alignedLane: null, mergeLanes: null};
  }
  // Trips to draw at `time`: those shown at either tick (movers, slots and drives).
  function active(time) {
    advance(time);
    const ids = new Set([...ticks.a.shown.keys(), ...ticks.b.shown.keys()]), list = [];
    for (const id of ids) { const trip = index.byId.get(id); if (trip) list.push(trip); }
    return list.sort((a, b) => a[5][0] - b[5][0] || (a[0] < b[0] ? -1 : 1));
  }
  const betweenTrips = trip => Boolean(ticks?.a.shown.get(trip[0])?.layover);
  return {active, state: stateAt, advance, ready, tick, stats, warm, events, hiddenByHub, options: o, blocks: byBlock.size, hubOf, hubKey, layovers, xz, betweenTrips};
}

// The index the timetable path uses with the flag: same as `index` except active() and state(), which follow.
export function followIndex(index, options) {
  const follow = createTransitFollow(index, options);
  return {...index, follow, ready: time => index.ready(time) && follow.ready(time), active: time => follow.active(time), state: (trip, time) => follow.state(trip, time)};
}
