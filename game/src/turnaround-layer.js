// SPDX-License-Identifier: GPL-3.0-or-later
// The turnaround at the stand, drawn: while an aircraft is parked, stairs drive to its door or a jet bridge swings and
// telescopes to it, a belt loader and a baggage train work, a ground power unit plugs in, chocks and cones appear, and
// before departure everything pulls away, a pushback tug takes the aircraft out and drives home. Vehicles that move flash
// an amber beacon and at night show head and tail lights. Everything here is SIMULATED from the flight service's clock;
// the places the equipment waits come from the scene's stand service table (harness/airfield_service.py) and the poses
// from flight-turnaround.js (planTurnaround / sampleTurnaround, pure functions of clock time).
//
// COST. The layer is built so that what it costs does not grow with the number of stands, airports or districts:
//   - nothing is drawn, planned or sampled while the camera is farther than RANGE_M (= GSE_FAR_M of the static layer) from
//     every served stand (a grid of RANGE_M cells finds the stands near the camera without visiting the others);
//   - the stands within range are taken nearest first until the caps (BUDGET) are spent, whole stands at a time, the
//     farthest dropped; an instance is one matrix in a pool, written when a stand enters the set. The detailed level
//     (inside NEAR_M) has its own cap (`instances`), the far boxes another (`far`): a stand the near cap cannot hold is
//     shown as far boxes rather than dropped;
//   - the jet bridges are structures, not vehicles: every bridge of the service table is drawn, at its mapped pose, from one
//     pool of its own whatever the distance and the instance caps (they are few: one per contact stand); only their
//     docking animation is limited to the stands that are in range and working;
//   - nine draw calls at most, whatever the number of stands or vehicle kinds: the vehicles are three groups of parts that share
//     one InstancedMesh each (`lift`: stairs, belt loader, catering truck; `plain`: ground power unit, baggage tug, cart; `rare`:
//     pushback tractor, follow-me car, bus, bowser; each instance names its part and the vertex shader collapses the others), and
//     one each for the far boxes, the chock/cone markers, the beacons, the stand wash, the people and the jet bridges; the stairs flight, the
//     belt, the catering box, the bridge tunnel and cab and the tow bar move in the vertex shader (the parts of the vehicles'
//     groups are chosen so that no instance drags many more vertices than it draws: see TURNAROUND_GROUPS);
//   - between NEAR_M (GSE_NEAR_M) and RANGE_M a vehicle is one flat box of its footprint (as the static layer's far level),
//     in a pool of its own, so that its triangles are not drawn; the instances are compacted, not zero-scaled;
//   - a plan is built lazily (2 to 15 ms), for the occupancy that is current at the clock time of a stand that is selected,
//     nearest stand first and at most one per PLAN_INTERVAL_S of wall time (until it exists the stand is drawn idle, at its
//     home slots; the next one is planned PREPLAN_S ahead), kept in a small LRU; the occupancies of a stand are derived from the flight
//     service's ground paths on first need, at most DERIVE_PER_FRAME stands per frame;
//   - per frame only the nearest `active` stands that are in the view are sampled (the rest hold their last pose and are
//     refreshed round-robin, `robin` a frame); the sampling buffers, matrices and instance arrays are reused: nothing is
//     allocated in steady state.
// PEOPLE. The marshal, the ramp crew and the passengers of a stand (apron-people.js, planned with the turnaround and sampled like the
// equipment: a pure function of the clock) are one more InstancedMesh, `people`: a 60-triangle figure whose legs, arms and a marshal's
// wands move in the vertex shader from a gait phase and a pose per instance, so a standing figure costs no animation and a paused clock
// freezes every step. They are rebuilt every frame from the stands that are working and within PEOPLE_RANGE_M of the camera (a few
// pixels beyond it), at most `budget.people` in all, nearest stand first; farther stands cost nothing. Figures are Synthetic.
// The people of a plan are planned on first need (planner.ensurePeople, a few milliseconds), paced with the plans: one per PLAN_INTERVAL_S.
// The static vehicles of the object layer that this layer replaces (stairs, belt loaders, baggage trains, ground power
// units and the jet bridges of the served stands) are hidden through `objects.setHide` (airfield-objects.js).
//
// ROADS AND DEPOTS. With a `roads` block in the service table (docs/AIRPORTS.md "Apron service roads") the planner also sends a bus,
// a fuel bowser and a catering truck from a depot along the apron roads to the stand and back (they are depot vehicles: their sampled
// pose has `visible` false while they are parked in the depot, `flash` for the amber beacon, `raise` for the catering box). This
// layer decodes the roads once (decodeRoads), builds one road router for the airfield, and gives every plan the router and a `clearance`
// callback (clearanceOf) that asks the flight service's ground paths whether an aircraft is near a taxiway crossing. Each depot is a
// pseudo-stand of its own in the selection (weight: its parked places, DEPOT_PARKED of its kind), drawn at its places and
// emptied place by place while the vehicle of that place is away on a trip: the first free place, from the first, which is where a
// vehicle leaves from and returns to. A stand with roads keeps ROAD_RESERVE instances in the caps for the three depot vehicles that
// work at it; a depot vehicle is detailed or a far box by its own distance, not its stand's. Without roads nothing of this exists, and
// the static bus and bowser rows of the object layer stay; with them, only the rows of stands that have an access node are hidden.
import * as THREE from 'three';
import * as planner from './flight-turnaround.js';
import {KIND, POSE, TONE, peopleBuffer, samplePeople} from './apron-people.js';
import {createApronRoads} from './apron-roads.js';
import {CART_GAP_M, GSE_FAR_M, GSE_NEAR_M, NIGHT_ON, VEHICLE, composeMatrix} from './airfield-objects.js';
import {
  BEACON_AT, BELT_PIVOT, BELT_TIP_Z, BRIDGE, CATERING, FAR_BOXES, FLIGHT_BASE_Y, FLIGHT_PLATFORM_Y, GROUP_OF, PALETTE, PERSON, PUSH_TUG_FRONT_Z, TURNAROUND_FAR,
  TURNAROUND_GROUPS, buildTurnaroundGroup, buildTurnaroundPart,
} from './airfield-object-shapes.js';

export const RANGE_M = GSE_FAR_M, NEAR_M = GSE_NEAR_M;
export const MAX_DRAW_CALLS = 9;
export const LEVEL_NEAR = 0, LEVEL_FAR = 1;
const HYSTERESIS_M = 25;
// Instances in all (vehicles, bridges, beacons, chocks and cones, the follow-me car) and the stands sampled each frame.
// `instances`: detailed vehicles (inside NEAR_M); `far`: flat boxes of the vehicles beyond it (one instance each).
export const BUDGET = {
  desktop: {instances: 640, far: 640, active: 16, robin: 3, stands: 128, plans: 48, wash: 24, people: 256},
  phone: {instances: 192, far: 320, active: 6, robin: 2, stands: 64, plans: 16, wash: 8, people: 96},
};
// People are drawn only for stands this near the camera: beyond it a figure is a pixel or two and costs nothing.
export const PEOPLE_RANGE_M = {desktop: 450, phone: 300};
export const DYNAMIC_SHARE = 0.25;           // of the instances: beacons, markers and the follow-me car (compacted every frame)
// A plan costs 2 to 15 ms (measured, Node): one a frame, the current occupancy before an upcoming one.
export const PLAN_INTERVAL_S = 0.12, DERIVE_PER_FRAME = 2, PREPLAN_S = 300;
export const TAIL_S = 240;                   // the tug drives home this long after the pushback ends
export const STAND_RADIUS_M = 95;
export const PEOPLE_RADIUS_M = 130;           // the people of a stand stay within this of its nose-wheel stop (a pushback carries two of them with the aircraft)            // what one stand's equipment and bridge fit in, for the view test
export const MAX_CARTS = 4, MARKERS_PER_STAND = 12;
export const FOLLOW_LEAD_M = 60;
const HOME_KINDS = ['stairs', 'beltloader', 'baggage', 'gpu', 'tug'];
// The vehicles that come from a depot along the apron service roads (apron-roads.js) and the parked ones the layer draws at each depot.
// Depot vehicles of a stand are drawn from its plan (sampleTurnaround `visible`, `flash`, `raise`): bus, bowser, catering truck.
export const DEPOT_KINDS = ['bus', 'bowser', 'catering'];
export const DEPOT_PARKED = {bus: 3, bowser: 2, catering: 2};   // vehicles a depot shows parked, the one on a trip leaving the first place
export const ROAD_RESERVE = 3;                                    // instances a stand keeps free in the caps for its depot vehicles
const DEPOT_GAP_M = 3.5;
const STATIC_ROAD_KINDS = ['bus', 'bowser'];                      // static object rows the roads replace (`<kind>-<stand>`)
const STATIC_KINDS = ['stairs', 'beltloader', 'baggage', 'gpu'];       // the kinds of the object layer this layer replaces
const STAIRS_LOW_SCALE = 0.5, BELT_STOW_RAD = -0.1, BELT_REACH_M = 2.1 - BELT_TIP_Z, BELT_MIN_RAD = 0.07, BELT_MAX_RAD = 0.5;
const FOLLOW_LEAD_BEFORE_S = 5;

const clamp01 = x => (x < 0 ? 0 : x > 1 ? 1 : x);
const ease = x => { x = clamp01(x); return x * x * (3 - 2 * x); };
const radians = Math.PI / 180;
export const isPhone = profile => profile?.name === 'low' || profile?.name === 'minimal';
export const budgetFor = profile => {
  const base = isPhone(profile) ? BUDGET.phone : BUDGET.desktop;
  const instances = Number.isFinite(profile?.turnaroundInstances) ? Math.max(0, Math.floor(profile.turnaroundInstances)) : base.instances;
  const dynamic = Math.floor(instances * DYNAMIC_SHARE);
  const far = Number.isFinite(profile?.turnaroundFar) ? Math.max(0, Math.floor(profile.turnaroundFar)) : base.far;
  const wash = Number.isFinite(profile?.turnaroundWash) ? Math.max(0, Math.floor(profile.turnaroundWash)) : base.wash;
  const people = Number.isFinite(profile?.turnaroundPeople) ? Math.max(0, Math.floor(profile.turnaroundPeople)) : base.people;
  const peopleRange = Number.isFinite(profile?.turnaroundPeopleRange) ? Math.max(0, profile.turnaroundPeopleRange) : isPhone(profile) ? PEOPLE_RANGE_M.phone : PEOPLE_RANGE_M.desktop;
  return {...base, instances, far, wash, people, peopleRange, dynamic, fixed: instances - dynamic};
};

// ---------------------------------------------------------------------------------------------------- the service table
// The stand service table (manifest.airfield_objects.service) as {stands: Map id -> {id, home: {kind: {x, z, heading (deg), carts}},
// bridge: {object, rotunda: [x, z], cab: [x, z]} | null}, objects: Map bridge object id -> [stand ids]}, positions in scene
// metres (`project([lon, lat])`). Null for no table.
export function decodeService(table, project) {
  if (!table?.rows || !table.columns || !table.kinds) return null;
  const c = Object.fromEntries(table.columns.map((name, i) => [name, i]));
  for (const name of ['stand', 'kind', 'lon', 'lat', 'heading', 'carts']) if (c[name] === undefined) throw new Error(`stand service table: no column ${name}`);
  const stands = new Map(), objects = new Map();
  const standOf = id => {
    if (!stands.has(id)) stands.set(id, {id, home: {}, bridge: null});
    return stands.get(id);
  };
  for (const row of table.rows) {
    const kind = table.kinds[row[c.kind]];
    if (!HOME_KINDS.includes(kind)) continue;
    const [x, z] = project([row[c.lon], row[c.lat]]);
    if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
    standOf(String(row[c.stand])).home[kind] = {x, z, heading: Number.isFinite(row[c.heading]) ? row[c.heading] : 0, carts: row[c.carts] ?? null};
  }
  const roads = decodeRoads(table.roads, project);
  const b = table.bridges;
  if (b?.rows?.length) {
    const k = Object.fromEntries(b.columns.map((name, i) => [name, i]));
    for (const row of b.rows) {
      const rotunda = project([row[k.rotundaLon], row[k.rotundaLat]]), cab = project([row[k.cabLon], row[k.cabLat]]);
      if (![...rotunda, ...cab].every(Number.isFinite)) continue;
      const stand = standOf(String(row[k.stand])), object = String(row[k.object]);
      stand.bridge = {object, rotunda, cab};
      if (!objects.has(object)) objects.set(object, []);
      objects.get(object).push(stand.id);
    }
  }
  return {stands, objects, roads};
}

// The apron service roads of a service table (`table.roads`, docs/SCENES.md) in scene metres, in the form createApronRoads reads:
// {nodes: [[x, z]], edges: [{a, b, kind, oneway, crossing, place}], access: Map stand -> node, depots: {bus|bowser|catering: [{node, x, z,
// heading}]}}. Null when there are no roads (or no edge or depot at all).
export function decodeRoads(roads, project) {
  if (!roads?.nodes?.length || !roads.edges?.rows?.length) return null;
  const nodes = roads.nodes.map(p => project([p[0], p[1]]));
  const ec = Object.fromEntries(roads.edges.columns.map((name, i) => [name, i]));
  const edges = roads.edges.rows.map(r => ({a: r[ec.a], b: r[ec.b], kind: roads.kinds?.[r[ec.kind]] ?? 'mapped', oneway: r[ec.oneway] ? 1 : 0, crossing: r[ec.crossing] ? 1 : 0,
    place: r[ec.place] ? 1 : 0}));
  const access = new Map();
  if (roads.stands?.rows) {
    const sc = Object.fromEntries(roads.stands.columns.map((name, i) => [name, i]));
    for (const r of roads.stands.rows) access.set(String(r[sc.stand]), r[sc.node]);
  }
  const depots = {bus: [], bowser: [], catering: []};
  if (roads.depots?.rows) {
    const dc = Object.fromEntries(roads.depots.columns.map((name, i) => [name, i]));
    for (const r of roads.depots.rows) {
      const kind = roads.depotKinds?.[r[dc.kind]];
      if (!depots[kind]) continue;
      const [x, z] = project([r[dc.lon], r[dc.lat]]);
      if (Number.isFinite(x) && Number.isFinite(z)) depots[kind].push({node: r[dc.node], x, z, heading: Number.isFinite(r[dc.heading]) ? r[dc.heading] : 0});
    }
  }
  return {nodes, edges, access, depots};
}

