// The transitFollow vehicle as the bubble's transit (carBubble + transitFollow, traffic/knot-corrections): a
// kinematic stand-in for createTransitMotion. The timetable vehicle can wait for a car on its planned path
// within a bounded delay. The bubble's cars read it through the interface the lane simulation's transit gives them:
// - rows: where a vehicle occupies a network lane it is a leader on that lane;
// - intent: the next `aheadSeconds` (8 s) of each moving vehicle's path, sampled every 4 m along its shape, is a
//   claimed path, closed to junction admission and to seeding (approachConflict reads it as a bus intent);
// - bodies and forecast: footprints now and at a later time, for the hard motion gate and the removal check.
import {terminalWindows} from './traffic-stands.js';
import {pointAlong} from './transit-service.js';
import {privateBody,collisionIndex,bodyOverlap} from './traffic-collisions.js';
import {laneSequenceState} from './transit-lane-path-v2.js';
import {transitFootprints,transitStaticFootprints} from './transit-footprints.js';
import {sampleLane} from './traffic-network.js';
import {laneOccupancy} from './traffic-transit-occupancy.js';
import {busCrossings,busOffTracks,busTrackHold,tracksTaken} from './traffic-tracks.js';

// The follow index is made here when `follow` (options for createTransitFollow) is given, so that inside the bubble a
// car stopped ahead on the vehicle's lane is its leader too, under a separate queue budget (buses do not sail through
// queues at red signals; their lateness stays bounded).
const LANDING_S = 10;
const SIDE_M = .45;  // the room a bus or tram keeps to a car
const RAIL_STEP_M = 4, SWING_M = .3;  // a tram looks along its rails; its straight body may touch a car by this much on a bend
const NEAR_M = 200;  // a tram further from a bus than this does not reach the tracks before it in time to matter