// The served stands: those of the decoded table that the flight network also has (`fieldStands`: the network's stands, with
// `id`, `stop` [x, z], `heading_deg`, `size_class`, `bridge`), sorted by id. A stand's home slots and bridge come from the
// table, where it is and which way it faces from the network. `hide` is the set of static row ids of the object layer that
// these stands replace: `<kind>-<stand>` of stairs, belt loader, baggage and ground power unit, and the jet bridge rows.
export function bindStands(decoded, fieldStands) {
  const stands = [];
  if (decoded) {
    for (const f of fieldStands ?? []) {
      const record = decoded.stands.get(String(f.id));
      if (!record || !Array.isArray(f.stop) || !Number.isFinite(f.stop[0]) || !Number.isFinite(f.stop[1]) || !Number.isFinite(f.heading_deg)) continue;
      if (f.size_class === 'A') continue;                          // light aircraft taxi under their own power: no table rows, no turnaround
      stands.push(makeStand(String(f.id), f, record, !!decoded.roads?.access.has(String(f.id))));
    }
    stands.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    stands.forEach((s, i) => { s.index = i; });
  }
  const hide = new Set();
  for (const s of stands) {
    for (const kind of STATIC_KINDS) if (s.home[kind]) hide.add(`${kind}-${s.id}`);
    if (s.bridge) hide.add(s.bridge.object);
    if (s.roaded) for (const kind of STATIC_ROAD_KINDS) hide.add(`${kind}-${s.id}`);        // the road-driven bus and bowser replace the static ones
  }
  const byId = new Map(stands.map(s => [s.id, s]));
  const depots = [], depotByKey = new Map();
  if (decoded?.roads) {
    for (const kind of DEPOT_KINDS) {
      decoded.roads.depots[kind].forEach((d, index) => {
        const depot = makeDepot(kind, index, d);
        depot.index = stands.length + depots.length;
        depots.push(depot);
        depotByKey.set(`${kind}|${d.node}`, depot);
      });
    }
  }
  return {stands, byId, hide, hidden: id => hide.has(id), bridges: bridgeEntries(stands, byId), depots, depotByKey};
}

// A depot as a selectable pseudo-stand: `DEPOT_PARKED[kind]` places in a row along the road (tandem, nose to tail, the first on the depot's
// own pose where a vehicle on a trip starts and ends), each a one-vehicle slot `<kind>#<i>` of `homePose`. `away` is a bit mask of the
// places whose vehicle is on a trip (the first free place, from the first: the one that leaves from the depot's pose leaves its own).
function makeDepot(kind, index, d) {
  const h = d.heading * radians, fx = Math.sin(h), fz = -Math.cos(h), count = DEPOT_PARKED[kind];
  const pitch = TURNAROUND_FAR[kind]?.size[2] ?? FAR_BOXES[kind].size[2];
  const homePose = {};
  for (let i = 0; i < count; i++) {
    homePose[`${kind}#${i}`] = {kind, x: d.x - fx * i * (pitch + DEPOT_GAP_M), z: d.z - fz * i * (pitch + DEPOT_GAP_M), heading: h, carts: 0, raise: 0, moving: false, beacon: false, visible: true};
  }
  return {
    isDepot: true, depotKind: kind, depot: d, id: `depot:${kind}:${d.node}`, index: -1, x: d.x, z: d.z, headingDeg: d.heading, home: {}, bridge: null, bridgeFlag: false,
    homePose, weight: count, sphere: new THREE.Sphere(new THREE.Vector3(d.x, 0, d.z), 2 * pitch + 15),
    away: 0, shownAway: -1, slotted: false, level: -1, want: -1, levelFreed: false, mark: 0, ground: NaN, handles: {}, occupancies: [], active: null, plan: null, out: [],
    entry: null, groundTry: 0, sills: null, trip: [], followHandle: {pool: null, index: -1},
  };
}
function makeStand(id, f, record, roaded = false) {
  const homePose = {};
  for (const kind of HOME_KINDS) {
    const h = record.home[kind];
    if (h) homePose[kind] = {kind, x: h.x, z: h.z, heading: h.heading * radians, carts: Math.max(1, Math.min(MAX_CARTS, Math.round(h.carts ?? 2))), raise: 0, moving: false, beacon: false};
  }
  const weight = HOME_KINDS.reduce((n, kind) => n + (homePose[kind] ? vehicleElements(kind, homePose[kind].carts).length : 0), 0)   // vehicles; bridges are not capped
    + (roaded ? ROAD_RESERVE : 0);                                // and the place its bus, bowser and catering truck take while they work
  return {
    isDepot: false, roaded, trip: [], followHandle: {pool: null, index: -1}, away: 0, tripDepot: null, tripSlot: null, tripPos: null,
    index: -1, id, x: f.stop[0], z: f.stop[1], headingDeg: f.heading_deg, sizeClass: f.size_class ?? 'C', bridgeFlag: f.bridge, field: f,
    home: record.home, bridge: record.bridge, homePose, weight, sphere: new THREE.Sphere(new THREE.Vector3(f.stop[0], 0, f.stop[1]), STAND_RADIUS_M),
    peopleSphere: new THREE.Sphere(new THREE.Vector3(f.stop[0], 0, f.stop[1]), PEOPLE_RADIUS_M),
    // runtime
    slotted: false, level: -1, want: -1, levelFreed: false, mark: 0, ground: NaN, handles: {}, d2: 0,
    occupancies: null, active: null, plan: null, out: [], aircraft: null, planned: null, stale: false, sampledAt: NaN, forceSample: false,
    follow: null, followOcc: null, entry: null, groundTry: 0, sills: null,
  };
}

// One entry per jet bridge object of the served stands (a bridge may serve two neighbouring stands).
function bridgeEntries(stands, byId) {
  const entries = new Map();
  for (const s of stands) {
    if (!s.bridge) continue;
    let e = entries.get(s.bridge.object);
    if (!e) {
      const [rx, rz] = s.bridge.rotunda, [cx, cz] = s.bridge.cab;
      e = {object: s.bridge.object, stands: [], rotunda: s.bridge.rotunda, cab: s.bridge.cab, yaw: Math.atan2(cx - rx, -(cz - rz)), length: Math.hypot(cx - rx, cz - rz),
        g0: 0, g1: 0, handle: null, controller: null};
      entries.set(s.bridge.object, e);
    }
    e.stands.push(s);
    s.entry = e;
  }
  return entries;
}

// The jet bridges of one object, whichever stands name it, are drawn once. Which stand has the bridge at a time: the one
// whose occupancy is current and started first (the lower id on a tie); the others plan without a bridge (so their stairs
// work) for the occupancy that overlaps it.
export function bridgeLoses(stand, occupancy, siblings) {
  for (const other of siblings) {
    if (other === stand) continue;
    for (const o of other.occupancies ?? []) {
      if (!(o.start < occupancy.end && occupancy.start < o.end)) continue;
      if (o.start < occupancy.start || (o.start === occupancy.start && other.id < stand.id)) return true;
    }
  }
  return false;
}

// ------------------------------------------------------------------------------------------------------- occupancies
// An occupancy of a stand: {start (the aircraft stops), end (its pushback starts), pushSeconds, tailEnd, arrives, departs,
// arrival, departure (the movements), target, taxiStart (an arrival's taxi begins)}, in clock seconds. They are found by
// bisection in the flight service's own paths, not guessed from the reserved window `m.occupancy`: the arrival's ground
// path ends where the sampled phase becomes 'parked', the departure's begins where it stops being 'parked', and the
// pushback lasts while the phase is 'pushback'. A rotation (arrival and departure of one aircraft on a stand) is one trip
// whose sampler changes movement at the midpoint of the parked interval: that is where to start both searches.
const EPS_S = 0.05;
const scratchPose = {};
const phaseOf = (trip, t) => { trip.sample(t, scratchPose); return scratchPose.phase; };
const isGround = phase => phase === 'taxi' || phase === 'hold' || phase === 'parked' || phase === 'pushback';
// The smallest t in (lo, hi] where pred holds, given pred(lo) false and pred(hi) true.
function firstTrue(pred, lo, hi) {
  while (hi - lo > EPS_S) { const mid = (lo + hi) / 2; if (pred(mid)) hi = mid; else lo = mid; }
  return hi;
}

// The trips of a compiled flight service, by the stand each parks at: {trip, offset} (offset: seconds the trip is shifted
// on the clock; the adjacent days of a weekly table and the loop of a dated one), found once from the minute buckets.
const targetCache = new WeakMap();
export function standTargets(compiled) {
  if (targetCache.has(compiled)) return targetCache.get(compiled);
  const seen = new Set(), byStand = new Map(), pose = {};
  for (const bucket of compiled.buckets ?? []) {
    for (const c of bucket) {
      const target = c.target;
      if (seen.has(target)) continue;
      seen.add(target);
      const m = target.trip.sample(target.trip.start, pose);
      const id = m?.stand?.id;
      if (id === undefined || id === null) continue;
      if (!byStand.has(String(id))) byStand.set(String(id), []);
      byStand.get(String(id)).push(target);
    }
  }
  targetCache.set(compiled, byStand);
  return byStand;
}

function pushbackSeconds(trip, pushStart, end) {
  if (phaseOf(trip, pushStart + 0.2) !== 'pushback') return 0;
  const hi = Math.min(end, pushStart + 900);
  if (phaseOf(trip, hi) === 'pushback') return hi - pushStart;
  return firstTrue(t => phaseOf(trip, t) !== 'pushback', pushStart + 0.2, hi) - pushStart;
}

export function deriveOccupancy(target) {
  const {trip, offset} = target, t0 = trip.start, t1 = trip.end;
  if (!(t1 > t0)) return null;
  const first = trip.sample(t0, scratchPose), last = trip.sample(t1, scratchPose);
  if (!first || !last) return null;
  let stop, pushStart, arrival = null, departure = null;
  if (first !== last) {                                          // a rotation: arrival, then departure
    const change = firstTrue(t => trip.sample(t, scratchPose) !== first, t0, t1);
    if (phaseOf(trip, change) !== 'parked') return null;
    stop = firstTrue(t => phaseOf(trip, t) === 'parked', t0, change);
    pushStart = firstTrue(t => phaseOf(trip, t) !== 'parked', change, t1);
    arrival = first; departure = last;
  } else if (first.direction === 'arrival') {                    // arrival only: parked until the trip ends
    if (phaseOf(trip, t1) !== 'parked') return null;
    stop = firstTrue(t => phaseOf(trip, t) === 'parked', t0, t1);
    pushStart = t1; arrival = first;
  } else {                                                       // departure only: parked from the start of the trip
    if (phaseOf(trip, t0) !== 'parked') return null;
    stop = t0;
    pushStart = firstTrue(t => phaseOf(trip, t) !== 'parked', t0, t1);
    departure = first;
  }
  if (!(pushStart > stop)) return null;
  const pushSeconds = departure ? pushbackSeconds(trip, pushStart, t1) : 0;
  let taxiStart = NaN;
  if (arrival) taxiStart = firstTrue(t => isGround(phaseOf(trip, t)), t0, stop);
  return {
    start: stop + offset, end: pushStart + offset, pushSeconds, tailEnd: pushStart + offset + pushSeconds + TAIL_S,
    arrives: !!arrival, departs: !!departure, arrival, departure, target, taxiStart: taxiStart + offset,
  };
}

// Every occupancy of a stand in the compiled service, by start time.
export function occupanciesOf(compiled, standId) {
  const list = [];
  for (const target of standTargets(compiled).get(String(standId)) ?? []) {
    const o = deriveOccupancy(target);
    if (o) list.push(o);
  }
  return list.sort((a, b) => a.start - b.start);
}

// The occupancy current at `t`: the latest that has started (`lead` seconds early: a depot vehicle leaves before the aircraft stops) and
// whose tail (pushback and the tug's way home) has not ended.
export function occupancyAt(list, t, lead = 0) {
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].start - lead <= t) return t < list[i].tailEnd ? list[i] : null;
  }
  return null;
}

// ------------------------------------------------------------------------------------------------------------ clearance
// Whether no aircraft on the ground (parked or moving) is within `radius` of a point during [t0, t1]: what the planner asks a service
// vehicle's trip before it crosses a taxi lane (planTurnaround input `clearance`). Found from the flight service's own paths: the
// minute buckets name the trips that are active in each minute (their padded spheres reject the far ones), a trip's ground poses of
// a minute are boxed once (sampled every CLEAR_STEP_S, padded by CLEAR_PAD_M), and only a trip whose box reaches the point is sampled
// again, second by second of the interval, for the distance. `ignore` is a trip target not to count: the aircraft of the stand the
// vehicle works for. It is asked only while a plan is built (a few dozen times), never per frame; deterministic.
export const CLEAR_STEP_S = 2, CLEAR_PAD_M = 10;
const clearCache = new WeakMap();
export function clearanceOf(compiled) {
  if (clearCache.has(compiled)) return clearCache.get(compiled);
  const boxes = new WeakMap(), pose = {}, buckets = compiled?.buckets ?? [], bucketS = 60;
  const boxOf = (target, minute) => {
    let byMinute = boxes.get(target);
    if (!byMinute) boxes.set(target, byMinute = new Map());
    if (byMinute.has(minute)) return byMinute.get(minute);
    const {trip, offset} = target, t0 = Math.max(minute * bucketS, trip.start + offset), t1 = Math.min((minute + 1) * bucketS, trip.end + offset);
    let box = null;
    for (let t = t0; t <= t1 + 1e-6; t += CLEAR_STEP_S) {
      trip.sample(Math.min(t, t1) - offset, pose);
      if (!isGround(pose.phase)) continue;
      if (!box) box = [pose.x, pose.x, pose.z, pose.z];
      else { box[0] = Math.min(box[0], pose.x); box[1] = Math.max(box[1], pose.x); box[2] = Math.min(box[2], pose.z); box[3] = Math.max(box[3], pose.z); }
    }
    if (box) { box[0] -= CLEAR_PAD_M; box[1] += CLEAR_PAD_M; box[2] -= CLEAR_PAD_M; box[3] += CLEAR_PAD_M; }
    byMinute.set(minute, box);
    return box;
  };
  const clear = (x, z, radius, t0, t1, ignore = null) => {
    if (!buckets.length || !(t1 >= t0)) return true;
    const first = Math.max(0, Math.floor(t0 / bucketS)), last = Math.min(buckets.length - 1, Math.floor(t1 / bucketS));
    for (let minute = first; minute <= last; minute++) {
      for (const c of buckets[minute]) {
        const target = c.target;
        if (target === ignore || c.end < t0 || c.start > t1) continue;
        if (Math.hypot(c.x - x, c.z - z) > c.radius + radius) continue;
        const box = boxOf(target, minute);
        if (!box || x < box[0] - radius || x > box[1] + radius || z < box[2] - radius || z > box[3] + radius) continue;
        const a = Math.max(t0, c.start), b = Math.min(t1, c.end), {trip, offset} = target;
        for (let t = a; t <= b + 1e-6; t += CLEAR_STEP_S) {
          trip.sample(Math.min(t, b) - offset, pose);
          if (isGround(pose.phase) && Math.hypot(pose.x - x, pose.z - z) < radius) return false;
        }
      }
    }
    return true;
  };
  clearCache.set(compiled, clear);
  return clear;
}

// ----------------------------------------------------------------------------------------------------------- selection
// How many of the stands, nearest first, fit in `cap` instances: the longest prefix whose weights add up to at most the cap
// (and at most `max` stands). The farthest are dropped as whole stands.
export function fitPrefix(weights, count, cap, max = Infinity) {
  let sum = 0, n = 0;
  while (n < count && n < max && sum + weights[n] <= cap) { sum += weights[n]; n++; }
  return n;
}

// --------------------------------------------------------------------------------------------- the follow-me carry-on
// Where the follow-me car carries on when the aircraft turns off the taxiway for its stand: from the junction at the end of the
// stand's lead-in edge, along the taxi edge that continues the aircraft's direction of travel most nearly straight (at most
// CARRY_TURN_MAX_DEG of turn; a lead-in or a runway never counts), following such edges for CARRY_MIN_M to CARRY_MAX_M along their
// mapped shapes. No such edge, or less than CARRY_FLOOR_M of them (a T-junction, a dead end): null, and the arrival has no car.
// `network` is an airfield network ({nodes, edges [a, b, kind, name, length, oneway, flat inner shape, src], stand(id)} in the
// world frame, airfield-network.js); `heading` is the direction of travel at the junction in radians from north, clockwise.
export const CARRY_MIN_M = 80, CARRY_MAX_M = 150, CARRY_FLOOR_M = 40, CARRY_TURN_MAX_DEG = 45;
const CARRY_PROBE_M = 6;
const adjacencyCache = new WeakMap();
function adjacency(network) {
  if (adjacencyCache.has(network)) return adjacencyCache.get(network);
  const list = Array.from({length: network.nodes.length}, () => []);
  network.edges.forEach((e, i) => { list[e[0]].push(i); list[e[1]].push(i); });
  adjacencyCache.set(network, list);
  return list;
}
const standOf = (network, id) => network?.stand?.(id) ?? network?.stands?.find(s => s.id === id) ?? null;
// The junction (the lead-in edge's end that is not the stand's own node) of a stand, [x, z], or null.
export function junctionOf(network, standId) {
  const stand = standOf(network, standId);
  const lead = stand && Number.isInteger(stand.lead) ? network.edges?.[stand.lead] : null;
  if (!lead) return null;
  const node = lead[0] === stand.node ? lead[1] : lead[0];
  return network.nodes[node] ? [network.nodes[node][0], network.nodes[node][1]] : null;
}
// The shape of edge `index` leaving `from`, as [x, z, x, z, ...] starting at the node; null when the edge is one-way the other way.
function leaving(network, index, from) {
  const e = network.edges[index], forward = e[0] === from;
  if (!forward && (e[1] !== from || e[5])) return null;
  const flat = [...network.nodes[e[0]], ...e[6], ...network.nodes[e[1]]];
  if (forward) return flat;
  const out = [];
  for (let i = flat.length - 2; i >= 0; i -= 2) out.push(flat[i], flat[i + 1]);
  return out;
}
const headingOf = (dx, dz) => Math.atan2(dx, -dz);
const turnBetween = (a, b) => Math.abs((((b - a) % (2 * Math.PI)) + 3 * Math.PI) % (2 * Math.PI) - Math.PI);
function straightest(network, node, heading, used) {
  let best = null;
  for (const index of adjacency(network)[node]) {
    const e = network.edges[index];
    if (used.has(index) || e[2] === 'lead_in' || e[2] === 'runway') continue;
    const shape = leaving(network, index, node);
    if (!shape) continue;
    let k = 2;
    while (k < shape.length - 2 && Math.hypot(shape[k] - shape[0], shape[k + 1] - shape[1]) < CARRY_PROBE_M) k += 2;
    const dx = shape[k] - shape[0], dz = shape[k + 1] - shape[1];
    if (!(Math.hypot(dx, dz) > 0.5)) continue;
    const turn = turnBetween(heading, headingOf(dx, dz));
    if (turn <= CARRY_TURN_MAX_DEG * radians && (!best || turn < best.turn)) best = {index, shape, turn, node: e[0] === node ? e[1] : e[0]};
  }
  return best;
}
export function carryOnFromNetwork(network, standId, heading, {minM = CARRY_MIN_M, maxM = CARRY_MAX_M} = {}) {
  const start = junctionOf(network, standId);
  const stand = standOf(network, standId);
  if (!start || !Number.isFinite(heading)) return null;
  const lead = network.edges[stand.lead];
  let node = lead[0] === stand.node ? lead[1] : lead[0];
  const used = new Set([stand.lead]), points = [start];
  let length = 0, h = heading;
  while (length < minM) {
    const next = straightest(network, node, h, used);
    if (!next) break;
    used.add(next.index);
    for (let i = 2; i < next.shape.length; i += 2) {
      const prev = points[points.length - 1], x = next.shape[i], z = next.shape[i + 1], d = Math.hypot(x - prev[0], z - prev[1]);
      if (d < 0.01) continue;
      if (length + d > maxM) {                                          // cut at maxM
        const f = (maxM - length) / d;
        points.push([prev[0] + (x - prev[0]) * f, prev[1] + (z - prev[1]) * f]);
        length = maxM;
        break;
      }
      points.push([x, z]); length += d;
      h = headingOf(x - prev[0], z - prev[1]);
    }
    if (length >= maxM) break;
    node = next.node;
  }
  return length >= CARRY_FLOOR_M && points.length > 1 ? points : null;
}
// The direction a ground path (`ground.sample(t, out)`, x, z) was travelling in when it passed `point` between seconds `from` and
// `to`: the bearing from where it was CARRY_BACK_M before to the nearest approach; NaN when the path never gets near the point.
const CARRY_BACK_M = 25, CARRY_NEAR_M = 50;
export function arrivalHeadingAt(ground, point, from, to) {
  if (!(to > from)) return NaN;
  const steps = Math.min(1200, Math.max(2, Math.ceil(to - from))), dt = (to - from) / steps;
  const pose = {x: 0, z: 0, heading: 0, phase: ''}, xs = new Float64Array(steps + 1), zs = new Float64Array(steps + 1);
  let best = -1, bestD = Infinity;
  for (let i = 0; i <= steps; i++) {
    ground.sample(from + i * dt, pose);
    xs[i] = pose.x; zs[i] = pose.z;
    const d = Math.hypot(pose.x - point[0], pose.z - point[1]);
    if (d < bestD) { bestD = d; best = i; }
  }
  if (!(bestD <= CARRY_NEAR_M)) return NaN;
  let k = best;
  while (k > 0 && Math.hypot(xs[k] - point[0], zs[k] - point[1]) < CARRY_BACK_M) k--;
  const dx = point[0] - xs[k], dz = point[1] - zs[k];
  return Math.hypot(dx, dz) > 1 ? headingOf(dx, dz) : NaN;
}

// The aircraft's path cuts the corner onto its lead-in, so it never touches the junction itself. The follow-me car must hand over
// where the path leaves the taxiway: the last point of the path, going back from its nearest approach to the carry-on's first
// point, that is on the line of the carry-on's first segment (within CARRY_LINE_M) and not past it. That point is put in front.
const CARRY_LINE_M = 1.2;
export function anchorCarry(ground, carry, from, to) {
  if (!carry || carry.length < 2 || !(to > from)) return carry;
  const [a, b] = carry, len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  if (!(len > 0.5)) return carry;
  const ux = (b[0] - a[0]) / len, uz = (b[1] - a[1]) / len;
  const steps = Math.min(1200, Math.max(2, Math.ceil(to - from))), dt = (to - from) / steps;
  const pose = {x: 0, z: 0, heading: 0, phase: ''}, xs = new Float64Array(steps + 1), zs = new Float64Array(steps + 1);
  let best = -1, bestD = Infinity;
  for (let i = 0; i <= steps; i++) {
    ground.sample(from + i * dt, pose);
    xs[i] = pose.x; zs[i] = pose.z;
    const d = Math.hypot(pose.x - a[0], pose.z - a[1]);
    if (d < bestD) { bestD = d; best = i; }
  }
  if (!(bestD <= CARRY_NEAR_M)) return carry;
  for (let k = best; k >= 0; k--) {
    const dx = xs[k] - a[0], dz = zs[k] - a[1], along = dx * ux + dz * uz, across = Math.abs(dx * uz - dz * ux);
    if (across <= CARRY_LINE_M && along <= 0.5 && Math.hypot(dx, dz) >= 1) return [[xs[k], zs[k]], ...carry];
    if (Math.hypot(dx, dz) > CARRY_NEAR_M * 2) break;
  }
  return carry;
}

// A least-recently-used cache of at most `limit` entries.
export function createPlanCache(limit) {
  const map = new Map();
  return {
    get(key) {
      if (!map.has(key)) return undefined;
      const value = map.get(key);
      map.delete(key); map.set(key, value);
      return value;
    },
    set(key, value) {
      map.delete(key); map.set(key, value);
      while (map.size > limit) map.delete(map.keys().next().value);
    },
    get size() { return map.size; },
    clear() { map.clear(); },
  };
}

// --------------------------------------------------------------------------------------------------------- the vehicles
// The pool and the far box of each element of a vehicle. A baggage train is its tug and `carts` carts.
const FAR_OF = {
  stairs: FAR_BOXES.stairs, beltloader: FAR_BOXES.beltloader, gpu: FAR_BOXES.gpu, tug: TURNAROUND_FAR.pushTug, baggageTug: FAR_BOXES.tug, cart: FAR_BOXES.cart,
  bus: FAR_BOXES.bus, bowser: FAR_BOXES.bowser, catering: TURNAROUND_FAR.catering,
};
const ELEMENT_CACHE = new Map();
export function vehicleElements(kind, carts = 2) {
  const key = `${kind}:${kind === 'baggage' ? carts : 0}`;
  if (!ELEMENT_CACHE.has(key)) {
    let list;
    switch (kind) {
      case 'stairs': list = [{pool: 'stairs', far: FAR_OF.stairs}]; break;
      case 'beltloader': list = [{pool: 'belt', far: FAR_OF.beltloader}]; break;
      case 'gpu': list = [{pool: 'gpu', far: FAR_OF.gpu}]; break;
      case 'tug': list = [{pool: 'pushTug', far: FAR_OF.tug}]; break;
      case 'bus': list = [{pool: 'bus', far: FAR_OF.bus}]; break;
      case 'bowser': list = [{pool: 'bowser', far: FAR_OF.bowser}]; break;
      case 'catering': list = [{pool: 'catering', far: FAR_OF.catering}]; break;
      case 'baggage': list = [{pool: 'tug', far: FAR_OF.baggageTug}, ...Array.from({length: carts}, () => ({pool: 'cart', far: FAR_OF.cart}))]; break;
      default: throw new Error(`turnaround: unknown vehicle ${kind}`);
    }
    ELEMENT_CACHE.set(key, Object.freeze(list));
  }
  return ELEMENT_CACHE.get(key);
}
// Distance behind the tug of the centre of cart i (the static layer's train, airfield-objects.js expandRow).
export const trainOffset = i => VEHICLE.tug[0] / 2 + CART_GAP_M + VEHICLE.cart[0] / 2 + i * (VEHICLE.cart[0] + CART_GAP_M);