export function createFollowTransit(index, net, {aheadSeconds = 8, sampleMetres = 4, carsLead = true, carBudget = 480, laneSequences = null} = {}) {
  let states = new Map(), sampleTime = null, carsOf = () => [], field, fieldTime;
  const stands = laneSequences && index.follow
    ? terminalWindows(index.data, index.follow.layovers, laneSequences) : null;
  if(index.follow)index.follow.options.laneSequences=laneSequences;
  function readCars(t){
    if (fieldTime === t) return;
    field = collisionIndex();
    for (const c of carsOf()) {
      const pose = privateBody(c, c.m, t);
      pose.car = c; pose.speed = c.speed;
      field.add(pose);
    }
    fieldTime = t;
  }
  // Tram tracks before a bus (traffic-tracks.js). Near the camera the other transit is where it was drawn last. During a
  // seek and away from the camera nothing is drawn, and it is where the follower has it: `ticked` (transit-follow.js).
  const crossings = new Map();
  let around = null;
  // The way of a bus over its route and the tracks across it, null for a tram.
  function roadOf(trip) {
    const tracks = net.tracks;
    if (!tracks || tracks.trams.has(trip[0])) return null;
    const shape = String(index.data.patterns[trip[4]].shape), line = index.data.shapes[shape];
    if (crossings.tracks !== tracks) { crossings.clear(); crossings.tracks = tracks; }
    if (!crossings.has(shape)) {
      const path = laneSequences?.pathFor(shape, line), at = path?.xyAt ?? (m => pointAlong(line, m, index.follow.options.side));
      crossings.set(shape, {at, across: busCrossings(tracks, net.project, {at, length: line.at(-1)[2], level: m => {
        const lane = path?.pathAt(m).lane;
        return !lane || !(lane.bridge || lane.tunnel || lane.layer);
      }})});
    }
    return crossings.get(shape);
  }
  function drawn() {
    if (around?.states !== states) {
      around = {states, bodies: collisionIndex(), trams: []};
      for (const s of states.values()) {
        for (const body of s.footprints) around.bodies.add(body);
        if (s.footprints.length && net.tracks.trams.has(s.trip[0])) around.trams.push({shape: String(index.data.patterns[s.trip[4]].shape),
          metre: s.st.meter, length: s.spec.length ?? 30, speed: s.st.speed ?? 0, held: (s.st.lagMetres ?? 0) > 1});
      }
    }
    return around;
  }
  // The other transit near this vehicle at the last tick of the follower.
  function followed(ticked, own) {
    if (around?.ticked !== ticked) around = {ticked, bodies: new Map()};
    const {bodies} = around, near = ticked.entries.filter(e => e !== own && Math.hypot(e.pos.x - own.pos.x, e.pos.z - own.pos.z) < NEAR_M);
    return {
      trams: near.filter(e => e.kind === 'move' && net.tracks.trams.has(e.trip[0])).map(e => ({
        shape: String(index.data.patterns[e.trip[4]].shape), metre: e.metre, length: e.length, speed: ticked.speed(e), held: e.target - e.metre > 1})),
      bodies: {nearby: () => near.flatMap(e => {
        if (!bodies.has(e)) bodies.set(e, transitStaticFootprints(ticked.pose(e), index.body(e.trip) ?? {length: e.length}, net.project)
          .map(b => ({...b, speed: ticked.speed(e)})));
        return bodies.get(e);
      })},
    };
  }
  if (index.follow) index.follow.options.trackStart = e => {
    const road = roadOf(e.trip);
    return road ? busOffTracks(e.metre, e.length, road.across) : e.metre;
  };
  if (index.follow) index.follow.options.trackHold = (e, metre, t, ticked) => {
    const road = roadOf(e.trip);
    if (!road || !road.across(metre - 2 * e.length, e.metre + 4 * e.length + 12).length) return null;
    const own = states.get(e.trip[0]), seen = own?.footprints.length && Math.abs(t - sampleTime) <= 2;
    const other = seen ? drawn() : followed(ticked, ticked.was(e.trip));
    if (seen) readCars(t);
    return busTrackHold({metre, length: e.length, speed: seen ? own.st.speed ?? 0 : ticked.speed(ticked.was(e.trip)), goal: e.metre}, {
      crossings: road.across, trams: other.trams, gap: index.follow.options.gap,
      // A seek knows no cars. A bus that went onto the tracks in its last seconds could find them right in front of it.
      closed: !seen && ticked.landsIn < LANDING_S,
      poseAt(m, length) {
        const xy = road.at(Math.min(m, e.shape.at(-1)[2])), [x, z] = net.project(xy);
        return {x, z, dx: Math.cos(xy[2]), dz: -Math.sin(xy[2]), length, width: 2.2};
      },
      obstacles: box => [...(seen ? field.nearby(box) : []), ...[...other.bodies.nearby(box)].filter(b => b.id !== e.trip[0])],
    });
  };
  // [tram shape, metre of the crossing on it, metres to each side] of the tracks that a bus takes in this step.
  if (index.follow) index.follow.options.tracksTaken = (e, from) => {
    const road = roadOf(e.trip);
    return road ? tracksTaken(from, e.metre, e.length, road.across).flatMap(span =>
      [...span.trams].flatMap(([shape, metres]) => metres.map(at => [shape, at, span.half]))) : [];
  };
  if (carsLead && index.follow) index.follow.options.carBudget = carBudget;
  if (carsLead && index.follow) index.follow.options.startBlocked = (e, t, others) => {
    const {side} = index.follow.options, pathOf = v => laneSequences?.pathFor(String(index.data.patterns[v.trip[4]].shape), v.shape);
    const poseOf = (v, path = pathOf(v)) => ({trip: v.trip, shape: v.shape, meter: v.metre, offset: side, xyAt: path?.xyAt,
      xy: path?.xyAt(v.metre) ?? pointAlong(v.shape, v.metre, side)});
    const {xy} = poseOf(e), [x, z] = net.project(xy);
    const body = {x, z, dx: Math.cos(xy[2]), dz: -Math.sin(xy[2]), length: e.length + 1, width: index.body(e.trip)?.width ?? 2.55};
    const hits = other => bodyOverlap(body, other, 0) > 0;
    for (const other of others) {
      if (other.kind !== 'move') continue;
      // It is drawn a little behind its place (transit-follow.js), so where it was in the last seconds must be free too.
      for (const metre of new Set([other.metre, ...other.trail ?? []])) {
        const pose = poseOf({...other, metre}), [u, v] = net.project(pose.xy), apart = Math.hypot(u - x, v - z);
        const reach = (e.length + other.length) / 2 + 2;
        // Too far away now to have been here in these seconds.
        if (metre === other.metre && apart > reach + metre - (other.trail?.[0] ?? metre)) break;
        if (apart < reach && transitStaticFootprints(pose, index.body(other.trip) ?? {length: other.length}, net.project).some(hits)) return true;
      }
    }
    if (Math.abs(t - sampleTime) > 2) return false;
    readCars(t);
    return field.nearby(body).some(hits);
  };
  // The track under the front half of a tram in short pieces, or null for a bus and on a terminal drive.
  function railsAhead(e, at, metre, approach) {
    if (approach || e.trip[2] !== 'tram' || !(e.length > 2 * RAIL_STEP_M)) return null;
    const end = Math.min(metre + e.length / 2 + 1, e.shape.at(-1)[2]), boxes = [];
    for (let m = metre; m < end; m += RAIL_STEP_M) {
      const length = Math.min(RAIL_STEP_M, end - m), xy = at(m + length / 2), [x, z] = net.project(xy);
      boxes.push({x, z, dx: Math.cos(xy[2]), dz: -Math.sin(xy[2]), length, width: index.body(e.trip)?.width ?? 2.4});
    }
    return boxes;
  }
  if (carsLead && index.follow) index.follow.options.externalAhead = (e, t, from = e.metre, approach) => {
    readCars(t);
    const path = laneSequences?.pathFor(String(index.data.patterns[e.trip[4]].shape),e.shape);
    const at = approach ?? path?.xyAt ?? (m => pointAlong(e.shape,m,index.follow.options.side));
    const [x,z] = net.project(at(from));
    const radius = e.metre-from+e.length*.5+4;
    const search = {x,z,length:2*radius,width:2*radius};
    const near = field.nearby(search);
    if (!near.length) return null;
    // Test the front of the vehicle through its planned turn. A car on
    // another outgoing branch must not immobilise the approach.
    const spec=index.body(e.trip);
    for(let m=from;m<=e.metre+1.5;m+=1.5){
      const xy=at(Math.min(e.metre,m)), [u,v]=net.project(xy);
      const dx=Math.cos(xy[2]), dz=-Math.sin(xy[2]);
      const lane=path?.pathAt(Math.min(e.metre,m)).lane;
      // Use the rendered front section, including the powered axle's
      // heading on a bend. Keep the existing estimate on terminal drives.
      const nose=path && !approach && spec
        ? transitFootprints({trip:e.trip,xy,xyAt:at,meter:Math.min(e.metre,m)},spec,net.project)[0]
        : {x:u+dx*e.length*.25,z:v+dz*e.length*.25,dx,dz,length:e.length*.5+1,width:spec?.width??2.55};
      if(lane){
        nose.layer=lane.layer ?? (lane.bridge?1:lane.tunnel?-1:0);
        nose.deck=lane.deck;
      }
      // The middle of a tram is on its track and its front half goes where the rails go, not straight on: at a bend
      // that line leads into the queue in the next lane.
      const rails=railsAhead(e,at,Math.min(e.metre,m),approach);
      const touches=p=>rails ? rails.some(box=>bodyOverlap(box,p,SIDE_M)>0) || bodyOverlap(nose,p,0)>SWING_M : bodyOverlap(nose,p,SIDE_M)>0;
      for(const p of near){
        if(!touches(p) || (p.x-u)*dx+(p.z-v)*dz<e.length*.12 || dx*p.dx+dz*p.dz<.75 && p.car.wait>=20)continue;
        p.car.holdsBus=t;
        return {ahead:Math.max(from,Math.min(m-1.5,e.metre))-e.metre+(e.length+p.length)/2+index.follow.options.gap,length:p.length,car:p.car};
      }
    }
    return null;
  };
  const project = net.project;
  // Off-camera services keep their clock, trip IDs and positions. Only
  // nearby cars need swept bodies, lane occupancy and forecasts.
  let area=null;
  // Where a vehicle is on a network lane it is drawn on that lane's centre, so buses and cars share the lanes.
  function stateFor(trip, time) {
    let st = index.state(trip, time); const spec = index.body(trip);
    if (!st?.xy || !spec) return null;
    if(area){
      const [x,z]=project(st.xy);
      if((x-area.x)**2+(z-area.z)**2>area.reach2){
        const override={xy:st.xy,speed:st.speed??0,elapsedDelay:0,holding:false,meter:st.meter};
        return {trip,st,spec,footprints:[],rows:[],progress:time,override};
      }
    }
    if (laneSequences) st = laneSequenceState(laneSequences,index.data,trip,st);
    const hit = laneSequences ? null : net.snap(st.xy, st.xy[2], 4);
    // The whole body moves with it: the lane centre's signed offset from the shape becomes the vehicle's offset, so
    // the rear and the articulation follow the lane too.
    if (hit) { const p = sampleLane(hit.lane, Math.max(0, Math.min(hit.lane.length, hit.m)));
      const c = pointAlong(st.shape, st.meter), [cx, cz] = project(c), dx = Math.cos(c[2]), dz = -Math.sin(c[2]);
      const offset = (p.x - cx) * -dz + (p.z - cz) * dx;
      st = {...st, offset, xy: pointAlong(st.shape, st.meter, offset), roadOffset: undefined}; }
    let footprints = transitFootprints(st, spec, project).map((b, part) => ({...b, id: trip[0], part, speed: st.speed ?? 0}));
    const override = {xy: st.xy, speed: st.speed ?? 0, elapsedDelay: 0, holding: false, meter: st.meter};
    if (laneSequences) {
      const occupied = laneOccupancy(net, footprints, {anchor: st.alignedLane, xy: st.xy, braking: st.braking, pose: st});
      footprints = occupied[0]?.footprints ?? footprints;
      return {trip, st, spec, footprints, rows: occupied.filter(row => row.lane), progress: time, override};
    }
    // A row per body part on the lane under that part (centre within 2 m, heading the same way): a stopped bus whose
    // rear still spans a junction mouth is a leader on the approach lane it covers, not only on its own lane.
    const rows = [], seenLanes = new Set();
    for (const part of footprints) {
      const ll = net.unproject(part.x, part.z), on = net.snap(ll, Math.atan2(-part.dz, part.dx), 2.2);
      if (!on || seenLanes.has(on.lane)) continue; seenLanes.add(on.lane);
      rows.push({busId: trip[0], id: trip[0], lane: on.lane, m: on.m, speed: st.speed ?? 0, length: part.length,
        width: part.width ?? 2.55, xy: st.xy, footprints, transit: true, pose: {...st, meter: st.meter}});
    }
    return {trip, st, spec, footprints, rows, progress: time, override};
  }
  function advance(t) {
    sampleTime = t;
    const next = new Map();
    for (const trip of index.active(t)) { const s = stateFor(trip, t); if (s) next.set(trip[0], s); }
    states = next;
  }
  // Bodies along the shape ahead of a moving vehicle, `aheadSeconds` at its present speed (at least 6 m).
  function pathAhead(state, horizonMetres = Infinity) {
    const {st, spec} = state, speed = st.speed ?? 0;
    // The way the vehicle has cleared already is its own, also while it is only just moving off.
    const cleared = st.clearedMetres ?? 0;
    if (speed < .3 && cleared < 1 || st.layover) return [];
    const reach = Math.min(horizonMetres, Math.max(6, speed * aheadSeconds, cleared + 2)), bodies = [];
    const path = laneSequences?.pathFor(String(index.data.patterns[st.trip[4]].shape), st.shape);
    for (let d = sampleMetres; d <= reach + 1e-6; d += sampleMetres) {
      const meter = st.meter + d, xy = st.xyAt?.(meter) ?? pointAlong(st.shape, meter, st.offset ?? 0);
      const [x, z] = project(xy);
      const lane = path?.pathAt(meter).lane;
      bodies.push({x, z, dx: Math.cos(xy[2]), dz: -Math.sin(xy[2]), length: spec.length ?? 12, width: spec.width ?? 2.55,
        ...(lane && {layer: lane.layer ?? (lane.bridge ? 1 : lane.tunnel ? -1 : 0), deck: lane.deck}),
        id: st.trip[0], part: 0, aheadM: d});
    }
    return bodies;
  }
  return {
    stands,
    setArea(x,z,radius,jump){
      // Keep at least a full approach plus the longest vehicle ahead.
      area={x,z,reach2:(radius+220)**2};
      if(jump && sampleTime!=null)advance(sampleTime);
    },
    attachCars(get) { carsOf = get; fieldTime = null; },
    seed(time) { fieldTime = null; advance(time); },
    advance(t) { advance(t); },
    intent(time, horizonMetres) {
      const paths = [], heads = new Map();
      for (const [id, state] of states) {
        const front = state.footprints[0]; if (!front) continue;
        const ahead = pathAhead(state, horizonMetres);
        heads.set(id, {...front, crossingRoom: horizonMetres, maneuverRoom: horizonMetres, moving: state.st.speed ?? 0});
        paths.push(...ahead);
      }
      return {paths, heads};
    },
    rows: () => [...states.values()].flatMap(s => s.rows),
    bodies: () => [...states.values()].flatMap(s => s.footprints),
    forecast(time) {
      const bodies = [];
      for (const state of states.values()) {
        if (!state.footprints.length || state.st.layover || (state.st.speed ?? 0) < .1) continue;
        const dt=time-sampleTime, {st,spec}=state;
        const meter=st.meter+dt*st.speed;
        const xy=st.xyAt?.(meter) ?? pointAlong(st.shape,meter, st.offset??0);
        bodies.push(...transitFootprints({...st,xy,meter},spec,project).map(b=>({...b,id:state.trip[0]})));
      }
      return bodies;
    },
    pathAhead: (id, _progress, metres) => { const s = states.get(id); return s ? pathAhead(s, metres) : []; },
    snapshot: () => states,
    blockingCars: () => new Map(),
    restore(sample, state) { sampleTime = sample; states = state; },
    frame() {
      const poses = new Map();
      for (const [id, s] of states) poses.set(id, {...s.override});
      return {time: sampleTime, poses};
    },
  };
}