// ------------------------------------------------------------------------------------------------------------ shaders
const FLOOR = BRIDGE.floor.toFixed(3), CAB_LEN = BRIDGE.cabLength.toFixed(3);
const GLSL = {
  bridge: {
    declare: 'attribute float aSeg;\nattribute vec4 aBridge;',
    normal: '',
    begin: `if (aSeg > 0.5 && aSeg < 1.5) { transformed.y += -position.z * aBridge.y; transformed.z *= (aBridge.x - ${CAB_LEN}); }
      else if (aSeg > 1.5) { transformed.z -= aBridge.x - ${CAB_LEN} * 0.5; transformed.y += mix(aBridge.z, aBridge.y, smoothstep(0.9, ${FLOOR} - 0.35, position.y)); }`,
  },
  plain: {declare: '', normal: '', begin: ''},
  // The groups of parts that share one mesh: `aPartV` names the part of each vertex, `aPartI` the part an instance is, and the vertices of
  // the others are collapsed (`GROUP_COLLAPSE`, in project_vertex). Each part keeps the deformation it has on its own.
  lift: {
    declare: 'attribute float aSeg;\nattribute vec2 aRaise;',
    normal: `if (aPartV > 0.5 && aPartV < 1.5 && aSeg > 0.5) { float bc = cos(aRaise.x), bs = sin(aRaise.x); vec3 bn = objectNormal;
      objectNormal.z = bn.z * bc - bn.y * bs; objectNormal.y = -bn.z * bs + bn.y * bc; }`,
    begin: `if (aPartV < 0.5) {
        if (aSeg > 0.5) transformed.y = ${FLIGHT_BASE_Y.toFixed(3)} + (transformed.y - ${FLIGHT_BASE_Y.toFixed(3)}) * aRaise.x;
      } else if (aPartV < 1.5) {
        if (aSeg > 0.5) { float bc = cos(aRaise.x), bs = sin(aRaise.x); vec2 bd = vec2(transformed.z - ${BELT_PIVOT[0].toFixed(3)}, transformed.y - ${BELT_PIVOT[1].toFixed(3)});
          transformed.z = ${BELT_PIVOT[0].toFixed(3)} + bd.x * bc - bd.y * bs; transformed.y = ${BELT_PIVOT[1].toFixed(3)} - bd.x * bs + bd.y * bc; }
      } else {
        if (aSeg > 0.5 && aSeg < 1.5) transformed.y += aRaise.x;
        else if (aSeg > 1.5) transformed.y = ${CATERING.columnY0.toFixed(3)} + (transformed.y - ${CATERING.columnY0.toFixed(3)}) * (1.0 + aRaise.x / ${(CATERING.floorY - CATERING.columnY0).toFixed(3)});
      }`,
  },
  rare: {
    declare: 'attribute float aSeg;\nattribute float aBar;',
    normal: '',
    begin: `if (aPartV < 0.5 && aSeg > 0.5) transformed.z = ${PUSH_TUG_FRONT_Z.toFixed(3)} + (transformed.z - ${PUSH_TUG_FRONT_Z.toFixed(3)}) * aBar;`,
  },
};
const GROUP_COLLAPSE = new Set(['lift', 'plain', 'rare']);
const COLLAPSE_DECLARE = 'attribute float aPartV;\nattribute float aPartI;';
const COLLAPSE_CODE = 'if (abs(aPartV - aPartI) > 0.5) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);';
const glowOf = (rgb = 'vColor') => `totalEmissiveRadiance += ${rgb} * vGlow * smoothstep(${NIGHT_ON[0]}, ${NIGHT_ON[1]}, uNight) * 2.6;`;

function vehicleMaterial(kind, lit, uniforms) {
  const material = new THREE.MeshStandardMaterial({vertexColors: true, roughness: 0.66, metalness: 0.12});
  const g = GLSL[kind];
  material.customProgramCacheKey = () => `turnaround-${kind}-${lit ? 'lit' : 'dull'}-v2`;
  material.onBeforeCompile = shader => {
    shader.uniforms.uNight = uniforms.night;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${lit ? 'attribute float aGlow;\nattribute float aLit;\nvarying float vGlow;' : ''}\n${g.declare}\n${GROUP_COLLAPSE.has(kind) ? COLLAPSE_DECLARE : ''}`)
      .replace('#include <beginnormal_vertex>', `#include <beginnormal_vertex>\n${g.normal}`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>\n${g.begin}`)
      .replace('#include <project_vertex>', `#include <project_vertex>\n${lit ? 'vGlow = aGlow * aLit;' : ''}\n${GROUP_COLLAPSE.has(kind) ? COLLAPSE_CODE : ''}`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\nuniform float uNight;\n${lit ? 'varying float vGlow;' : ''}`)
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>\n${lit ? glowOf() : ''}`);
  };
  return material;
}
// The shadow of a part that moves in the vertex shader moves with it.
function depthMaterial(kind) {
  const material = new THREE.MeshDepthMaterial({depthPacking: THREE.RGBADepthPacking});
  const g = GLSL[kind];
  material.customProgramCacheKey = () => `turnaround-depth-${kind}-v2`;
  material.onBeforeCompile = shader => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${g.declare}\n${GROUP_COLLAPSE.has(kind) ? COLLAPSE_DECLARE : ''}`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>\n${g.begin}`)
      .replace('#include <project_vertex>', `#include <project_vertex>\n${GROUP_COLLAPSE.has(kind) ? COLLAPSE_CODE : ''}`);
  };
  return material;
}
function markerMaterial() {
  const material = new THREE.MeshStandardMaterial({vertexColors: true, roughness: 0.8, metalness: 0.05});
  material.customProgramCacheKey = () => 'turnaround-marker-v1';
  material.onBeforeCompile = shader => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aSeg;\nattribute float aKind;')
      .replace('#include <project_vertex>', '#include <project_vertex>\n  if (abs(aSeg - aKind) > 0.5) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);');
  };
  return material;
}
// The beacon: a small amber lens and a glow. By the shared wall clock (`uBlink`, seconds) and a phase per instance the lens flashes
// BEACON_HZ times a second for BEACON_DUTY of each period, quickest at the start; while it flashes a camera-facing quad, in the same
// draw call, adds a soft amber glow whose size on the screen is bounded (BEACON_GLOW_PX) so that it reads at 300 m and does not swamp the
// view up close. By day the glow is a small hint, at night (`uNight`) it is full. Premultiplied blending: the lens is opaque, the glow
// adds light; nothing writes depth. No real light, no shadow.
export const BEACON_HZ = 1.0, BEACON_DUTY = 0.22, BEACON_GLOW_PX = {day: [5, 12], night: [10, 40]};     // diameter on a 900 px high view
function beaconMaterial(uniforms) {
  const [dayMin, dayMax] = BEACON_GLOW_PX.day, [nightMin, nightMax] = BEACON_GLOW_PX.night;
  const material = new THREE.ShaderMaterial({
    vertexColors: true, transparent: true, depthWrite: false, side: THREE.DoubleSide,
    blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
    blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    uniforms: {uBlink: uniforms.blink, uNight: uniforms.night, uRes: uniforms.res},
    vertexShader: `
      attribute float aPhase; attribute float aSeg; attribute vec2 aCorner;
      uniform float uBlink, uNight; uniform vec2 uRes;
      varying vec3 vColour; varying vec2 vCorner; varying float vSeg, vPulse, vNight;
      void main() {
        float p = fract(uBlink * ${BEACON_HZ.toFixed(2)} + aPhase);
        vPulse = p < ${BEACON_DUTY.toFixed(2)} ? 1.0 - 0.45 * p / ${BEACON_DUTY.toFixed(2)} : 0.0;
        vNight = smoothstep(${NIGHT_ON[0]}, ${NIGHT_ON[1]}, uNight);
        vColour = color; vCorner = aCorner; vSeg = aSeg;
        vec4 eye = modelViewMatrix * instanceMatrix * vec4(position, 1.0);
        if (aSeg > 0.5) {
          if (vPulse <= 0.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
          eye.z += 0.45;                                                  // in front of the lens, so that the lens does not hide the glow's middle
          gl_Position = projectionMatrix * eye;
          float dist = max(1.0, -eye.z);
          float px = mix(clamp(300.0 / dist, ${dayMin.toFixed(1)}, ${dayMax.toFixed(1)}), clamp(1300.0 / dist, ${nightMin.toFixed(1)}, ${nightMax.toFixed(1)}), vNight) * uRes.y / 900.0;
          gl_Position.xy += aCorner * px / uRes * gl_Position.w;
        } else gl_Position = projectionMatrix * eye;
      }`,
    fragmentShader: `
      varying vec3 vColour; varying vec2 vCorner; varying float vSeg, vPulse, vNight;
      void main() {
        if (vSeg < 0.5) {                                                  // the lens: always amber, brighter while it flashes, dimmer at night between flashes
          gl_FragColor = vec4(vColour * (mix(0.72, 0.4, vNight) + 0.28 * vPulse), 1.0);
        } else {
          float r = length(vCorner);
          if (r >= 1.0) discard;
          float a = (0.62 * (1.0 - smoothstep(0.05, 0.3, r)) + 0.8 * pow(1.0 - r, 2.0)) * vPulse * mix(0.3, 0.85, vNight);
          gl_FragColor = vec4(vec3(1.0, 0.62, 0.12) * a, 0.0);
        }
        #include <colorspace_fragment>
      }`,
  });
  material.customProgramCacheKey = () => 'turnaround-beacon-v2';
  return material;
}

// The stand wash: a soft, warm patch of light on the ground under an occupied stand, its aircraft and its service area, only at night.
// The apron's floodlights (airfield-objects.js `mastPools`, painted by the tile lighting) are few and fixed, each at most 55 m wide,
// so an aircraft's stand can lie half in the dark between them. This is not a light: it adds a little warm colour to the pavement
// (additive, no depth write, nothing is lit by it), one instanced quad per occupied stand in range, in one draw call, `aFade` 0 to 1
// from the occupancy. Flat in the middle and soft at the edge (a superellipse), so that it does not read as a spot.
export const WASH_PEAK = 0.06, WASH_AHEAD_M = 16, WASH_BEHIND_M = 4, WASH_ACROSS_FACTOR = 0.75, WASH_ACROSS_PAD_M = 4, WASH_FADE_IN_S = 12, WASH_FADE_OUT_S = 15;
function washMaterial(uniforms) {
  const material = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
    uniforms: {uNight: uniforms.night},
    vertexShader: `
      attribute float aFade; uniform float uNight; varying vec2 vUv; varying float vK;
      void main() {
        vUv = position.xz;
        vK = aFade * smoothstep(${NIGHT_ON[0]}, ${NIGHT_ON[1]}, uNight) * ${WASH_PEAK.toFixed(3)};
        gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: `
      varying vec2 vUv; varying float vK;
      void main() {
        vec2 a = abs(vUv); float r = pow(a.x * a.x * a.x + a.y * a.y * a.y, 1.0 / 3.0);
        float f = 1.0 - smoothstep(0.1, 1.0, r); float k = f * f * vK;
        gl_FragColor = vec4(vec3(1.0, 0.74, 0.46) * k, 1.0);
        #include <colorspace_fragment>
      }`,
  });
  material.customProgramCacheKey = () => 'turnaround-wash-v1';
  return material;
}

// The people: one figure, a gait in the vertex shader. Per instance `aFig` = (gait phase in cycles, pose, walk amplitude 0..1, wands 0|1) and
// `aVest` = (jacket colour rgb, reflectivity 0..1); per vertex `aSeg` names the part (0 body, 1 and 2 legs, 3 and 4 arms, 5 and 6 wands). The legs
// swing about the hip, opposite arms against them, and the body dips as the legs spread (PERSON.hipY), all from the phase: so the pose is a
// pure function of the sim clock and a paused clock freezes the step. Pose 2 raises the arms and moves them alternately (a marshal's "come
// ahead"), pose 3 crosses them overhead (stop). A jacket is a pure white vertex that takes `aVest`. At night a vest keeps a little light of its own
// (retroreflective: it never goes black and never glows) and the wands are lit.
export const PEOPLE_GAIT = {legSwing: 0.62, armSwing: 0.8, comeAhead: [2.2, 0.55, -0.3], stop: [2.85, 0.75]};
const PERSON_BEGIN = `float fgPh = aFig.x, fgMv = aFig.z, fgPose = aFig.y, fgSw = sin(6.2831853 * fgPh);
      float fgLeg = ${PEOPLE_GAIT.legSwing.toFixed(2)} * fgMv * fgSw;
      float fgBob = ${PERSON.hipY.toFixed(2)} * (cos(fgLeg) - 1.0);
      vec3 fgP = transformed;
      if (aSeg > 0.5 && aSeg < 2.5) {
        float a = aSeg < 1.5 ? fgLeg : -fgLeg, c = cos(a), s = sin(a);
        vec3 r = fgP - vec3(0.0, ${PERSON.hipY.toFixed(2)}, 0.0);
        fgP = vec3(r.x, r.y * c - r.z * s, r.y * s + r.z * c) + vec3(0.0, ${PERSON.hipY.toFixed(2)}, 0.0);
      } else if (aSeg > 2.5) {
        float side = (abs(aSeg - 3.0) < 0.5 || abs(aSeg - 5.0) < 0.5) ? 1.0 : -1.0, th, psi;
        if (fgPose < 1.0) { th = -${PEOPLE_GAIT.armSwing.toFixed(2)} * side * fgLeg; psi = 0.06; }
        else if (fgPose < 2.5) { th = ${PEOPLE_GAIT.comeAhead[0].toFixed(2)} + ${PEOPLE_GAIT.comeAhead[1].toFixed(2)} * side * fgSw; psi = ${PEOPLE_GAIT.comeAhead[2].toFixed(2)}; }
        else { th = ${PEOPLE_GAIT.stop[0].toFixed(2)}; psi = ${PEOPLE_GAIT.stop[1].toFixed(2)}; }
        psi *= side;
        vec3 sh = vec3(side * ${PERSON.shoulder[0].toFixed(2)}, ${PERSON.shoulder[1].toFixed(2)}, 0.0), r = fgP - sh;
        float c = cos(th), s = sin(th), c2 = cos(psi), s2 = sin(psi);
        r = vec3(r.x, r.y * c - r.z * s, r.y * s + r.z * c);
        r = vec3(r.x * c2 - r.y * s2, r.x * s2 + r.y * c2, r.z);
        fgP = r + sh;
      }
      transformed = fgP + vec3(0.0, fgBob, 0.0);`;
const PERSON_COLLAPSE = 'if (aSeg > 4.5 && aFig.w < 0.5) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);';
function personMaterial(uniforms) {
  const material = new THREE.MeshStandardMaterial({vertexColors: true, roughness: 0.82, metalness: 0.02});
  material.customProgramCacheKey = () => 'turnaround-person-v1';
  material.onBeforeCompile = shader => {
    shader.uniforms.uNight = uniforms.night;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
        attribute float aSeg; attribute float aGlow; attribute vec4 aFig; attribute vec4 aVest;
        varying float vRefl; varying float vWand;`)
      .replace('#include <color_vertex>', `#include <color_vertex>
        float fgJacket = step(2.9, color.r + color.g + color.b);
        vColor.rgb = mix(vColor.rgb + aVest.rgb * 0.08 * step(0.5, aSeg) * step(aSeg, 2.5), aVest.rgb, fgJacket);
        vRefl = aVest.a * fgJacket; vWand = aGlow * aFig.w;`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>\n${PERSON_BEGIN}`)
      .replace('#include <project_vertex>', `#include <project_vertex>\n${PERSON_COLLAPSE}`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uNight; varying float vRefl; varying float vWand;')
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
        float fgNight = smoothstep(${NIGHT_ON[0]}, ${NIGHT_ON[1]}, uNight);
        totalEmissiveRadiance += vColor * (0.10 * vRefl + (0.07 + 0.30 * vRefl) * fgNight);
        totalEmissiveRadiance += vec3(1.0, 0.6, 0.15) * vWand * (0.45 + 2.2 * fgNight);`);
  };
  return material;
}
function personDepthMaterial() {
  const material = new THREE.MeshDepthMaterial({depthPacking: THREE.RGBADepthPacking});
  material.customProgramCacheKey = () => 'turnaround-person-depth-v1';
  material.onBeforeCompile = shader => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aSeg; attribute vec4 aFig;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>\n${PERSON_BEGIN}`)
      .replace('#include <project_vertex>', `#include <project_vertex>\n${PERSON_COLLAPSE}`);
  };
  return material;
}
// The jacket colours by `tone` (apron-people.js TONE): two hi-vis vests (lime, orange; reflective) and eight muted coats [r, g, b, reflective].
const TONE_COLOURS = ['lime', 'orange', '#5b6b7a', '#7a5c50', '#4e6a55', '#8a8478', '#6e5a7a', '#a35a4a', '#3f4a5c', '#b0a090'].map((name, i) => {
  const c = new THREE.Color(PALETTE[name] ?? name);
  return [c.r, c.g, c.b, i < 2 ? 1 : 0];
});

// ------------------------------------------------------------------------------------------------------------- pools
// The instances of one part: a mesh with `capacity` matrices and per-instance attributes, `count` of them in use. A static
// pool hands out handles and keeps the used instances together by moving the last one into a freed place; a dynamic pool is
// emptied and refilled each frame.
function createPool({name, geometry, material, capacity, attributes = {}, colour = false, casts = false, depth = null, group}) {
  for (const [key, size] of Object.entries(attributes)) geometry.setAttribute(key, new THREE.InstancedBufferAttribute(new Float32Array(capacity * size), size));
  const mesh = new THREE.InstancedMesh(geometry, material, capacity);
  mesh.name = `Turnaround ${name}`;
  mesh.count = 0;
  mesh.visible = false;
  mesh.frustumCulled = false;
  mesh.matrixAutoUpdate = false;
  mesh.receiveShadow = true;
  mesh.castShadow = casts;
  if (casts && depth) mesh.customDepthMaterial = depth;
  mesh.raycast = () => {};
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  if (colour) mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3);
  group.add(mesh);
  const pool = {
    name, mesh, capacity, count: 0, owners: new Array(capacity).fill(null), matrix: mesh.instanceMatrix.array, dirty: false, geometry,
    triangles: geometry.userData.triangles ?? 12,
    attr: Object.fromEntries(Object.entries(attributes).map(([key, size]) => [key, {array: geometry.getAttribute(key).array, size, buffer: geometry.getAttribute(key)}])),
    colour: colour ? mesh.instanceColor.array : null,
    alloc(handle) {
      if (pool.count >= capacity) return false;
      const i = pool.count++;
      handle.pool = pool; handle.index = i; pool.owners[i] = handle;
      for (const a of Object.values(pool.attr)) a.array.fill(0, i * a.size, (i + 1) * a.size);
      pool.dirty = true;
      return true;
    },
    free(handle) {
      const i = handle.index, last = --pool.count;
      if (i < 0 || i > last) { pool.count++; return; }
      if (i !== last) {
        pool.matrix.copyWithin(i * 16, last * 16, last * 16 + 16);
        for (const a of Object.values(pool.attr)) a.array.copyWithin(i * a.size, last * a.size, (last + 1) * a.size);
        if (pool.colour) pool.colour.copyWithin(i * 3, last * 3, last * 3 + 3);
        const moved = pool.owners[last];
        pool.owners[i] = moved; moved.index = i;
      }
      pool.owners[last] = null;
      handle.pool = null; handle.index = -1;
      pool.dirty = true;
    },
    flush() {
      mesh.count = pool.count;
      mesh.visible = pool.count > 0;
      if (!pool.dirty) return;
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      for (const a of Object.values(pool.attr)) a.buffer.needsUpdate = true;
      pool.dirty = false;
    },
  };
  return pool;
}

// One part of a shared mesh as a pool of its own: `alloc(handle)` takes an instance of the shared pool and names the part in it, `free`
// gives it back; `matrix`, `attr` and `dirty` are the shared pool's. A handle's `pool` is its view.
function partView(shared, id) {
  const view = {
    shared, id, count: 0, capacity: shared.capacity, matrix: shared.matrix, attr: shared.attr, triangles: shared.geometry.userData.partTriangles[id],
    get dirty() { return shared.dirty; }, set dirty(value) { shared.dirty = value; },
    alloc(handle) {
      if (!shared.alloc(handle)) return false;
      handle.pool = view;
      shared.attr.aPartI.array[handle.index] = id;
      view.count++;
      return true;
    },
    free(handle) {
      if (!(handle.index >= 0)) return;
      shared.free(handle);
      view.count--;
    },
  };
  return view;
}

// ----------------------------------------------------------------------------------------------------------- the layer
// A home pose key is a vehicle kind, a depot's is `<kind>#<place>`.
const baseKind = key => { const i = key.indexOf('#'); return i < 0 ? key : key.slice(0, i); };
const slotNumber = key => Number(key.slice(key.indexOf('#') + 1));
const standardNight = night => (typeof night === 'number' ? night : night ? 1 : 0);

export function createTurnaroundLayer({
  scene, service, flights, network = null, project = null, elevation = null, profile = null, night = false, setting = 'never',
  followMe = null, carryOn = null, objects = null, now = () => (globalThis.performance?.now?.() ?? Date.now()) / 1000, planner: plannerModule = planner,
}) {
  const budget = budgetFor(profile);
  const phone = isPhone(profile);
  const decoded = service && typeof service.stands?.get === 'function' ? service : decodeService(service, project ?? (p => p));
  const off = () => ({enabled: false, frame: () => false, status: () => null, setVisible() {}, stats: () => ({enabled: false, drawCalls: 0, instances: 0}), dispose() {}, object: null, hide: () => false});
  if (!decoded || !decoded.stands.size || !budget.instances) return off();
  const uniforms = {night: {value: 0}, blink: {value: 0}, res: {value: new THREE.Vector2(1280, 720)}};
  const group = new THREE.Group();
  group.name = 'Turnaround';
  group.visible = false;
  scene.add(group);
  const bridgeGroup = new THREE.Group();            // the jet bridges: structures, drawn whatever the distance (see ensureBridgePool)
  bridgeGroup.name = 'Turnaround jet bridges';
  scene.add(bridgeGroup);
  let bridgePool = null, bridgesPending = 0, bridgeTryAt = 0;

  let compiled = null, bound = {stands: [], byId: new Map(), hide: new Set(), hidden: () => false, bridges: new Map(), depots: [], depotByKey: new Map()};
  let pools = null, views = null, grid = new Map(), disposed = false, frameNo = 0, nightValue = standardNight(night), visible = true;
  const plans = createPlanCache(budget.plans);
  const candidates = [], candidateD2 = [], selected = [], stale = [];
  const frustum = new THREE.Frustum(), vp = new THREE.Matrix4(), cam = new THREE.Vector3(), tmpPoint = new THREE.Vector3();
  const counters = {planned: 0, derived: 0, sampled: 0, written: 0, planBuilds: 0, followPlans: 0};
  let last = {inRange: 0, selected: 0, active: 0, sampled: 0, planned: 0, derived: 0, staticInstances: 0, dynamicInstances: 0, beacons: 0, markers: 0, washes: 0, people: 0, marshals: 0, dropped: 0, nearInstances: 0, farInstances: 0};
  let followCount = 0, rr = 0, deriveThisFrame = 0, wall = 0, lastPlanAt = -Infinity, planAllowed = false;
  // A plan costs up to 15 ms: at most one per PLAN_INTERVAL_S of wall time, whichever stand asks first (they ask nearest first).
  const takePlan = () => {
    if (!planAllowed) return false;
    planAllowed = false; lastPlanAt = wall;
    return true;
  };
  const followScratch = {x: 0, z: 0, heading: 0, moving: false, beacon: false, visible: false};
  const standGroundRefresh = 60;
  let frameMark = 0;

  const groundAt = (x, z) => {
    if (!elevation) return 0;
    const y = elevation(x, z);
    return Number.isFinite(y) ? y : NaN;
  };

  // ---------------------------------------------------------------------------------------------------------- binding
  function rebind(next) {
    releaseAll();
    compiled = next;
    clearance = compiled ? clearanceOf(compiled) : () => true;
    plans.clear();
    const field = compiled?.field;
    bound = bindStands(decoded, field?.stands ?? network?.stands ?? []);
    grid = new Map();
    for (const s of [...bound.stands, ...bound.depots]) {
      const key = cellKey(Math.floor(s.x / RANGE_M), Math.floor(s.z / RANGE_M));
      if (!grid.has(key)) grid.set(key, []);
      grid.get(key).push(s);
    }
    ensureBridgePool();
    objects?.setHide?.(bound.stands.length ? bound.hidden : null);
  }
  // Every jet bridge of the served stands in one pool: written once at its mapped pose when its ground is known (terrain may
  // load later: tried again every 30 frames), moved only by the docking of an occupied stand within range.
  function ensureBridgePool() {
    if (bridgePool) { bridgePool.geometry.dispose(); bridgePool.mesh.material.dispose(); bridgePool.mesh.customDepthMaterial?.dispose?.(); bridgePool.mesh.dispose?.(); bridgeGroup.remove(bridgePool.mesh); bridgePool = null; }
    bridgesPending = bound.bridges.size;
    if (!bridgesPending) return;
    bridgePool = createPool({name: 'jet bridges', geometry: buildTurnaroundPart('bridge'), material: vehicleMaterial('bridge', false, uniforms), capacity: bridgesPending,
      attributes: {aBridge: 4}, casts: !phone, depth: depthMaterial('bridge'), group: bridgeGroup});
    bridgeTryAt = 0;
  }
  function resolveBridges() {
    if (!bridgePool) return false;
    if (bridgesPending > 0 && frameNo >= bridgeTryAt) {
      bridgeTryAt = frameNo + 30;
      for (const e of bound.bridges.values()) {
        if (e.handle) continue;
        e.g0 = groundAt(e.rotunda[0], e.rotunda[1]); e.g1 = groundAt(e.cab[0], e.cab[1]);
        if (!Number.isFinite(e.g0)) continue;
        if (!Number.isFinite(e.g1)) e.g1 = e.g0;
        e.handle = {pool: null, index: -1};
        bridgePool.alloc(e.handle);
        writeBridge(e, e.yaw, e.length, 0);
        refreshBridge(e, lastClock);                                  // a stand sampled before the handle existed has the bridge already
        bridgesPending--;
      }
    } else if (elevation && frameNo % 300 === 0) {                   // the terrain under a bridge may have been refined
      for (const e of bound.bridges.values()) {
        if (!e.handle || e.controller) continue;
        const g0 = groundAt(e.rotunda[0], e.rotunda[1]), g1 = groundAt(e.cab[0], e.cab[1]);
        if (Number.isFinite(g0) && Number.isFinite(g1) && (Math.abs(g0 - e.g0) > 0.05 || Math.abs(g1 - e.g1) > 0.05)) { e.g0 = g0; e.g1 = g1; writeBridge(e, e.yaw, e.length, 0); }
      }
    }
    const wrote = bridgePool.dirty;
    bridgePool.flush();
    bridgeGroup.visible = visible;
    return wrote;
  }
  const cellKey = (cx, cz) => cx * 100003 + cz;

  // ------------------------------------------------------------------------------------------------------------ pools
  function ensurePools() {
    if (pools) return pools;
    const cap = budget.fixed, dyn = Math.max(1, budget.dynamic);
    // The vehicles' groups (TURNAROUND_GROUPS): one mesh each, a view per part that hands out instances of it.
    const sharedPool = (name, groupName, capacity, attributes) => createPool({
      name, geometry: buildTurnaroundGroup(groupName), material: vehicleMaterial(groupName, true, uniforms), capacity, attributes: {aLit: 1, aPartI: 1, ...attributes}, group,
      casts: !phone, depth: depthMaterial(groupName),
    });
    const farGeometry = new THREE.BoxGeometry(1, 1, 1);
    farGeometry.translate(0, 0.5, 0);
    farGeometry.userData.triangles = 12;
    pools = {
      lift: sharedPool('stairs, belt loaders and catering trucks', 'lift', cap, {aRaise: 2}),
      plain: sharedPool('power units, baggage tugs and carts', 'plain', cap, {}),
      rare: sharedPool('pushback tractors, follow-me cars, buses and bowsers', 'rare', cap + dyn, {aBar: 1}),
      far: createPool({name: 'far boxes', geometry: farGeometry, material: new THREE.MeshStandardMaterial({roughness: 0.8, metalness: 0.1}), capacity: budget.far, colour: true, group}),
      marker: createPool({name: 'chocks and cones', geometry: buildTurnaroundPart('marker'), material: markerMaterial(), capacity: dyn, attributes: {aKind: 1}, group}),
      beacon: createPool({name: 'beacons', geometry: buildTurnaroundPart('beacon'), material: beaconMaterial(uniforms), capacity: dyn, attributes: {aPhase: 1}, group}),
    };
    views = {};
    for (const [groupName, names] of Object.entries(TURNAROUND_GROUPS)) names.forEach((name, id) => { views[name] = partView(pools[groupName], id); });
    pools.beacon.mesh.onBeforeRender = renderer => renderer.getDrawingBufferSize(uniforms.res.value);
    if (budget.people > 0) {
      pools.people = createPool({name: 'people', geometry: buildTurnaroundPart('person'), material: personMaterial(uniforms), capacity: budget.people,
        attributes: {aFig: 4, aVest: 4}, casts: !phone, depth: personDepthMaterial(), group});
    }
    if (budget.wash > 0) {
      const flat = new THREE.PlaneGeometry(2, 2).rotateX(-Math.PI / 2);
      flat.userData.triangles = 2;
      pools.wash = createPool({name: 'stand wash', geometry: flat, material: washMaterial(uniforms), capacity: budget.wash, attributes: {aFade: 1}, group});
      pools.wash.mesh.receiveShadow = false;
      pools.wash.mesh.renderOrder = 2;
    }
    return pools;
  }

  // ------------------------------------------------------------------------------------------- writing the instances
  function putMatrix(h, x, y, z, yaw, far) {
    const pool = h.pool;
    if (far) composeMatrix(pool.matrix, h.index * 16, x, y, z, yaw, 0, far.size[0], far.size[1], far.size[2]);
    else composeMatrix(pool.matrix, h.index * 16, x, y, z, yaw, 0, 1, 1, 1);
    pool.dirty = true;
  }
  // One vehicle at pose `o` {x, z, heading (rad), carts, raise, beacon}: every element of it, near or far.
  function writeVehicle(s, key, o, sills) {
    const handles = s.handles[key];
    if (!handles || handles[0].index < 0) return;
    const kind = baseKind(key);
    const far = s.level === LEVEL_FAR, y = s.ground, elements = vehicleElements(kind, o.carts || handles.length - 1);
    const h0 = handles[0];
    if (far) {
      putMatrix(h0, o.x, y, o.z, o.heading, elements[0].far);
      if (kind === 'baggage') {
        const fx = Math.sin(o.heading), fz = -Math.cos(o.heading);
        for (let i = 1; i < handles.length; i++) {
          const back = trainOffset(i - 1);
          putMatrix(handles[i], o.x - fx * back, y, o.z - fz * back, o.heading, elements[i].far);
        }
      }
      return;
    }
    putMatrix(h0, o.x, y, o.z, o.heading, null);
    const lit = o.beacon ? 1 : 0;
    if (h0.pool.attr.aLit) h0.pool.attr.aLit.array[h0.index] = lit;
    if (kind === 'stairs') {
      const high = Math.max(0.7, Math.min(2.2, ((sills?.stairs ?? 2.8) - FLIGHT_BASE_Y) / (FLIGHT_PLATFORM_Y - FLIGHT_BASE_Y)));
      h0.pool.attr.aRaise.array[2 * h0.index] = STAIRS_LOW_SCALE + (high - STAIRS_LOW_SCALE) * o.raise;
    } else if (kind === 'beltloader') {
      const work = Math.max(BELT_MIN_RAD, Math.min(BELT_MAX_RAD, Math.asin(Math.max(-1, Math.min(1, ((sills?.belt ?? 1.3) + 0.35 - BELT_PIVOT[1]) / BELT_REACH_M)))));
      h0.pool.attr.aRaise.array[2 * h0.index] = BELT_STOW_RAD + (work - BELT_STOW_RAD) * o.raise;
    } else if (kind === 'tug') {
      h0.pool.attr.aBar.array[h0.index] = o.tow || 0;
    } else if (kind === 'baggage') {
      const fx = Math.sin(o.heading), fz = -Math.cos(o.heading);
      for (let i = 1; i < handles.length; i++) {
        const back = trainOffset(i - 1), h = handles[i];
        putMatrix(h, o.x - fx * back, y, o.z - fz * back, o.heading, null);
        h.pool.attr.aLit.array[h.index] = lit;
      }
    }
  }
  function writeIdle(s) {
    for (const key of Object.keys(s.homePose)) if (!(s.isDepot && (s.away >> slotNumber(key)) & 1)) writeVehicle(s, key, s.homePose[key], null);
  }
  // The depot vehicles of a stand's plan (bus, bowser, catering truck), one handle each by actor index, drawn while their pose is visible:
  // a plan can name any number of them, the pool a stand's reserve (ROAD_RESERVE) is meant for takes what it can.
  // A trip vehicle is near or far by its own distance from the camera, not its stand's: it may drive a long way along the roads.
  function writeTrip(s, index, o, plan) {
    const kind = o.kind, trip = s.trip;
    let h = trip[index];
    if (!h) h = trip[index] = {pool: null, index: -1, farBox: null};
    s.tripPos[2 * index] = o.visible ? o.x : NaN; s.tripPos[2 * index + 1] = o.z;
    if (!o.visible) { if (h.pool) { h.pool.free(h); h.farBox = null; } return; }
    const dx = o.x - cam.x, dz = o.z - cam.z, dy = s.ground - cam.y, d2 = dx * dx + dz * dz + dy * dy;
    const far = h.pool ? (h.farBox ? d2 < (NEAR_M - HYSTERESIS_M) ** 2 ? false : true : d2 > (NEAR_M + HYSTERESIS_M) ** 2) : d2 >= NEAR_M * NEAR_M;
    if (h.pool && far !== !!h.farBox) { h.pool.free(h); h.farBox = null; }
    if (!h.pool) {
      const element = vehicleElements(kind)[0];
      if (far || !views[element.pool].alloc(h)) {
        if (!pools.far.alloc(h)) return;
        const rgb = colourOf(element.far.colour);
        pools.far.colour[3 * h.index] = rgb[0]; pools.far.colour[3 * h.index + 1] = rgb[1]; pools.far.colour[3 * h.index + 2] = rgb[2];
        h.farBox = element.far;
      }
    }
    if (h.farBox) { putMatrix(h, o.x, s.ground, o.z, o.heading, h.farBox); return; }
    putMatrix(h, o.x, s.ground, o.z, o.heading, null);
    h.pool.attr.aLit.array[h.index] = o.flash || o.moving ? 1 : 0;
    if (kind === 'catering') {
      const sill = plan.actors[index]?.sill ?? CATERING.floorY;
      h.pool.attr.aRaise.array[2 * h.index] = Math.max(0, sill - CATERING.floorY) * o.raise;
    }
  }
  function freeTrips(s) {
    for (const h of s.trip) if (h?.pool) { h.pool.free(h); h.farBox = null; }
    if (s.followHandle?.pool) { s.followHandle.pool.free(s.followHandle); followCount--; }
  }

  // The bridge of an entry at yaw/length and a floor `lift` metres above the mapped one.
  function writeBridge(e, yaw, length, lift) {
    const h = e.handle;
    if (!h) return;
    const pool = h.pool, a = pool.attr.aBridge.array, dg = e.g1 - e.g0;
    composeMatrix(pool.matrix, h.index * 16, e.rotunda[0], e.g0, e.rotunda[1], yaw, 0, 1, 1, 1);
    a[4 * h.index] = length; a[4 * h.index + 1] = dg + lift; a[4 * h.index + 2] = dg; a[4 * h.index + 3] = 0;
    pool.dirty = true;
  }
  // The bridge follows the stand that has it (an active plan with a bridge), else it stands as mapped.
  function refreshBridge(e, t) {
    if (!e.handle) return;
    let owner = null;
    for (const s of e.stands) {
      if (s.slotted && s.active && s.plan && s.out.bridge) {
        if (!owner || s.active.start < owner.active.start) owner = s;
      }
    }
    if (!owner) { writeBridge(e, e.yaw, e.length, 0); e.controller = null; return; }
    const b = owner.out.bridge, plan = owner.plan.bridge;
    let progress = b.docked ? 1 : 0;
    if (plan && Number.isFinite(plan.dockStart) && Number.isFinite(plan.undockStart)) {
      const D = plannerModule.TURNAROUND?.BRIDGE_DOCK_S ?? 30;
      progress = plan.docks ? ease((t - plan.dockStart) / D) * (1 - ease((t - plan.undockStart) / D)) : 0;
    }
    const lift = (b.sill - BRIDGE.floor) * ease(3 * progress - 2);
    writeBridge(e, b.yaw, b.length, lift);
    e.controller = owner;
  }

  // ------------------------------------------------------------------------------------------------ slots and levels
  function allocLevel(s, level) {
    s.level = level;
    s.handles = {};
    for (const key of Object.keys(s.homePose)) {
      if (s.isDepot && (s.away >> slotNumber(key)) & 1) continue;      // the vehicle of this place is on a trip
      allocSlot(s, key, level);
    }
    if (s.isDepot) s.shownAway = s.away;
  }
  function allocSlot(s, key, level) {
    const home = s.homePose[key], handles = [];
    for (const element of vehicleElements(baseKind(key), home.carts)) {
      const pool = level === LEVEL_FAR ? pools.far : views[element.pool], h = {pool: null, index: -1};
      pool.alloc(h);
      if (h.index >= 0 && level === LEVEL_FAR) {
        const rgb = colourOf(element.far.colour);
        pool.colour[3 * h.index] = rgb[0]; pool.colour[3 * h.index + 1] = rgb[1]; pool.colour[3 * h.index + 2] = rgb[2];
      }
      handles.push(h);
    }
    s.handles[key] = handles;
  }
  function freeSlot(s, key) {
    for (const h of s.handles[key] ?? []) h.pool?.free(h);
    delete s.handles[key];
  }
  function freeLevel(s) {
    for (const handles of Object.values(s.handles)) for (const h of handles) h.pool?.free(h);
    s.handles = {};
    s.level = -1;
    freeTrips(s);
  }
  function admit(s, level) {
    allocLevel(s, level);
    s.slotted = true;
    writeIdle(s);
    s.forceSample = true;
    if (s.entry) refreshBridge(s.entry, 0);
  }
  function release(s) {
    clearTrips(s);
    freeLevel(s);
    s.slotted = false; s.active = null; s.plan = null; s.aircraft = null; s.planned = null; s.followOcc = null; s.follow = null;
    s.out.length = 0; s.out.bridge = null;
    if (s.entry) refreshBridge(s.entry, 0);                         // out of range: the bridge stands at its mapped pose again
  }
  function releaseAll() {
    for (const s of bound.stands) if (s.slotted) release(s);
    for (const d of bound.depots) { if (d.slotted) release(d); d.away = 0; }
    for (const s of bound.stands) { s.occupancies = null; }
    selected.length = 0;
  }
  const colours = new Map();
  const colourOf = name => {
    if (!colours.has(name)) { const c = new THREE.Color(PALETTE[name] ?? name); colours.set(name, [c.r, c.g, c.b]); }
    return colours.get(name);
  };

  // --------------------------------------------------------------------------------------------- plans and occupancies
  function ensureOccupancies(s) {
    if (s.occupancies) return true;
    if (!compiled) return false;
    s.occupancies = occupanciesOf(compiled, s.id);
    counters.derived++;
    return true;
  }
  const seedOf = (s, o) => `${compiled?.plan?.date ?? ''}|${s.id}|${(o.arrival ?? o.departure)?.sourceIndex ?? ''}`;
  const apron = decoded.roads ? createApronRoads(decoded.roads) : null;
  let clearance = () => true;
  function planInput(s, o, withBridge) {
    const m = o.departure ?? o.arrival;
    const home = {};
    for (const kind of HOME_KINDS) if (s.home[kind]) home[kind] = s.home[kind];
    const bridge = withBridge && s.bridge ? s.bridge : null;
    return {
      start: o.start, end: o.end, arrives: o.arrives, departs: o.departs, pushback: {seconds: o.pushSeconds},
      type: m.visualType ?? m.type, airframe: m.aircraftDescriptor?.airframe, sizeClass: m.sizeClass ?? s.sizeClass,
      stand: {id: s.id, stop: [s.x, s.z], heading_deg: s.headingDeg, bridge: s.bridgeFlag},
      service: {home, bridge}, seed: seedOf(s, o),
      ...(apron && s.roaded ? {roads: apron, clearance: (x, z, radius, t0, t1) => clearance(x, z, radius, t0, t1, o.target)} : null),
    };
  }
  const planKey = (s, o, withBridge) => `${s.id}|${Math.round(o.start * 10)}|${Math.round(o.end * 10)}|${withBridge ? 1 : 0}`;
  function bridgeLosesNow(s, o) {
    if (!s.bridge || s.entry.stands.length < 2) return false;
    for (const other of s.entry.stands) ensureOccupancies(other);
    return bridgeLoses(s, o, s.entry.stands);
  }
  const cachedPlan = (s, o) => plans.get(planKey(s, o, !!s.bridge && !bridgeLosesNow(s, o)));
  function planFor(s, o) {
    const withBridge = !!s.bridge && !bridgeLosesNow(s, o);
    const key = planKey(s, o, withBridge);
    let plan = plans.get(key);
    if (plan === undefined) {
      plan = plannerModule.planTurnaround(planInput(s, o, withBridge));
      plans.set(key, plan);
      counters.planBuilds++;
    }
    return plan;
  }
  function sill(plan) { return {stairs: plan?.st?.door1?.sill, belt: plan?.st?.holdAft?.sill}; }

  function bindPlan(s, o, plan) {
    clearTrips(s);
    s.active = o; s.plan = plan;
    if (plan.depotIdle) {                                            // the depot of each of the plan's trip vehicles, from its visits
      s.tripDepot = plan.actors.map(() => null);
      for (const v of plan.visits ?? []) s.tripDepot[v.actor] ??= bound.depotByKey.get(`${v.kind}|${v.depot.node}`) ?? null;
      s.tripSlot = s.tripDepot.map(() => -1);
      s.tripPos = new Float64Array(2 * plan.actors.length).fill(NaN);
    } else { s.tripDepot = null; s.tripSlot = null; s.tripPos = null; }
    s.sills = sill(plan);
    s.sampledAt = NaN; s.forceSample = true;
    const target = o.target;
    s.aircraft = (t, pose) => { target.trip.sample(t - target.offset, pose); };
  }
  function toIdle(s) {
    clearTrips(s);
    s.active = null; s.plan = null; s.aircraft = null; s.out.length = 0; s.out.bridge = null;
    writeIdle(s);
    if (s.entry) refreshBridge(s.entry, 0);
  }

  function updateState(s, t) {
    if (!ensureOccupancies(s)) return;
    const current = occupancyAt(s.occupancies, t, s.roaded ? planner.EARLY_START_S : 0);
    const o = current?.target.gone ? null : current;               // taken away while nobody looked (flight-layer.js)
    if (!o) {
      if (s.active || s.planned) { toIdle(s); s.planned = null; }
      // Nothing is on the stand: plan the next occupancy shortly before it starts, so that no plan is built when it begins.
      if (planAllowed) {
        const next = s.occupancies.find(x => x.start > t && x.start - t < PREPLAN_S);
        if (next && cachedPlan(s, next) === undefined && takePlan()) planFor(s, next);
      }
      return;
    }
    if (s.active === o) return;
    if (s.planned === o) return;                                   // the planner has nothing for this one (a light stand)
    let plan = cachedPlan(s, o);
    if (plan === undefined) {
      if (!takePlan()) return;                                     // until its plan exists the stand is drawn idle, equipment at home
      plan = planFor(s, o);
    }
    if (!plan.active) { if (s.active) toIdle(s); s.planned = o; return; }
    bindPlan(s, o, plan);
    s.planned = null;
  }

  function sampleStand(s, t) {
    plannerModule.sampleTurnaround(s.plan, t, s.out, s.aircraft);
    s.sampledAt = t; s.stale = false; s.forceSample = false;
    counters.sampled++;
    for (let i = 0; i < s.out.length; i++) {
      const o = s.out[i];
      if (s.tripDepot && s.plan.actors[i].depot) { writeTrip(s, i, o, s.plan); awayOf(s, i, o.visible); }
      else writeVehicle(s, o.kind, o, s.sills);
    }
    if (s.entry) refreshBridge(s.entry, t);
  }
  // A depot vehicle on the road may be in view when its stand is not: its last known place counts.
  function tripInView(s) {
    const p = s.tripPos;
    if (!p) return false;
    for (let i = 0; i < p.length; i += 2) if (p[i] === p[i] && frustum.containsPoint(tmpPoint.set(p[i], s.ground + 2, p[i + 1]))) return true;
    return false;
  }
  // The depot place of trip vehicle `i` of a stand: taken while it is on the road or at the stand, free again when it is parked.
  function awayOf(s, i, visible) {
    const d = s.tripDepot[i];
    if (!d) return;
    const slot = s.tripSlot[i];
    if (visible && slot < 0) {
      for (let k = 0; k < d.weight; k++) if (!((d.away >> k) & 1)) { d.away |= 1 << k; s.tripSlot[i] = k; break; }
    } else if (!visible && slot >= 0) { d.away &= ~(1 << slot); s.tripSlot[i] = -1; }
  }
  // A stand that stops working (or leaves the range) gives its depot places back.
  function clearTrips(s) {
    if (s.tripSlot) for (let i = 0; i < s.tripSlot.length; i++) if (s.tripSlot[i] >= 0) { s.tripDepot[i].away &= ~(1 << s.tripSlot[i]); s.tripSlot[i] = -1; }
    freeTrips(s);
  }
  // The vehicles shown parked at a depot follow its `away` mask.
  function syncDepot(d) {
    if (d.away === d.shownAway) return;
    for (let k = 0; k < d.weight; k++) {
      const was = (d.shownAway >> k) & 1, now = (d.away >> k) & 1;
      if (was === now) continue;
      const key = `${d.depotKind}#${k}`;
      if (now) freeSlot(d, key);
      else { allocSlot(d, key, d.level); writeVehicle(d, key, d.homePose[key], null); }
    }
    d.shownAway = d.away;
  }

  // ---------------------------------------------------------------------------------------------- dynamic instances
  const beaconCap = () => pools.beacon.capacity, markerCap = () => pools.marker.capacity;
  const BEACON_OF = {stairs: 'stairs', beltloader: 'beltloader', gpu: 'gpu', baggage: 'baggage', tug: 'tug'};
  function pushBeacon(s, kind, o, slot) {
    const p = pools.beacon;
    if (p.count >= p.capacity) return false;
    const at = BEACON_AT[BEACON_OF[kind] ?? kind], i = p.count++;
    const sn = Math.sin(o.heading), cs = Math.cos(o.heading);
    composeMatrix(p.matrix, i * 16, o.x + at[0] * cs - at[2] * sn, s.ground + at[1], o.z + at[0] * sn + at[2] * cs, o.heading, 0, 1, 1, 1);
    p.attr.aPhase.array[i] = ((s.index * 0.37 + slot * 0.21) % 1 + 1) % 1;
    return true;
  }
  function pushMarker(s, prop) {
    const p = pools.marker;
    if (p.count >= p.capacity) return false;
    const i = p.count++;
    composeMatrix(p.matrix, i * 16, prop.x, s.ground, prop.z, prop.heading, 0, 1, 1, 1);
    p.attr.aKind.array[i] = prop.kind === 'cone' ? 1 : 0;
    return true;
  }
  function emitBeacons(s) {
    let slot = 0;
    for (let i = 0; i < s.out.length; i++) {
      const o = s.out[i];
      if ((o.beacon || (o.flash && o.visible)) && !pushBeacon(s, o.kind, o, slot++)) break;
    }
  }
  function emitMarkers(s, t) {
    if (!s.plan.props) return true;
    let n = 0;
    for (const prop of s.plan.props) {
      if (!(t >= prop.from && t < prop.to)) continue;
      if (n++ >= MARKERS_PER_STAND) break;
      if (!pushMarker(s, prop)) return false;
    }
    return true;
  }
  // The stand wash of an occupied stand at night: a quad as long as the aircraft and its service area, as wide as its wings' reach.
  function emitWash(s, t) {
    const p = pools.wash, o = s.active, st = s.plan?.st;
    if (!p || p.count >= p.capacity || !o || !st || !(t >= o.start) || !(t < o.end + o.pushSeconds + WASH_FADE_OUT_S)) return;
    const fade = ease((t - o.start) / WASH_FADE_IN_S) * (1 - ease((t - (o.end + 0.4 * o.pushSeconds)) / WASH_FADE_OUT_S));
    if (!(fade > 0.01)) return;
    const front = st.nose + WASH_AHEAD_M, back = st.tail - WASH_BEHIND_M, centre = (front + back) / 2;
    const h = s.headingDeg * radians, across = st.span / 2 * WASH_ACROSS_FACTOR + WASH_ACROSS_PAD_M, i = p.count++;
    composeMatrix(p.matrix, i * 16, s.x + Math.sin(h) * centre, s.ground + 0.07, s.z - Math.cos(h) * centre, h, 0, across, 1, (front - back) / 2);
    p.attr.aFade.array[i] = fade;
  }
  // The people of a working stand: the figures its plan puts out at `t`, one instance each (rebuilt every frame, nothing allocated: the buffer
  // and the pool's arrays are reused). Returns false when the pool is full.
  const peopleBuf = peopleBuffer(64);
  const sampleFigures = plannerModule.samplePeople ?? samplePeople;
  const peoplePending = plannerModule.peoplePending ?? planner.peoplePending, ensurePeople = plannerModule.ensurePeople ?? planner.ensurePeople;
  function emitPeople(s, t) {
    const p = pools.people;
    sampleFigures(s.plan, t, peopleBuf, s.aircraft);
    const fig = p.attr.aFig.array, vest = p.attr.aVest.array;
    for (let k = 0; k < peopleBuf.count; k++) {
      if (p.count >= p.capacity) return false;
      const f = peopleBuf.items[k], i = p.count++, tone = TONE_COLOURS[f.tone] ?? TONE_COLOURS[TONE.PASSENGER];
      composeMatrix(p.matrix, i * 16, f.x, s.ground + f.y, f.z, f.heading, 0, f.scale, f.scale, f.scale);
      fig[4 * i] = f.phase; fig[4 * i + 1] = f.pose; fig[4 * i + 2] = f.move; fig[4 * i + 3] = f.kind === KIND.MARSHAL ? 1 : 0;
      vest[4 * i] = tone[0]; vest[4 * i + 1] = tone[1]; vest[4 * i + 2] = tone[2]; vest[4 * i + 3] = tone[3];
    }
    return true;
  }
  // The follow-me car of an arrival (flight-followme.js): for the occupancy whose taxi is on, when the airfield asks for one.
  function followFor(s, t) {
    if (!followMe || !s.occupancies) return null;
    for (let i = s.occupancies.length - 1; i >= 0; i--) {
      const o = s.occupancies[i];
      if (!o.arrives) continue;
      if (t < o.taxiStart - 60 - FOLLOW_LEAD_BEFORE_S) continue;
      if (t > o.start + 60) return null;
      if (o.wanted === undefined) o.wanted = followMe.followMeWanted(setting, [compiled?.plan?.date ?? '', s.id, o.arrival.sourceIndex ?? '']);
      return o.wanted ? o : null;
    }
    return null;
  }
  function followPlan(s, o) {
    const key = `f|${planKey(s, o, true)}`;
    const target = o.target, m = o.arrival;
    const ground = {start: o.taxiStart, end: o.start, sample: (t, out) => { target.trip.sample(t - target.offset, out); }};
    // Where the car carries on: from the network's taxi edges (or the supplied function), never by driving beside the aircraft.
    const ctx = {headingAt: point => arrivalHeadingAt(ground, point, o.taxiStart, o.start)};
    let carry = null;
    if (typeof carryOn === 'function') carry = carryOn(s, m, o, ctx);
    else if (network?.edges) {
      const junction = junctionOf(network, s.id);
      if (junction) carry = carryOnFromNetwork(network, s.id, ctx.headingAt(junction));
    }
    if (carry) carry = anchorCarry(ground, carry, o.taxiStart, o.start);
    const plan = followMe.planFollowMe({ground, taxiStart: o.taxiStart, parkedAt: o.start, lead: FOLLOW_LEAD_M, seed: seedOf(s, o),
      carryOn: carry, sideStep: false, halfSpan: (m.aircraftDescriptor?.airframe?.span ?? 36) / 2});
    plans.set(key, plan);
    counters.followPlans++;
    return plan;
  }
  // The car is one instance of the `followme` part while it shows (visible), freed otherwise; at most `budget.dynamic` of them.
  function emitFollow(s, t) {
    const o = followFor(s, t);
    let plan = null;
    if (o) {
      plan = plans.get(`f|${planKey(s, o, true)}`);
      if (plan === undefined) {
        if (!takePlan()) return;
        plan = followPlan(s, o);
      }
    }
    let visibleNow = false;
    if (plan?.active) {
      followMe.sampleFollowMe(plan, t, followScratch);
      visibleNow = followScratch.visible;
    }
    let h = s.followHandle;
    if (!visibleNow) { if (h.pool) { h.pool.free(h); followCount--; } return; }
    if (!h.pool) {
      if (followCount >= budget.dynamic || !views.followme.alloc(h)) return;
      followCount++;
    }
    putMatrix(h, followScratch.x, s.ground, followScratch.z, followScratch.heading, null);
    h.pool.attr.aLit.array[h.index] = followScratch.beacon ? 1 : 0;
    if (followScratch.beacon) pushBeacon(s, 'followme', followScratch, 7);
  }

  // ------------------------------------------------------------------------------------------------------------- frame
  let lastClock = 0;
  function frame(camera, seconds, nightNow) {
    if (disposed) return false;
    frameNo++;
    lastClock = seconds;
    const nextCompiled = flights?.() ?? null;
    if (nextCompiled !== compiled) rebind(nextCompiled);
    nightValue = standardNight(nightNow);
    uniforms.night.value = nightValue;
    wall = now();
    planAllowed = wall - lastPlanAt >= PLAN_INTERVAL_S;
    uniforms.blink.value = wall;
    camera.updateMatrixWorld?.();
    const e = camera.matrixWorld.elements;
    cam.set(e[12], e[13], e[14]);
    // The stands near the camera, nearest first, at most budget.stands of them (their ground must be known).
    const cx = Math.floor(cam.x / RANGE_M), cz = Math.floor(cam.z / RANGE_M), max = budget.stands;
    let n = 0;
    if (bound.stands.length) {
      for (let dx = -1; dx <= 1; dx++) {
        for (let dz = -1; dz <= 1; dz++) {
          const list = grid.get(cellKey(cx + dx, cz + dz));
          if (!list) continue;
          for (let i = 0; i < list.length; i++) {
            const s = list[i], ddx = s.x - cam.x, ddz = s.z - cam.z;
            if (ddx * ddx + ddz * ddz > RANGE_M * RANGE_M) continue;
            if (!Number.isFinite(s.ground)) {
              if (frameNo < s.groundTry) continue;
              s.groundTry = frameNo + standGroundRefresh / 2;
              s.ground = groundAt(s.x, s.z);
              if (!Number.isFinite(s.ground)) continue;
            }
            const dy = s.ground - cam.y, d2 = ddx * ddx + ddz * ddz + dy * dy;
            if (d2 > RANGE_M * RANGE_M) continue;
            let j;
            if (n < max) j = n++;
            else if (d2 >= candidateD2[max - 1]) continue;
            else j = max - 1;
            while (j > 0 && candidateD2[j - 1] > d2) { candidates[j] = candidates[j - 1]; candidateD2[j] = candidateD2[j - 1]; j--; }
            candidates[j] = s; candidateD2[j] = d2;
          }
        }
      }
    }
    last.inRange = n;
    if (n === 0 && !selected.length) {
      if (pools) for (const p of Object.values(pools)) { if (p.count || p.mesh.visible) { p.count = 0; p.flush(); } }
      group.visible = false;
      return resolveBridges();                                          // the jet bridges stay, as mapped
    }
    ensurePools();
    group.visible = visible;
    // The part of them that fits, nearest first: a stand inside NEAR_M takes its vehicles' weight from the detailed cap, or, when that
    // is spent, is shown as far boxes; every other stand takes it from the far-box cap; the first that fits neither (and so all
    // the farther ones) is dropped, whole.
    frameMark++;
    let nearLeft = budget.fixed, farLeft = budget.far, kept = 0;
    for (let i = 0; i < n; i++) {
      const s = candidates[i], d2 = candidateD2[i];
      let level = s.level === -1 ? (d2 < NEAR_M * NEAR_M ? LEVEL_NEAR : LEVEL_FAR)
        : s.level === LEVEL_NEAR ? (d2 > (NEAR_M + HYSTERESIS_M) ** 2 ? LEVEL_FAR : LEVEL_NEAR)
          : (d2 < (NEAR_M - HYSTERESIS_M) ** 2 ? LEVEL_NEAR : LEVEL_FAR);
      if (level === LEVEL_NEAR && s.weight > nearLeft) level = LEVEL_FAR;
      if (level === LEVEL_NEAR) nearLeft -= s.weight;
      else if (s.weight > farLeft) break;
      else farLeft -= s.weight;
      s.mark = frameMark; s.want = level; s.d2 = d2; kept++;
    }
    last.dropped = n - kept;
    last.nearInstances = budget.fixed - nearLeft; last.farInstances = budget.far - farLeft;
    for (let i = selected.length - 1; i >= 0; i--) if (selected[i].mark !== frameMark) release(selected[i]);
    selected.length = 0;
    let changed = false;
    for (let i = 0; i < kept; i++) {                                    // free before allocating: a pool never holds both levels' vehicles
      const s = candidates[i];
      selected[i] = s;
      if (s.slotted && s.level !== s.want) { freeLevel(s); s.levelFreed = true; }
    }
    for (let i = 0; i < kept; i++) {
      const s = candidates[i];
      if (!s.slotted) { admit(s, s.want); changed = true; }
      else if (s.levelFreed) { s.levelFreed = false; relevel(s, s.want, seconds); changed = true; }
    }
    // The ground under the stands may become known or change as terrain loads.
    if (frameNo % standGroundRefresh === 0 && elevation) {
      for (const s of selected) {
        const y = groundAt(s.x, s.z);
        if (Number.isFinite(y) && Math.abs(y - s.ground) > 0.02) { s.ground = y; s.forceSample = true; if (!s.active) writeIdle(s); changed = true; }
      }
    }
    // The state of each: idle at home, or planned for the current occupancy.
    deriveThisFrame = 0;
    let actives = 0;
    stale.length = 0;
    for (let i = 0; i < selected.length; i++) {
      const s = selected[i];
      if (s.isDepot) continue;
      if (!s.occupancies) { if (deriveThisFrame >= DERIVE_PER_FRAME) continue; deriveThisFrame++; }
      updateState(s, seconds);
      if (s.active && s.plan) actives++;
    }
    // Sampling: the nearest stands in the view, then a few of the others round-robin.
    vp.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    frustum.setFromProjectionMatrix(vp);
    let sampled = 0;
    for (let i = 0; i < selected.length; i++) {
      const s = selected[i];
      if (!s.active || !s.plan) continue;
      const inView = frustum.intersectsSphere(s.sphere) || tripInView(s);
      if (inView && sampled < budget.active) {
        if (s.forceSample || s.sampledAt !== seconds) { sampleStand(s, seconds); sampled++; }
      } else if (s.forceSample || s.sampledAt !== seconds) stale.push(s);
    }
    for (let k = 0; k < budget.robin && stale.length; k++) {
      const s = stale[(rr++) % stale.length];
      sampleStand(s, seconds);
      sampled++;
    }
    last.sampled = sampled; last.active = actives;
    for (let i = 0; i < selected.length; i++) if (selected[i].isDepot) syncDepot(selected[i]);
    resolveBridges();
    // Beacons, chocks and cones and the follow-me car are rebuilt every frame from the stands that are working.
    const washPool = pools.wash ?? null, hadWash = washPool ? washPool.count : 0;
    const had = pools.beacon.count + pools.marker.count;
    pools.beacon.count = 0; pools.marker.count = 0;
    if (washPool) washPool.count = 0;
    // Beacons and the follow-me car first, so that chocks and cones never crowd them out of the budget.
    for (let i = 0; i < selected.length; i++) {
      const s = selected[i];
      if (s.active && s.plan) emitBeacons(s);
      if (followMe && !s.isDepot) emitFollow(s, seconds);
    }
    for (let i = 0; i < selected.length; i++) {
      const s = selected[i];
      if (s.active && s.plan && s.level === LEVEL_NEAR && !emitMarkers(s, seconds)) break;
    }
    // The stand wash, nearest stands first, only while it is night enough to show (no instance, no draw call by day).
    if (washPool && nightValue > NIGHT_ON[0]) for (let i = 0; i < selected.length && washPool.count < washPool.capacity; i++) emitWash(selected[i], seconds);
    if (washPool && (hadWash > 0 || washPool.count > 0)) washPool.dirty = true;
    last.washes = washPool ? washPool.count : 0;
    // The people of the working stands near the camera, nearest first, within their own cap; none beyond PEOPLE_RANGE_M.
    const peoplePool = pools.people ?? null, hadPeople = peoplePool ? peoplePool.count : 0, reach2 = budget.peopleRange * budget.peopleRange;
    if (peoplePool) {
      peoplePool.count = 0;
      for (let i = 0; i < selected.length; i++) {
        const s = selected[i];
        if (s.isDepot || !s.active || !s.plan || s.d2 > reach2 || !frustum.intersectsSphere(s.peopleSphere)) continue;
        if (peoplePending(s.plan)) {                                              // planned on first sight, from the same budget as the plans (one per PLAN_INTERVAL_S)
          if (!takePlan()) continue;
          ensurePeople(s.plan);
        }
        if (!emitPeople(s, seconds)) break;
      }
      if (hadPeople > 0 || peoplePool.count > 0) peoplePool.dirty = true;
    }
    last.people = peoplePool ? peoplePool.count : 0;
    last.marshals = 0;
    for (let i = 0; i < last.people; i++) if (peoplePool.attr.aFig.array[4 * i + 3] > 0.5) last.marshals++;
    last.beacons = pools.beacon.count; last.markers = pools.marker.count;
    const dynamicNow = pools.beacon.count + pools.marker.count;
    if (had > 0 || dynamicNow > 0) pools.beacon.dirty = pools.marker.dirty = true;
    last.staticInstances = pools.lift.count + pools.plain.count + pools.rare.count;
    last.dynamicInstances = dynamicNow;
    last.selected = selected.length;
    last.planned = counters.planBuilds;
    last.derived = counters.derived;
    let drew = false;
    for (const p of Object.values(pools)) { if (p.dirty) drew = true; p.flush(); }
    return resolveBridges() || drew || changed || pools.beacon.count > 0 || last.people > 0;
  }
  function relevel(s, level, t) {                                       // its handles were freed by the frame loop
    allocLevel(s, level);
    writeIdle(s);
    s.forceSample = true;
    if (s.entry) refreshBridge(s.entry, t);
    if (s.active && s.plan) sampleStand(s, t);
  }

  // The flight card line of a movement on its stand: the plan of its occupancy at `t`, or null.
  function status(m, t) {
    const statusOf = plannerModule.turnaroundStatus;
    if (typeof statusOf !== 'function' || !m?.stand || !compiled) return null;
    const s = bound.byId.get(String(m.stand.id));
    if (!s) return null;
    ensureOccupancies(s);
    const o = s.occupancies.find(x => (x.arrival === m || x.departure === m) && t >= x.start && t < x.end);
    if (!o) return null;
    const plan = o === s.active ? s.plan : planFor(s, o);
    return plan?.active ? statusOf(plan, t) ?? null : null;
  }

  rebind(flights?.() ?? null);
  return {
    enabled: true,
    frame, status,
    setVisible(value) { visible = value; group.visible = value && !!pools && selected.length > 0; bridgeGroup.visible = value; },
    hide: id => bound.hidden(id),
    // For tests and the debug overlay: the stands drawn now, nearest first, and one stand's state.
    selectedIds: () => selected.filter(s => !s.isDepot).map(s => s.id),
    selectedDepots: () => selected.filter(s => s.isDepot).map(s => ({id: s.id, kind: s.depotKind, level: s.level, away: s.away, handles: Object.keys(s.handles)})),
    inspect(id) {
      const s = bound.byId.get(String(id));
      if (!s) return null;
      return {id: s.id, slotted: s.slotted, level: s.level, ground: s.ground, active: s.active, plan: s.plan, out: s.out, occupancies: s.occupancies,
        handles: s.handles, trip: s.trip, sampledAt: s.sampledAt, bridgeController: s.entry?.controller?.id ?? null, bridgeHandle: s.entry?.handle ?? null, weight: s.weight};
    },
    pools: () => pools,
    bridgePool: () => bridgePool,
    stats() {
      const p = pools ?? {};
      const meshes = Object.values(p);
      const bridges = bridgePool?.count ?? 0;
      const drawCalls = (group.visible ? meshes.filter(x => x.mesh.visible && x.count > 0).length : 0) + (bridgeGroup.visible && bridges > 0 ? 1 : 0);
      const parts = Object.values(views ?? {}), shared = ['lift', 'plain', 'rare'].map(key => p[key]).filter(Boolean);
      const people = p.people?.count ?? 0, peopleDrawn = people * (PERSON.tris - PERSON.wandTris) + last.marshals * PERSON.wandTris;   // wands only for a marshal
      const own = meshes.filter(x => !shared.includes(x) && x !== p.people).reduce((sum, x) => sum + x.count * x.triangles, 0) + bridges * (bridgePool?.triangles ?? 0);
      const triangles = parts.reduce((sum, x) => sum + x.count * x.triangles, 0) + own + peopleDrawn;          // what is drawn
      const processed = shared.reduce((sum, x) => sum + x.count * x.triangles, 0) + own + people * PERSON.tris;   // what the vertex shader runs over
      return {
        enabled: true, stands: bound.stands.length, ...last, peopleCap: budget.people, peopleRange: budget.peopleRange, plans: plans.size, planBuilds: counters.planBuilds, followPlans: counters.followPlans,
        sampledTotal: counters.sampled, instances: last.staticInstances + last.dynamicInstances, cap: budget.instances, fixedCap: budget.fixed, dynamicCap: budget.dynamic,
        bridges, farCap: budget.far, sampleLimit: budget.active, drawCalls, maxDrawCalls: MAX_DRAW_CALLS, triangles, processedTriangles: processed,
        hiddenRows: bound.hide.size, night: nightValue, depots: bound.depots.length, roads: !!decoded.roads,
        meshes: Object.fromEntries(Object.entries(p).map(([key, x]) => [key, x.count])),
        pools: {...Object.fromEntries(parts.map((x, i) => [Object.keys(views)[i], x.count])), ...Object.fromEntries(Object.entries(p).filter(([key]) => !['lift', 'plain', 'rare'].includes(key)).map(([key, x]) => [key, x.count])), follow: followCount, bridge: bridges},
      };
    },
    dispose() {
      disposed = true;
      objects?.setHide?.(null);
      releaseAll();
      scene.remove(group);
      scene.remove(bridgeGroup);
      if (bridgePool) { bridgePool.geometry.dispose(); bridgePool.mesh.material.dispose(); bridgePool.mesh.customDepthMaterial?.dispose?.(); bridgePool.mesh.dispose?.(); bridgePool = null; }
      if (pools) {
        for (const p of Object.values(pools)) { p.geometry.dispose(); p.mesh.material.dispose(); p.mesh.customDepthMaterial?.dispose?.(); p.mesh.dispose?.(); }
        pools = null;
      }
      plans.clear();
    },
    object: group,
    bridgeObject: bridgeGroup,
  };
}
