// SPDX-License-Identifier: GPL-3.0-or-later
// The turnaround layer (src/turnaround-layer.js) without WebGL: its pure parts (decoding, occupancies, selection, the plan
// cache, the static-row filter) and the layer driven frame by frame on the fictional practice aerodrome.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import * as THREE from 'three';
import {compileService} from '../src/flight-service.js';
import {createFlightLayer, flightDetails} from '../src/flight-layer.js';
import {createAirfieldObjects, GSE_FAR_M, GSE_NEAR_M} from '../src/airfield-objects.js';
import {TURNAROUND_PARTS, TURNAROUND_FAR, TURNAROUND_GROUPS, buildTurnaroundGroup, TOW_BAR_M, PUSH_TUG_FRONT_Z, CHOCK_SIZE_M, buildTurnaroundPart} from '../src/airfield-object-shapes.js';
import {practiceCarryOn, practiceMastPools, practiceObjects, practiceRouter, practiceService, practiceTaxiGraph, practiceRoads, PRACTICE_MAST_HEIGHT_M} from '../src/flight-apron.js';
import {BEACON_LEAD_S} from '../src/flight-ground.js';
import * as followMe from '../src/flight-followme.js';
import * as planner from '../src/flight-turnaround.js';
import {
  BEACON_GLOW_PX, BEACON_HZ, BEACON_DUTY, BUDGET, CARRY_MAX_M, DEPOT_PARKED, ROAD_RESERVE, clearanceOf, decodeRoads, CARRY_MIN_M, anchorCarry, MAX_DRAW_CALLS, PLAN_INTERVAL_S, RANGE_M, arrivalHeadingAt, bindStands, bridgeLoses, budgetFor, carryOnFromNetwork, createPlanCache,
  createTurnaroundLayer, decodeService, deriveOccupancy, fitPrefix, junctionOf, occupanciesOf, occupancyAt, standTargets, trainOffset, vehicleElements,
} from '../src/turnaround-layer.js';

const fixture = name => JSON.parse(readFileSync(new URL('./fixtures/' + name + '.json', import.meta.url)));
const schedule = fixture('flights'), airfields = fixture('flight-network');
const airport = airfields.airfields[0];
const router = practiceRouter(airport);
const compiled = compileService({schedule, options: {runway: '18'}}, airfields, router);
const identity = p => p;
const table = practiceService(airport.stands);
const PHONE = {name: 'low'};

const cameraAt = (x, y, z, look = [x + 50, 0, z]) => {
  const camera = new THREE.PerspectiveCamera(50, 1.6, 0.5, 30000);
  camera.position.set(x, y, z);
  camera.lookAt(...look);
  camera.updateMatrixWorld(true);
  return camera;
};
// A wall clock that advances by more than one plan interval on every frame: one plan a frame, as the pacing allows.
const stepClock = (step = PLAN_INTERVAL_S + 0.01) => { let t = 0; return () => (t += step); };
const layerFor = (options = {}) => createTurnaroundLayer({
  scene: new THREE.Scene(), service: table, flights: () => compiled, network: router, project: identity, setting: 'never', followMe, now: stepClock(), ...options,
});
const standById = id => airport.stands.find(s => s.id === id);

// A busy fictional apron of `count` stands in a line, 12 m apart, each with every kind of equipment, and an empty day.
const emptyDay = stands => ({field: {stands}, plan: {date: '2026-01-01'}, buckets: [], trips: []});
function crowded(count, spacing = 12) {
  const stands = [], rows = [], bridges = [];
  for (let i = 0; i < count; i++) {
    const id = 'X' + String(i).padStart(3, '0'), z = i * spacing;
    stands.push({id, stop: [0, z], heading_deg: 90, size_class: 'C', bridge: i % 2 === 0});
    ['stairs', 'beltloader', 'baggage', 'gpu', 'tug'].forEach((kind, k) => rows.push([id, k, 12 + k * 2, z + 6, 270, kind === 'baggage' ? 3 : null]));
    if (i % 2 === 0) bridges.push([id, 'jetbridge-' + id, 40, z - 20, 8, z - 8]);
  }
  const service = {version: 1, kinds: ['stairs', 'beltloader', 'baggage', 'gpu', 'tug'], columns: ['stand', 'kind', 'lon', 'lat', 'heading', 'carts'], rows,
    bridges: {columns: ['stand', 'object', 'rotundaLon', 'rotundaLat', 'cabLon', 'cabLat'], rows: bridges}};
  return {stands, service};
}

test('the turnaround parts keep their triangle budgets and a draw call each', () => {
  for (const [name, part] of Object.entries(TURNAROUND_PARTS)) {
    const geometry = buildTurnaroundPart(name);
    assert.ok(geometry.userData.triangles > 0 && geometry.userData.triangles <= part.tris, `${name}: ${geometry.userData.triangles} > ${part.tris}`);
    assert.equal(geometry.getAttribute('position').count, 3 * geometry.userData.triangles, name);
    assert.ok(geometry.getAttribute('position').array.every(Number.isFinite), name);
    geometry.dispose();
  }
  assert.ok(TURNAROUND_FAR.pushTug.size.every(n => n > 0));
  // a stand with a full set: stairs, belt loader, gpu, tug, baggage train of 3 carts, pushback tractor, bridge (in the phone budget style)
  const set = ['stairs', 'belt', 'gpu', 'tug', 'cart', 'cart', 'cart', 'pushTug', 'bridge'].reduce((n, name) => n + TURNAROUND_PARTS[name].tris, 0);
  assert.ok(set <= 2200, `a full stand costs ${set} triangles at most`);
});

test('the service table decodes into scene metres by stand, with headings and bridges', () => {
  const project = ([lon, lat]) => [lon * 2, lat * 2];
  const decoded = decodeService(table, project);
  const s5 = decoded.stands.get('S5'), stop = standById('S5').stop;
  assert.deepEqual(Object.keys(s5.home).sort(), ['baggage', 'beltloader', 'gpu', 'stairs', 'tug']);
  assert.ok(Math.abs(s5.home.tug.x - 2 * (stop[0] + 11)) < 1e-9 && Math.abs(s5.home.tug.z - 2 * stop[1]) < 1e-9);
  assert.equal(s5.home.tug.heading, 270);
  assert.ok(s5.home.baggage.carts >= 2);
  assert.equal(s5.bridge.object, 'jetbridge-practice-S5');
  assert.equal(decoded.stands.get('S1').bridge, null);
  assert.deepEqual(decoded.objects.get('jetbridge-practice-S5'), ['S5']);
  assert.equal(decodeService(null, identity), null);
  assert.throws(() => decodeService({columns: ['stand'], rows: [], kinds: []}, identity), /no column/);
});

test('the bound stands are those the network has, light aircraft stands excluded, and name the static rows they replace', () => {
  const decoded = decodeService(table, identity);
  const extra = {id: 'ZZ', stop: [0, 0], heading_deg: 0, size_class: 'C'};
  const light = {...standById('S1'), id: 'S2', size_class: 'A'};
  const bound = bindStands(decoded, [standById('S1'), light, extra]);
  assert.deepEqual(bound.stands.map(s => s.id), ['S1']);                         // S2 is class A here, ZZ has no table rows
  // the practice table has apron roads and S1 has an access node: its static bus and bowser rows give way to the road-driven ones
  assert.deepEqual([...bound.hide].sort(), ['baggage-S1', 'beltloader-S1', 'bowser-S1', 'bus-S1', 'gpu-S1', 'stairs-S1']);
  assert.deepEqual([...bindStands(decodeService({...table, roads: undefined}, identity), [standById('S1')]).hide].sort(), ['baggage-S1', 'beltloader-S1', 'gpu-S1', 'stairs-S1'],
    'without roads the bus and the bowser stay');
  const all = bindStands(decoded, airport.stands);
  assert.equal(all.stands.length, 10);
  assert.ok(all.hidden('jetbridge-practice-S2') && all.hidden('gpu-S10') && all.hidden('stairs-S4') && all.hidden('bus-S4') && all.hidden('bowser-S10'));
  for (const kept of ['deicer-S1', 'firetruck-S1', 'jetbridge-other', 'stairs-S99', 'tug-S1']) assert.equal(all.hidden(kept), false, kept);
  assert.equal(bindStands(null, airport.stands).hide.size, 0);
});

test('the filter hides exactly the replaced rows of the object layer, later, and nothing without a service table', () => {
  const COLUMNS = ['id', 'lon', 'lat', 'kind', 'heading', 'p1', 'p2', 'p3', 'status', 'paramStatus'];
  const KINDS = ['tower', 'windsock', 'jetbridge', 'mast', 'fence', 'stairs', 'baggage', 'beltloader', 'gpu', 'bowser', 'bus', 'followme', 'deicer', 'firetruck'];
  const row = (id, kind, lon, lat, heading = 0) => [id, lon, lat, KINDS.indexOf(kind), heading, null, null, null, 3, 3];
  const rows = [row('stairs-S1', 'stairs', 270, -315, 270), row('gpu-S1', 'gpu', 258, -308, 270), row('bowser-S1', 'bowser', 290, -300, 0),
    row('baggage-S1', 'baggage', 290, -320, 90), row('beltloader-S1', 'beltloader', 267, -307, 270), row('bus-S1', 'bus', 292, -310, 0),
    row('jetbridge-practice-S2', 'jetbridge', 300, -245, 270), row('jetbridge-elsewhere', 'jetbridge', 800, 245, 270), row('stairs-S99', 'stairs', 700, 245, 270)];
  const manifest = {airfield_objects: {columns: COLUMNS, kinds: KINDS}};
  const leaf = {key: '0,0', entry: {}, square: [-1e6, -1e6, 1e6, 1e6], render: {airfield_objects: rows}, result: {elevation: () => 0}};
  const project = ([lon, lat]) => [lon, -lat];
  const plain = createAirfieldObjects({scene: new THREE.Scene(), manifest, project, search: ''});
  plain.add(leaf);
  assert.equal(plain.stats().hidden, 0);
  assert.equal(plain.stats().rows, rows.length);
  // without a service table the turnaround layer is a stub that does not touch the object layer
  let called = 0;
  const stub = createTurnaroundLayer({scene: new THREE.Scene(), service: null, flights: () => compiled, objects: {setHide() { called++; }}});
  assert.equal(stub.enabled, false);
  assert.equal(called, 0);
  assert.deepEqual(stub.stats().drawCalls, 0);
  const layer = createAirfieldObjects({scene: new THREE.Scene(), manifest, project, search: ''});
  layer.add({...leaf, render: {airfield_objects: rows}});
  const turnaround = createTurnaroundLayer({scene: new THREE.Scene(), service: table, flights: () => compiled, objects: layer, project: identity});
  assert.ok(turnaround.enabled);
  assert.equal(layer.stats().hidden, 7);                                          // stairs, gpu, baggage, beltloader, bus, bowser of S1 (it has roads), the bridge of S2
  assert.equal(layer.stats().rows, rows.length - 7);                              // the other bridge and the other stand stay
  turnaround.dispose();
  assert.equal(layer.stats().hidden, 0);
  assert.equal(layer.stats().rows, rows.length);
  layer.dispose(); plain.dispose();
});

test('occupancies are found in the ground paths: parked from the stop to the pushback, pushback seconds, taxi start', () => {
  const targets = standTargets(compiled);
  assert.equal(targets.size, 9);
  const pose = {};
  let counted = 0;
  for (const stand of airport.stands) {
    const list = occupanciesOf(compiled, stand.id);
    if (stand.id === 'S7') { assert.equal(list.length, 0); continue; }
    assert.equal(list.length, 1, stand.id);
    const o = list[0], {trip, offset} = o.target;
    const at = t => { trip.sample(t - offset, pose); return pose.phase; };
    assert.ok(o.arrives && o.departs);
    assert.equal(at(o.start + 0.5), 'parked');
    assert.notEqual(at(o.start - 0.5), 'parked');
    assert.equal(at(o.end - 0.5), 'parked');
    assert.notEqual(at(o.end + 0.5), 'parked');
    assert.equal(at(o.end + 0.5), 'pushback');
    assert.equal(at(o.end + o.pushSeconds - 0.5), 'pushback');
    assert.notEqual(at(o.end + o.pushSeconds + 0.5), 'pushback');
    assert.ok(o.pushSeconds > 5 && o.pushSeconds < 120, `${stand.id}: pushback ${o.pushSeconds} s`);
    assert.ok(o.taxiStart < o.start && ['taxi', 'hold'].includes(at(o.taxiStart + 0.5)) && !['approach', 'final', 'flare'].includes(at(o.taxiStart + 0.5)));
    // inside the window the flight service reserves for the stand, and well after the touchdown / before the take-off
    const reserved = o.arrival.occupancy;
    assert.ok(o.start >= reserved.start && o.end <= reserved.end, `${stand.id} ${o.start}-${o.end} outside ${reserved.start}-${reserved.end}`);
    assert.ok(o.end - o.start > 600, `${stand.id}: parked ${o.end - o.start} s`);
    assert.ok(o.tailEnd > o.end + o.pushSeconds);
    assert.equal(occupancyAt(list, o.start - 1), null);
    assert.equal(occupancyAt(list, o.start + 1), o);
    assert.equal(occupancyAt(list, o.tailEnd + 1), null);
    counted++;
  }
  assert.equal(counted, 9);
});

test('an arrival with no departure parks until its trip ends, a departure with no arrival from its start', () => {
  const pose = {};
  const arrival = {trip: {start: 100, end: 400, sample: (t, p) => { p.phase = t >= 250 ? 'parked' : t >= 150 ? 'taxi' : 'final'; return arrivalMovement; }}, offset: 0};
  const arrivalMovement = {direction: 'arrival'};
  const a = deriveOccupancy(arrival);
  assert.ok(Math.abs(a.start - 250) < 0.1 && a.end === 400 && a.arrives && !a.departs && a.pushSeconds === 0);
  assert.ok(Math.abs(a.taxiStart - 150) < 0.1);
  const departureMovement = {direction: 'departure'};
  const departure = {trip: {start: 1000, end: 1300, sample: (t, p) => { p.phase = t <= 1100 ? 'parked' : t <= 1130 ? 'pushback' : 'taxi'; return departureMovement; }}, offset: 86400};
  const d = deriveOccupancy(departure);
  assert.equal(d.start, 1000 + 86400);
  assert.ok(Math.abs(d.end - (1100 + 86400)) < 0.1 && Math.abs(d.pushSeconds - 30) < 0.2 && d.departs && !d.arrives);
  assert.equal(deriveOccupancy({trip: {start: 5, end: 5, sample() { return arrivalMovement; }}, offset: 0}), null);
  assert.ok(pose);
});

test('stands are chosen nearest first and the farthest are dropped whole to fit the instance cap', () => {
  assert.equal(fitPrefix([10, 10, 10, 10], 4, 25), 2);
  assert.equal(fitPrefix([10, 10, 10, 10], 4, 100), 4);
  assert.equal(fitPrefix([10, 10, 10, 10], 4, 100, 3), 3);
  assert.equal(fitPrefix([30], 1, 25), 0);
  assert.equal(fitPrefix([], 0, 25), 0);
  assert.deepEqual([budgetFor(null).instances, budgetFor(PHONE).instances, budgetFor({name: 'minimal'}).instances, budgetFor({name: 'high'}).instances], [640, 192, 192, 640]);
  const b = budgetFor(PHONE);
  assert.equal(b.fixed + b.dynamic, b.instances);
  assert.deepEqual([BUDGET.desktop.active, BUDGET.phone.active], [16, 6]);
});

test('with 200 stands the caps hold on desktop and phone: detailed vehicles, far boxes and dynamic instances each within their own, bridges all drawn', () => {
  const {stands, service} = crowded(200);
  for (const [profile, cap, farCap, active] of [[null, 640, 640, 16], [PHONE, 192, 320, 6]]) {
    const layer = createTurnaroundLayer({scene: new THREE.Scene(), service, flights: () => emptyDay(stands), project: identity, profile, now: stepClock()});
    const camera = cameraAt(-60, 30, 1200, [0, 0, 1200]);
    assert.equal(layer.frame(camera, 40000, false), true);
    const stats = layer.stats();
    assert.equal(stats.stands, 200);
    assert.ok(stats.instances <= cap, `${stats.instances} detailed instances > ${cap}`);
    assert.ok(stats.nearInstances <= stats.fixedCap && stats.nearInstances > stats.fixedCap * 0.8, `${stats.nearInstances} near of ${stats.fixedCap}`);
    assert.ok(stats.farInstances <= farCap && stats.pools.far === stats.farInstances, `${stats.farInstances} far boxes > ${farCap}`);
    assert.equal(stats.farCap, farCap);
    assert.equal(stats.cap, cap);
    assert.equal(stats.sampleLimit, active);
    assert.equal(stats.bridges, 100, 'every jet bridge is drawn, whatever the caps');
    assert.ok(stats.drawCalls <= MAX_DRAW_CALLS && stats.drawCalls > 0, `${stats.drawCalls} draw calls`);
    assert.equal(stats.selected + stats.dropped, stats.inRange);
    assert.equal(stats.inRange, Math.min(200, budgetFor(profile).stands));
    // the stands drawn are the nearest ones: every one of them is nearer than every one that is not
    const ids = layer.selectedIds(), chosen = new Set(ids);
    const distance = s => Math.hypot(s.stop[0] - camera.position.x, s.stop[1] - camera.position.z);
    const farthestDrawn = Math.max(...stands.filter(s => chosen.has(s.id)).map(distance));
    const nearestDropped = Math.min(...stands.filter(s => !chosen.has(s.id)).map(distance));
    assert.ok(farthestDrawn <= nearestDropped, `${farthestDrawn} > ${nearestDropped}`);
    for (const id of ids) assert.ok(layer.inspect(id).slotted);
    // a stand the detailed cap cannot hold is shown as boxes, not dropped
    assert.ok(ids.some(id => layer.inspect(id).level === 1 && distance(stands.find(s => s.id === id)) < 300 + 25) || stats.nearInstances >= stats.fixedCap - 12);
    assert.ok(stats.triangles > 0);
    layer.dispose();
  }
});

test('70 stands on the phone profile: the worst case in instances, triangles and draw calls', () => {
  const {stands, service} = crowded(70, 40);
  const layer = createTurnaroundLayer({scene: new THREE.Scene(), service, flights: () => emptyDay(stands), project: identity, profile: PHONE, now: stepClock()});
  let worst = null;
  for (const z of [0, 700, 1400, 2800]) {
    layer.frame(cameraAt(-80, 40, z, [0, 0, z + 100]), 40000, false);
    const st = layer.stats();
    if (!worst || st.triangles > worst.triangles) worst = {...st, at: z};
  }
  assert.ok(worst.instances <= 192 && worst.farInstances <= 320 && worst.drawCalls <= MAX_DRAW_CALLS);
  assert.equal(worst.bridges, 35);
  assert.ok(worst.selected >= 40, `${worst.selected} of ${worst.inRange} stands in range stay populated`);
  assert.ok(worst.triangles < 192 * 340 + 35 * 186 + 320 * 12, `${worst.triangles} triangles`);
  layer.dispose();
});

test('a camera farther than the range from every stand costs nothing: no plan, no sample, no draw call, no change', () => {
  let plans = 0;
  const counting = {...planner, planTurnaround: (...args) => { plans++; return planner.planTurnaround(...args); }};
  const layer = layerFor({planner: counting});
  const far = cameraAt(-RANGE_M - 5000, 300, 0);
  assert.equal(layer.frame(far, 40500, false), true, 'the bridges are written once');
  for (const t of [41000, 42000, 43000, 44000]) assert.equal(layer.frame(far, t, false), false);
  let stats = layer.stats();
  assert.equal(stats.drawCalls, 1);                                               // the jet bridges, as mapped: structures stay whatever the distance
  assert.equal(stats.bridges, 6);
  assert.equal(stats.instances + (stats.pools.far ?? 0) + stats.beacons + stats.markers, 0);
  assert.equal(stats.planBuilds, 0);
  assert.equal(stats.sampledTotal, 0);
  assert.equal(stats.derived, 0);
  assert.equal(plans, 0);
  assert.equal(layer.object.visible, false);
  assert.equal(layer.bridgeObject.visible, true);
  assert.equal(layer.bridgePool().count, 6);
  // the camera beyond the range of the farthest stand (but nearer than the stand-to-stand spread) draws nothing either
  const edge = cameraAt(250 + RANGE_M + 100, 50, 0);
  assert.equal(layer.frame(edge, 42500, false), false);
  assert.equal(layer.stats().selected, 0);
  // near, at a moment when stands are occupied: only the stands in range are planned
  const near = cameraAt(180, 40, -280, [250, 0, -315]);
  for (let i = 0; i < 12; i++) layer.frame(near, 42500 + i, false);
  stats = layer.stats();
  assert.ok(stats.planBuilds > 0 && plans === stats.planBuilds && stats.selected > 0 && stats.drawCalls > 0);
  assert.ok(stats.planBuilds <= 10, `${stats.planBuilds} plans for 10 stands`);
  // and nothing is planned once the camera leaves again
  const before = plans;
  layer.frame(far, 42600, false);
  layer.frame(far, 42601, false);
  assert.equal(plans, before);
  assert.equal(layer.stats().drawCalls, 1);
  assert.equal(layer.stats().instances, 0);
  layer.dispose();
});

test('plans are built lazily, one a frame, for the current occupancy only, and cached', () => {
  let plans = 0;
  const counting = {...planner, planTurnaround: (...args) => { plans++; return planner.planTurnaround(...args); }};
  const layer = layerFor({planner: counting});
  const camera = cameraAt(180, 60, 0, [250, 0, 0]);
  layer.frame(camera, 39000, false);                                              // nothing parked yet (first arrival 40981)
  assert.equal(plans, 0);
  layer.frame(camera, 42500, false);
  assert.equal(plans, 1);                                                         // never more than one per frame
  for (let i = 1; i <= 30; i++) layer.frame(camera, 42500 + i, false);
  const built = plans;
  assert.ok(built >= 5 && built <= 10, `${built} plans`);                         // the stands parked at 42500
  for (let i = 0; i < 30; i++) layer.frame(camera, 42500 + i, false);
  assert.equal(plans, built);                                                     // cached
  assert.equal(layer.stats().plans, built);
  layer.dispose();
  const small = createPlanCache(2);
  small.set('a', 1); small.set('b', 2);
  assert.equal(small.get('a'), 1);
  small.set('c', 3);                                                              // b is the least recently used
  assert.deepEqual([small.get('a'), small.get('b'), small.get('c'), small.size], [1, undefined, 3, 2]);
  small.clear();
  assert.equal(small.size, 0);
});

test('a bridge shared by two stands docks to the one that is occupied, the earlier occupancy winning', () => {
  // S5 and S6 of the practice field share one bridge object in this table; their occupancies overlap, S5 first.
  const shared = JSON.parse(JSON.stringify(table));
  const k = Object.fromEntries(shared.bridges.columns.map((name, i) => [name, i]));
  const s5 = shared.bridges.rows.find(r => r[k.stand] === 'S5'), s6 = shared.bridges.rows.find(r => r[k.stand] === 'S6');
  s6[k.object] = s5[k.object];
  const decoded = decodeService(shared, identity);
  assert.deepEqual(decoded.objects.get(s5[k.object]).sort(), ['S5', 'S6']);
  const bound = bindStands(decoded, airport.stands);
  assert.equal(bound.bridges.size, bound.stands.filter(s => s.bridge).length - 1);
  const [a, b] = [bound.byId.get('S5'), bound.byId.get('S6')];
  a.occupancies = occupanciesOf(compiled, 'S5'); b.occupancies = occupanciesOf(compiled, 'S6');
  const overlap = a.occupancies[0].start < b.occupancies[0].end && b.occupancies[0].start < a.occupancies[0].end;
  assert.ok(overlap && a.occupancies[0].start < b.occupancies[0].start);
  assert.equal(bridgeLoses(a, a.occupancies[0], [a, b]), false);
  assert.equal(bridgeLoses(b, b.occupancies[0], [a, b]), true);
  const layer = layerFor({service: shared});
  const camera = cameraAt(180, 60, 50, [250, 0, 40]);
  for (let i = 0; i < 24; i++) layer.frame(camera, 42600 + i, false);              // both stands are on by then
  assert.equal(layer.inspect('S5').bridgeController, 'S5');
  assert.ok(layer.inspect('S5').plan.bridge?.docks);
  assert.ok(layer.inspect('S6').active && !layer.inspect('S6').plan.bridge?.docks, 'the second stand plans without the bridge');
  assert.equal(layer.stats().pools.bridge, bound.bridges.size);                    // one instance for the shared object
  layer.dispose();
});

test('a bridge whose ground becomes known after its stand was sampled is drawn docked, on a clock that does not move', () => {
  // The rotunda's ground is unknown (terrain not loaded) while S5 is planned and sampled; the pool entry is allocated later. A paused
  // clock samples the stand only once, so the bridge must take the docked pose when it is allocated, not wait for the next sample.
  let loaded = false;
  const layer = layerFor({elevation: (x, z) => (x > 280 && !loaded ? NaN : 0)});
  const camera = cameraAt(180, 60, 0, [250, 0, -35]);
  for (let i = 0; i < 20; i++) layer.frame(camera, 42600, false);
  const entry = layer.inspect('S5');
  assert.ok(entry.active && entry.plan.bridge.docks, 'S5 is planned with a docking bridge');
  assert.equal(entry.bridgeHandle, null, 'its pool entry waits for the ground');
  loaded = true;
  for (let i = 0; i < 70; i++) layer.frame(camera, 42600, false);
  const after = layer.inspect('S5');
  assert.ok(after.bridgeHandle, 'the bridge is allocated once the ground is known');
  assert.equal(after.bridgeController, 'S5');
  const length = layer.bridgePool().attr.aBridge.array[4 * after.bridgeHandle.index];
  assert.ok(Math.abs(length - after.out.bridge.length) < 1e-4 && Math.abs(length - after.plan.bridge.mapped.length) > 3, `docked length ${length}`);
  layer.dispose();
});

test('the practice apron bridges dock to every jet of the practice day, at the door the paint draws', () => {
  const layer = layerFor();
  const camera = cameraAt(200, 120, 0, [250, 0, 0]);
  let docked = 0;
  for (const id of ['S2', 'S3', 'S5', 'S6', 'S8', 'S9']) {
    const o = occupanciesOf(compiled, id)[0], type = o.arrival.type;
    for (let i = 0; i < 8; i++) layer.frame(camera, o.start + 240, false);
    const plan = layer.inspect(id).plan;
    if (plan?.bridge?.docks) docked++;
    else assert.ok(plan?.integralStairs || !plan?.bridge || plan.bridge.reason === 'integral stairs', `${id} (${type}): bridge does not dock: ${plan?.bridge?.reason}`);
  }
  assert.ok(docked >= 5, `${docked} bridges docked`);
  layer.dispose();
});

test('sampling a steady scene reuses its buffers: same arrays, same objects, nothing resampled at the same second', () => {
  const layer = layerFor();
  const camera = cameraAt(180, 60, 50, [250, 0, 40]);
  for (let i = 0; i < 60; i++) layer.frame(camera, 42600 + i * 0.1, false);       // a plan a frame: stands with roads are active from 240 s before the aircraft stops
  const id = layer.selectedIds().find(x => layer.inspect(x).active);
  assert.ok(id, 'a stand is working');
  const pools = layer.pools();
  const arrays = Object.values(pools).flatMap(p => [p.matrix, ...Object.values(p.attr).map(a => a.array), p.mesh.instanceMatrix.array]);
  const out = layer.inspect(id).out, elements = [...out];
  assert.ok(elements.length > 0);
  layer.frame(camera, 42610, false);
  const sampled = layer.stats().sampledTotal;
  layer.frame(camera, 42610, false);
  layer.frame(camera, 42610, false);
  // a stand sampled at this second is not sampled again: only the round-robin turn of stands out of view (a few a frame) adds samples
  assert.equal(layer.inspect(id).sampledAt, 42610);
  assert.ok(layer.stats().sampledTotal - sampled <= 2 * budgetFor(null).robin, 'the same second is not sampled again');
  for (let i = 0; i < 40; i++) layer.frame(camera, 42611 + i, false);
  assert.ok(layer.stats().sampledTotal > sampled);
  assert.equal(layer.inspect(id).out, out);
  assert.deepEqual([...layer.inspect(id).out].map(o => o.kind), elements.map(o => o.kind));
  assert.equal(layer.inspect(id).out.length, elements.length);
  elements.forEach((o, i) => assert.equal(layer.inspect(id).out[i], o, 'the pose objects are reused'));
  Object.values(layer.pools()).forEach(p => assert.equal(p.mesh.instanceMatrix.array, p.matrix));
  const after = Object.values(layer.pools()).flatMap(p => [p.matrix, ...Object.values(p.attr).map(a => a.array), p.mesh.instanceMatrix.array]);
  after.forEach((a, i) => assert.equal(a, arrays[i], 'a pool array was reallocated'));
  assert.ok(layer.stats().drawCalls <= MAX_DRAW_CALLS);
  layer.dispose();
});

test('per-frame sampling is limited to the nearest stands in view, the others refreshed round-robin', () => {
  const {stands, service} = crowded(60, 30);
  // an everyday arrival-only day on each stand, built from a stub trip that is parked from 100 to 100000
  const movements = new Map(stands.map(s => [s.id, {direction: 'arrival', stand: {id: s.id}, type: 'A320', visualType: 'A320', sizeClass: 'C', sourceIndex: 1, aircraftDescriptor: {}}]));
  const movement = id => movements.get(id);
  const target = id => ({offset: 0, trip: {start: 0, end: 100000, sample(t, p) { p.phase = t >= 100 ? 'parked' : 'taxi'; p.x = 0; p.z = stands.find(s => s.id === id).stop[1]; p.heading = Math.PI / 2; return movement(id); }}});
  const buckets = [stands.map(s => ({target: target(s.id)}))];
  const day = {field: {stands}, plan: {date: 'x'}, buckets, trips: []};
  const calls = {n: 0};
  const stub = {...planner,
    planTurnaround: input => ({active: true, input, actors: [], props: [], bridge: null, st: {}, status: [], people: []}),
    sampleTurnaround: (plan, t, out) => { calls.n++; out.length = 1; out[0] = out[0] ?? {kind: 'tug', x: 0, z: 0, heading: 0, carts: 0, moving: false, beacon: true, raise: 0}; out[0].z = plan.input.stand.stop[1]; out.bridge = null; return out; }};
  for (const [profile, limit] of [[null, 16], [PHONE, 6]]) {
    const layer = createTurnaroundLayer({scene: new THREE.Scene(), service, flights: () => day, project: identity, profile, planner: stub, now: stepClock()});
    const camera = cameraAt(-80, 60, 0, [0, 0, 600]);
    for (let i = 0; i < 80; i++) layer.frame(camera, 500 + i, false);
    calls.n = 0;
    layer.frame(camera, 700, false);
    const stats = layer.stats();
    assert.ok(stats.active >= limit, `${stats.active} active stands`);
    assert.ok(calls.n <= limit + budgetFor(profile).robin, `${calls.n} samples in one frame (limit ${limit})`);
    assert.ok(calls.n >= limit);
    layer.dispose();
  }
});

test('the follow-me car appears for arrivals only when the setting asks for it, and drives with a beacon', () => {
  const options = {carryOn: practiceCarryOn(practiceTaxiGraph(airport))};
  let never = 0, always = 0;
  for (const [setting, count] of [['never', n => { never = n; }], ['always', n => { always = n; }]]) {
    const layer = layerFor({setting, ...options});
    const camera = cameraAt(150, 80, -150, [250, 0, -175]);
    let cars = 0;
    for (let t = 41150; t < 41500; t += 2) { layer.frame(camera, t, false); cars = Math.max(cars, layer.stats().pools.follow); }
    count(cars);
    layer.dispose();
  }
  assert.equal(never, 0);
  assert.ok(always >= 1, 'the follow-me car leads the aircraft to its stand');
});

test('chocks and cones show while the plan says so and beacons blink on moving vehicles only', () => {
  const layer = layerFor();
  const camera = cameraAt(200, 40, -30, [250, 0, -35]);
  let markers = 0, beacons = 0, quiet = 0;
  for (let t = 41300; t < 44600; t += 5) {
    layer.frame(camera, t, false);
    const stats = layer.stats();
    markers = Math.max(markers, stats.pools.marker);
    beacons = Math.max(beacons, stats.pools.beacon);
    // exactly the vehicles the plans say are moving carry a beacon, and nothing else does
    const moving = layer.selectedIds().reduce((n, id) => n + layer.inspect(id).out.filter(o => o.beacon || (o.flash && o.visible)).length, 0);
    assert.equal(stats.pools.beacon, moving, `t=${t}`);
    if (moving === 0 && stats.active > 0) quiet++;
    assert.ok(stats.instances <= stats.cap && stats.drawCalls <= MAX_DRAW_CALLS);
  }
  assert.ok(markers >= 2, `${markers} chocks and cones`);
  assert.ok(beacons >= 1);
  assert.ok(quiet >= 3, 'there are moments when stands are occupied and every vehicle stands still');
  layer.dispose();
});

test('the vehicles beyond the near distance are far boxes, hysteresis keeps a stand from flickering between levels', () => {
  const layer = layerFor();
  const at = x => cameraAt(250 - x, 2, -35, [250, 0, -35]);
  const level = () => layer.inspect('S5').level;
  layer.frame(at(GSE_NEAR_M + 100), 39000, false);
  assert.equal(level(), 1);
  assert.ok(layer.stats().pools.far > 0 && layer.stats().pools.stairs === 0);
  layer.frame(at(GSE_NEAR_M - 5), 39000, false);
  assert.equal(level(), 1, 'inside the hysteresis band the level holds');
  layer.frame(at(GSE_NEAR_M - 60), 39000, false);
  assert.equal(level(), 0);
  assert.ok(layer.stats().pools.stairs > 0);
  layer.frame(at(GSE_NEAR_M + 10), 39000, false);
  assert.equal(level(), 0, 'and holds on the way out');
  layer.frame(at(GSE_NEAR_M + 60), 39000, false);
  assert.equal(level(), 1);
  assert.ok(layer.stats().triangles < 200 * 340);
  assert.ok(RANGE_M === GSE_FAR_M && GSE_FAR_M > GSE_NEAR_M);
  layer.dispose();
});

test('the vehicle element lists and the baggage train spacing', () => {
  assert.deepEqual(vehicleElements('stairs').map(e => e.pool), ['stairs']);
  assert.deepEqual(vehicleElements('baggage', 3).map(e => e.pool), ['tug', 'cart', 'cart', 'cart']);
  assert.ok(trainOffset(1) > trainOffset(0) && trainOffset(0) > 0);
});

test('flight layer: the stand status line, stats and the beacon before pushback', () => {
  const scene = new THREE.Scene();
  const atlas = () => new THREE.Texture();
  const layer = createFlightLayer({scene, block: {schedule, options: {runway: '18', followMe: 'always'}}, airfields, network: router, serviceTable: table, project: identity,
    carryOn: practiceCarryOn(practiceTaxiGraph(airport)), atlas});
  assert.ok(layer.stats().turnaround?.enabled);
  const plain = createFlightLayer({scene: new THREE.Scene(), block: {schedule, options: {runway: '18'}}, airfields, network: router, atlas});
  assert.equal(plain.stats().turnaround, null);
  layer.dispose(); plain.dispose();
  // the departure's red beacon comes on BEACON_LEAD_S before the pushback and is off during the turnaround
  const o = occupanciesOf(compiled, 'S1')[0], pose = {};
  assert.ok(flightDetails(o.departure, 'stairs docked').some(line => line === 'At the stand: stairs docked (simulated).'));
  assert.ok(!flightDetails(o.departure).some(line => line.startsWith('At the stand')));
  const beacon = t => { o.target.trip.sample(t - o.target.offset, pose); return pose.beacon; };
  assert.equal(beacon(o.start + 5), false);
  assert.equal(beacon((o.start + o.end) / 2), false);
  assert.equal(beacon(o.end - BEACON_LEAD_S - 2), false);
  assert.equal(beacon(o.end - BEACON_LEAD_S + 2), true);
  assert.equal(beacon(o.end + 5), true);
  assert.equal(beacon(o.end + o.pushSeconds + 30), true);
});

test('the status line of a parked flight comes from the plan', () => {
  const layer = layerFor();
  const o = occupanciesOf(compiled, 'S4')[0];
  const camera = cameraAt(200, 40, 100, [250, 0, 105]);
  const t = (o.start + o.end) / 2;
  layer.frame(camera, t, false);
  const text = layer.status(o.departure, t);
  if (typeof planner.turnaroundStatus === 'function') assert.equal(typeof text, 'string');
  assert.equal(layer.status(o.departure, o.start - 100), null);
  assert.equal(layer.status({stand: {id: 'nowhere'}}, t), null);
  layer.dispose();
});

// A small fictional airfield network in the world frame: a taxiway along x = 100 (north to south) with a stand's lead-in joining it at
// (100, -50) from the east, plus whatever `extra` edges the case adds. Edges are [a, b, kind, name, length, oneway, flat inner shape, src].
function miniNetwork(extra = []) {
  const nodes = [[200, -50], [100, -50], [100, -300], [100, 200], ...extra.nodes ?? []];
  const edges = [[0, 1, 'lead_in', 'S1', 100, false, [], ''], [1, 2, 'taxiway', 'A', 250, false, [], ''], [3, 1, 'taxiway', 'A', 250, false, [], ''], ...extra.edges ?? []];
  return {nodes, edges, stands: [{id: 'S1', node: 0, lead: 0}], stand: id => (id === 'S1' ? {id, node: 0, lead: 0} : null)};
}

test('the follow-me carry-on continues the aircraft\'s direction along the taxiway, 80 to 150 m of mapped shape', () => {
  const network = miniNetwork();
  assert.deepEqual(junctionOf(network, 'S1'), [100, -50]);
  const north = carryOnFromNetwork(network, 'S1', 0);                             // arriving from the south, heading north
  assert.deepEqual(north[0], [100, -50]);
  assert.ok(north.length >= 2 && north.every(p => p[0] === 100 && p[1] <= -50));
  assert.ok(Math.abs(north.at(-1)[1] - (-50 - CARRY_MAX_M)) < 1e-6, 'cut at the maximum');
  const south = carryOnFromNetwork(network, 'S1', Math.PI + 0.3);                 // the other way, a little off: the edge is followed reversed
  assert.ok(south.every(p => p[0] === 100) && south.at(-1)[1] > -50 + CARRY_MIN_M - 1e-6);
  assert.equal(carryOnFromNetwork(network, 'S1', Math.PI / 2), null, 'nothing continues east: the lead-in is not a taxiway');
  assert.equal(carryOnFromNetwork(network, 'S1', Number.NaN), null);
  assert.equal(carryOnFromNetwork(network, 'nope', 0), null);
  // a continuation more than 45 degrees off is not one: a branch at 60 degrees and a runway straight ahead are both refused
  const branch = miniNetwork({nodes: [[100 + 100 * Math.sin(1.05), -50 - 100 * Math.cos(1.05)], [100, -400]], edges: [[1, 4, 'taxiway', 'B', 100, false, [], '']]});
  branch.edges[1] = [1, 2, 'runway', 'R', 250, false, [], ''];
  assert.equal(carryOnFromNetwork(branch, 'S1', 0), null);
  assert.ok(carryOnFromNetwork(branch, 'S1', 1.05)?.length >= 2, 'the same branch is straight on for an aircraft heading that way');
  // a T-junction: the taxiway the aircraft came along ends at the lead-in, nothing carries on
  const tee = {nodes: [[200, -50], [100, -50], [-100, -50]], edges: [[0, 1, 'lead_in', 'S1', 100, false, [], ''], [2, 1, 'taxiway', 'A', 200, false, [], '']]};
  tee.stand = id => ({id, node: 0, lead: 0});
  assert.equal(carryOnFromNetwork(tee, 'S1', Math.PI / 2), null, 'arriving from the west, heading east, the road ends');
  // a one-way edge against the aircraft is not followed, along it is; two edges are followed to reach the minimum
  const oneway = miniNetwork();
  oneway.edges[1][5] = true;                                                      // 1 -> 2 only: fine for north; 3 -> 1 is oneway the other way
  oneway.edges[2][5] = true;
  assert.ok(carryOnFromNetwork(oneway, 'S1', 0));
  assert.equal(carryOnFromNetwork(oneway, 'S1', Math.PI), null, 'edge 3 -> 1 ends at the junction, it cannot be driven away from it');
  const chain = miniNetwork({nodes: [[100, -110], [100, -400]], edges: []});
  chain.edges[1] = [1, 4, 'taxiway', 'A', 60, false, [], ''];
  chain.edges.push([4, 5, 'taxiway', 'A', 290, false, [], '']);
  const two = carryOnFromNetwork(chain, 'S1', 0);
  assert.ok(two.length >= 3 && Math.abs(two.at(-1)[1] - (-50 - CARRY_MAX_M)) < 1e-6, 'it goes on over the second edge');
  // the practice apron's graph is the same rule
  const graph = practiceTaxiGraph(airport);
  const s5 = carryOnFromNetwork(graph, 'S5', 0);
  assert.deepEqual(s5[0], [90, -35]);
  assert.ok(s5.at(-1)[1] < s5[0][1] - CARRY_MIN_M + 1);
});

test('the arrival heading is read from the path before the junction, and the hand-over point from where it leaves the taxiway', () => {
  // an aircraft going north along x = 100 that turns east at z = -50 with a rounded corner (never touching (100, -50))
  const path = (t, out) => {
    const s = t * 10;                                                              // metres along the path at 10 m/s
    if (s < 230) { out.x = 100; out.z = 200 - s; out.heading = 0; }
    else if (s < 260) { const a = (s - 230) / 30 * Math.PI / 2; out.x = 100 + 20 * (1 - Math.cos(a)) - 0; out.z = -30 - 20 * Math.sin(a) + 0; out.heading = a; }
    else { out.x = 120 + (s - 260); out.z = -50; out.heading = Math.PI / 2; }
    out.phase = 'taxi';
    return out;
  };
  const ground = {sample: path};
  const heading = arrivalHeadingAt(ground, [100, -50], 0, 40);
  assert.ok(Math.abs(heading) < 0.35, `heading ${heading}`);
  assert.ok(Number.isNaN(arrivalHeadingAt(ground, [900, 900], 0, 40)));
  const carry = [[100, -50], [100, -150]];
  const anchored = anchorCarry(ground, carry, 0, 40);
  assert.equal(anchored.length, 3);
  assert.ok(Math.abs(anchored[0][0] - 100) <= 1.2 && anchored[0][1] > -50 && anchored[0][1] < 0);
  assert.deepEqual(anchored.slice(1), carry);
});

test('a plan is built at most once per PLAN_INTERVAL_S of wall time, nearest stand first, and the stand is idle until it exists', () => {
  assert.ok(PLAN_INTERVAL_S >= 0.1 && PLAN_INTERVAL_S <= 0.15);
  let plans = 0, wall = 100;
  const counting = {...planner, planTurnaround: (...args) => { plans++; return planner.planTurnaround(...args); }};
  const layer = layerFor({planner: counting, now: () => wall});
  const camera = cameraAt(180, 60, 245, [250, 0, 245]);                            // next to S9, the farthest south
  const occupied = ['S2', 'S3', 'S5', 'S6', 'S8', 'S9'];                          // parked at 42600 (S1 arrives at 42768)
  layer.frame(camera, 42600, false);
  assert.equal(plans, 1);
  assert.ok(layer.inspect('S9').active, 'the nearest stand is planned first');
  assert.ok(occupied.filter(id => layer.inspect(id).active).length === 1);
  const idle = layer.inspect('S2');
  assert.ok(idle.slotted && !idle.active && idle.out.length === 0 && Object.keys(idle.handles).length >= 4, 'the others are drawn idle, equipment at home');
  for (let i = 0; i < 20; i++) layer.frame(camera, 42600 + i * 0.05, false);       // the wall clock has not moved
  assert.equal(plans, 1);
  wall += PLAN_INTERVAL_S - 0.01;
  layer.frame(camera, 42601, false);
  assert.equal(plans, 1);
  wall += 0.02;
  layer.frame(camera, 42602, false);
  assert.equal(plans, 2);
  assert.ok(layer.inspect('S8').active && !layer.inspect('S2').active, 'then the next nearest');
  for (let i = 0; i < 12; i++) { wall += PLAN_INTERVAL_S; layer.frame(camera, 42603 + i, false); }
  assert.deepEqual(occupied.filter(id => !layer.inspect(id).active), []);
  layer.dispose();
});

test('without a carry-on from the network there is no follow-me car, and one is found from the network\'s taxi edges', () => {
  const camera = cameraAt(150, 80, -150, [250, 0, -175]);
  const maxCars = layer => { let cars = 0; for (let t = 41150; t < 41500; t += 2) { layer.frame(camera, t, false); cars = Math.max(cars, layer.stats().pools.follow); } return cars; };
  const withEdges = layerFor({setting: 'always', network: practiceTaxiGraph(airport)});
  assert.ok(maxCars(withEdges) >= 1, 'the layer derives the carry-on from the network by itself');
  withEdges.dispose();
  const graph = practiceTaxiGraph(airport);
  const lonely = {...graph, edges: graph.edges.filter(e => e[2] === 'lead_in')};
  const noContinuation = layerFor({setting: 'always', network: lonely});
  assert.equal(maxCars(noContinuation), 0, 'no taxi edge continues: no car, and nothing driving beside the aircraft');
  noContinuation.dispose();
  const noEdges = layerFor({setting: 'always'});                                   // the router has no edges at all
  assert.equal(maxCars(noEdges), 0);
  noEdges.dispose();
});

test('the pushback tractor carries a tow bar one tow-bar length long, to the nose wheel, that grows out of it while it is attached', () => {
  assert.equal(TOW_BAR_M, planner.TURNAROUND.TOW_BAR_M, 'the shape and the plan agree on the length of the bar');
  const geometry = buildTurnaroundPart('pushTug'), seg = geometry.getAttribute('aSeg').array, z = geometry.getAttribute('position').array;
  let reach = 0, count = 0;
  for (let i = 0; i < seg.length; i++) if (seg[i] === 1) { reach = Math.min(reach, z[3 * i + 2]); count++; }
  assert.ok(count > 0 && count <= 3 * 40, `${count} bar vertices`);
  assert.ok(Math.abs(reach - (PUSH_TUG_FRONT_Z - TOW_BAR_M)) < 0.35, `the bar's head is at the nose wheel, ${reach}`);
  geometry.dispose();
  // in the layer the bar is out (aBar 1) for the stand whose tug is attached and in (0) for the others
  const layer = layerFor();
  const camera = cameraAt(200, 20, -60, [250, 0, -105]);
  const s4 = standById('S4'), occupancy = occupanciesOf(compiled, 'S4')[0];
  const bar = t => {
    for (let i = 0; i < 12; i++) layer.frame(camera, t, false);
    const tug = layer.inspect('S4').handles.tug[0];
    return tug.pool.attr.aBar.array[tug.index];
  };
  assert.ok(s4 && occupancy);
  assert.equal(bar(occupancy.end - 3), 1);
  assert.equal(bar(occupancy.start + 120), 0);
  layer.dispose();
});

test('a chock is as small as a real one and the beacon is a lens with a glow quad in one geometry', () => {
  assert.deepEqual(CHOCK_SIZE_M, [0.45, 0.2, 0.2]);
  const chocks = buildTurnaroundPart('marker'), seg = chocks.getAttribute('aSeg').array, x = chocks.getAttribute('position').array;
  let width = 0;
  for (let i = 0; i < seg.length; i++) if (seg[i] === 0) width = Math.max(width, Math.abs(x[3 * i]));
  assert.ok(Math.abs(width - 0.1) < 1e-6, `a chock is 0.2 m wide, half ${width}`);
  chocks.dispose();
  const beacon = buildTurnaroundPart('beacon'), kinds = beacon.getAttribute('aSeg').array, corner = beacon.getAttribute('aCorner').array;
  const lens = kinds.filter(k => k === 0).length, glow = kinds.filter(k => k === 1).length;
  assert.equal(glow, 6, 'one quad');
  assert.ok(lens >= 24 && lens + glow <= 3 * TURNAROUND_PARTS.beacon.tris);
  for (let i = 0; i < kinds.length; i++) assert.equal(kinds[i] === 1, corner[2 * i] !== 0, 'only the quad has corners');
  beacon.dispose();
  // about 1 Hz with a short duty cycle, and a glow whose size on the screen is bounded
  assert.ok(BEACON_HZ >= 0.8 && BEACON_HZ <= 1.2 && BEACON_DUTY > 0.1 && BEACON_DUTY < 0.35);
  assert.ok(BEACON_GLOW_PX.night[0] >= 8 && BEACON_GLOW_PX.night[1] <= 48 && BEACON_GLOW_PX.day[1] < BEACON_GLOW_PX.night[1]);
});

test('the stand wash: one pooled quad per occupied stand in range, only at night, capped, and the layer stays within its draw calls', () => {
  const nightAt = (profile, night) => {
    const layer = layerFor({profile, night});
    const camera = cameraAt(150, 120, -105, [250, 0, -105]);
    let washes = 0, calls = 0, occupied = 0;
    for (const t of [43500, 43510, 43520]) {
      for (let i = 0; i < 12; i++) layer.frame(camera, t, night);
      const stats = layer.stats();
      washes = Math.max(washes, stats.washes);
      calls = Math.max(calls, stats.drawCalls);
      occupied = Math.max(occupied, stats.active);
      assert.ok(stats.instances <= stats.cap, 'the wash is not counted in the instance cap, which holds');
    }
    const result = {washes, calls, occupied, cap: budgetFor(profile).wash, pool: layer.pools().wash};
    layer.dispose();
    return result;
  };
  const day = nightAt(null, false), night = nightAt(null, true), phone = nightAt(PHONE, true);
  assert.equal(day.washes, 0, 'off by day: no instance, no draw call');
  assert.ok(night.occupied >= 8 && night.washes >= 8 && night.washes <= night.cap, `${night.washes} washes for ${night.occupied} occupied stands`);
  assert.equal(night.cap, 24);
  assert.ok(night.calls <= MAX_DRAW_CALLS, `${night.calls} draw calls`);
  assert.equal(phone.cap, 8);
  assert.ok(phone.washes <= 8 && phone.washes >= 1, `${phone.washes} washes on the phone`);
  assert.ok(phone.calls <= MAX_DRAW_CALLS);
  assert.equal(night.pool.capacity, 24, 'a fixed pool');
});

test('the practice apron has floodlight masts along its edge, which give pools aimed at the stands', () => {
  const legend = practiceObjects(airport.stands);
  const masts = legend.far;
  assert.equal(masts.length, airport.stands.length + 1, 'one between every two stands and one beyond each end');
  const stopX = Math.min(...airport.stands.map(s => s.stop[0]));
  for (const row of masts) assert.ok(row[1] < stopX - 50 && row[4] === 90 && row[5] === PRACTICE_MAST_HEIGHT_M, 'behind the stop line, aimed east, tall');
  const pools = practiceMastPools(legend);
  assert.equal(pools.length, masts.length);
  for (const pool of pools) {
    assert.ok(pool.x > masts[0][1] && pool.x < stopX + 20 && pool.radius > 40 && pool.radius <= 55, 'the pool is ahead of the mast, towards the stands');
  }
  // the object layer takes them as a scene's far set and draws them with the layer
  const layer = createAirfieldObjects({scene: new THREE.Scene(), manifest: {airfield_objects: legend}, project: identity, search: ''});
  assert.equal(layer.stats().far, masts.length);
  layer.dispose();
});

// ------------------------------------------------------------------------------------------------------ apron service roads
const runDay = (layer, camera, from, to, step, each = () => {}) => { for (let t = from; t <= to; t += step) { layer.frame(camera, t, false); each(t); } };

test('the roads of the service table decode into scene metres: nodes, edge kinds and flags, access nodes, depots by kind', () => {
  const project = ([lon, lat]) => [lon + 1000, lat - 500];
  const roads = decodeRoads(table.roads, project);
  assert.equal(roads.nodes.length, table.roads.nodes.length);
  assert.deepEqual(roads.nodes[0], [table.roads.nodes[0][0] + 1000, table.roads.nodes[0][1] - 500]);
  assert.equal(roads.edges.length, table.roads.edges.rows.length);
  assert.deepEqual(new Set(roads.edges.map(e => e.kind)), new Set(['mapped', 'access']));
  assert.equal(roads.edges.filter(e => e.crossing).length, 1, 'one taxiway crossing');
  assert.ok(roads.edges.filter(e => e.place).length >= 1, 'a place edge');
  assert.ok(roads.edges.filter(e => e.kind === 'access').every(e => !e.place && !e.crossing));
  assert.equal(roads.access.size, airport.stands.length);
  assert.ok(Number.isInteger(roads.access.get('S4')));
  assert.deepEqual(Object.fromEntries(Object.entries(roads.depots).map(([kind, list]) => [kind, list.length])), {bus: 1, bowser: 1, catering: 1});
  assert.ok(roads.depots.bus[0].x > 1000 && Number.isInteger(roads.depots.bus[0].node));
  assert.equal(decodeRoads(undefined, identity), null);
  assert.equal(decodeRoads({nodes: [], edges: {columns: [], rows: []}}, identity), null);
  assert.equal(decodeService(table, project).roads.nodes.length, roads.nodes.length);
  assert.equal(decodeService({...table, roads: undefined}, identity).roads, null);
});

test('clearance: blocked while an aircraft taxis through a point, clear otherwise, and the stand\'s own aircraft never counts', () => {
  const clear = clearanceOf(compiled);
  assert.equal(clearanceOf(compiled), clear, 'one per compiled service');
  const crossing = [90, 208];
  let blocked = null;
  for (let t = 40000; t < 44000 && !blocked; t += 2) if (!clear(crossing[0], crossing[1], 60, t, t + 2)) blocked = t;
  assert.ok(blocked, 'an aircraft taxis along the parallel taxiway on the practice day');
  assert.equal(clear(crossing[0], crossing[1], 60, blocked, blocked + 2), false);
  assert.equal(clear(crossing[0], crossing[1], 60, blocked - 200, blocked - 100), true, 'clear a while before');
  assert.equal(clear(crossing[0], crossing[1], 60, 100, 200), true, 'nothing at night');
  assert.equal(clear(crossing[0], crossing[1], 60, 5, 1), true, 'an empty interval');
  assert.equal(clear(5000, 5000, 60, blocked, blocked + 2), true, 'far from every aircraft');
  // a parked aircraft counts for another stand's visit and not for its own
  const s10 = occupanciesOf(compiled, 'S10')[0];
  const at = [s10.target.trip.sample(s10.start + 30 - s10.target.offset, {}) && 0, 0];
  const pose = {};
  s10.target.trip.sample(s10.start + 30 - s10.target.offset, pose);
  assert.equal(clear(pose.x, pose.z, 20, s10.start + 20, s10.start + 40), false, 'S10\'s aircraft is parked there');
  assert.equal(clear(pose.x, pose.z, 20, s10.start + 20, s10.start + 40, s10.target), true, 'ignored for S10 itself');
  assert.equal(at.length, 2);
  // deterministic: the same question, the same answer, and no scan of the whole day: many questions are cheap
  const started = Date.now();
  let blockedCount = 0;
  for (let t = 38000; t < 48000; t += 5) if (!clear(crossing[0], crossing[1], 60, t, t + 5)) blockedCount++;
  assert.ok(Date.now() - started < 1500, 'a plan asks a few dozen times');
  let again = 0;
  for (let t = 38000; t < 48000; t += 5) if (!clear(crossing[0], crossing[1], 60, t, t + 5)) again++;
  assert.equal(again, blockedCount);
  assert.ok(blockedCount > 3 && blockedCount < 200);
});

test('the practice roads give plans a bus that waits at the crossing for a taxiing aircraft, and a bowser and a catering truck', () => {
  const layer = layerFor();
  const camera = cameraAt(150, 60, 40, [250, 0, 0]);
  const kinds = new Set();
  let waited = 0;
  const visitsOf = id => {
    const o = occupanciesOf(compiled, id)[0];
    runDay(layer, camera, o.start - 300, o.start + 2, 1);
    return layer.inspect(id).plan.visits;
  };
  for (const id of ['S1', 'S3', 'S4']) for (const v of visitsOf(id)) kinds.add(v.kind);
  assert.deepEqual([...kinds].sort(), ['bowser', 'bus', 'catering']);
  const s3 = layer.inspect('S3').plan;
  const out = [];
  let prev = null, run = 0;
  for (const v of s3.visits) for (let t = v.leaves; t < v.returns; t += 0.5) {
    planner.sampleTurnaround(s3, t, out, null);
    const p = out[v.actor];
    if (prev && p.visible && Math.hypot(p.x - prev.x, p.z - prev.z) < 1e-3 && Math.hypot(p.x - 90, p.z - 208) >= 38 && Math.hypot(p.x - 90, p.z - 208) < 60) { run += 0.5; waited = Math.max(waited, run); } else run = 0;
    prev = {x: p.x, z: p.z};
  }
  assert.ok(waited >= 5, `S3's bus waits ${waited} s at the taxiway crossing`);
  layer.dispose();
});

test('depots show their vehicles at fixed places, the first free place is empty while its vehicle is on a trip, and it returns to the same place', () => {
  const layer = layerFor();
  const camera = cameraAt(150, 60, 40, [250, 0, 0]);
  layer.frame(camera, 40000, false);
  const depots = () => Object.fromEntries(layer.selectedDepots().map(d => [d.kind, d]));
  assert.deepEqual(Object.keys(depots()).sort(), ['bowser', 'bus', 'catering']);
  for (const kind of Object.keys(DEPOT_PARKED)) {
    assert.equal(depots()[kind].handles.length, DEPOT_PARKED[kind], kind);
    assert.deepEqual(depots()[kind].handles, Array.from({length: DEPOT_PARKED[kind]}, (_, i) => `${kind}#${i}`));
    assert.equal(depots()[kind].away, 0);
  }
  const bus = layer.pools().rare.mesh.visible;
  assert.ok(bus);
  // S3's second bus trip: while it is away the first place is empty, and the other two keep their places
  const o = occupanciesOf(compiled, 'S3')[0];
  runDay(layer, camera, o.start - 300, o.start + 2, 1);
  const visit = layer.inspect('S3').plan.visits.find(v => v.kind === 'bus');
  const places = t => { layer.frame(camera, t, false); return [...depots().bus.handles].sort().join(','); };
  assert.equal(places(visit.leaves - 5), 'bus#0,bus#1,bus#2');
  const during = [];
  for (let t = visit.leaves + 30; t < visit.returns - 30; t += 90) during.push(places(t));
  assert.ok(during.every(h => h === 'bus#1,bus#2'), during.join(' | '));
  assert.equal(depots().bus.away, 1);
  assert.equal(places(visit.returns + 5), 'bus#0,bus#1,bus#2');
  assert.equal(depots().bus.away, 0);
  // the same time, the same places: nothing depends on what was drawn before
  const twin = layerFor();
  runDay(twin, camera, o.start - 300, o.start + 2, 1);
  twin.frame(camera, visit.leaves + 200, false);
  layer.frame(camera, visit.leaves + 200, false);
  assert.deepEqual(twin.selectedDepots().find(d => d.kind === 'bus'), layer.selectedDepots().find(d => d.kind === 'bus'));
  layer.dispose(); twin.dispose();
});

test('a stand with no access node keeps its static bus and bowser rows, and roads reserve instances only for stands that have one', () => {
  const noAccess = {...table, roads: {...table.roads, stands: {...table.roads.stands, rows: table.roads.stands.rows.filter(r => r[0] !== 'S4')}}};
  const bound = bindStands(decodeService(noAccess, identity), airport.stands);
  assert.equal(bound.hidden('bus-S4'), false);
  assert.equal(bound.hidden('bowser-S4'), false);
  assert.equal(bound.hidden('stairs-S4'), true);
  assert.equal(bound.hidden('bus-S5'), true);
  const withRoads = bindStands(decodeService(table, identity), airport.stands), without = bindStands(decodeService({...table, roads: undefined}, identity), airport.stands);
  assert.equal(withRoads.byId.get('S4').weight, without.byId.get('S4').weight + ROAD_RESERVE);
  assert.equal(withRoads.depots.length, 3);
  assert.equal(without.depots.length, 0);
  assert.equal(withRoads.depots.reduce((n, d) => n + d.weight, 0), DEPOT_PARKED.bus + DEPOT_PARKED.bowser + DEPOT_PARKED.catering);
});

test('the vehicles share three meshes: nine draw calls in all with the people, on desktop and phone, and the triangles drawn stay within the budget', () => {
  assert.equal(MAX_DRAW_CALLS, 9);
  const names = Object.values(TURNAROUND_GROUPS).flat();
  assert.deepEqual(new Set(names), new Set(['stairs', 'belt', 'catering', 'gpu', 'tug', 'cart', 'pushTug', 'followme', 'bus', 'bowser']));
  for (const group of Object.keys(TURNAROUND_GROUPS)) {
    const geometry = buildTurnaroundGroup(group), parts = TURNAROUND_GROUPS[group];
    assert.equal(geometry.getAttribute('aPartV').count, geometry.getAttribute('position').count);
    assert.deepEqual(geometry.userData.partTriangles, parts.map(name => { const g = buildTurnaroundPart(name); const n = g.userData.triangles; g.dispose(); return n; }));
    assert.equal(geometry.userData.triangles, geometry.userData.partTriangles.reduce((a, b) => a + b, 0));
    const ids = new Set(geometry.getAttribute('aPartV').array);
    assert.deepEqual([...ids].sort(), parts.map((_, i) => i));
    geometry.dispose();
  }
  for (const profile of [null, PHONE]) {
    const scene = new THREE.Scene();
    const layer = layerFor({scene, profile});
    const camera = cameraAt(150, 60, 40, [250, 0, 0]);
    let calls = 0, drawn = 0, processed = 0, instances = 0;
    runDay(layer, camera, 41000, 46000, 15, () => {
      const stats = layer.stats();
      calls = Math.max(calls, stats.drawCalls); drawn = Math.max(drawn, stats.triangles); processed = Math.max(processed, stats.processedTriangles);
      instances = Math.max(instances, stats.instances);
      assert.ok(stats.instances <= stats.cap, `${stats.instances} > ${stats.cap}`);
    });
    const meshes = scene.children.flatMap(g => g.children).filter(m => m.isInstancedMesh);
    assert.ok(meshes.length <= MAX_DRAW_CALLS, `${meshes.length} meshes`);
    assert.ok(calls <= MAX_DRAW_CALLS && calls >= 5, `${calls} draw calls`);
    assert.ok(processed >= drawn && processed <= 4 * drawn, `${processed} processed for ${drawn} drawn`);
    assert.ok(instances > 20);
    layer.dispose();
  }
});

test('people: one figure mesh, capped per profile, drawn only near the camera and counted in stats', () => {
  assert.equal(BUDGET.desktop.people, 256);
  assert.equal(BUDGET.phone.people, 96);
  assert.equal(budgetFor(null).people, 256);
  assert.equal(budgetFor(PHONE).people, 96);
  assert.equal(budgetFor({turnaroundPeople: 10}).people, 10);
  assert.ok(budgetFor(null).peopleRange > budgetFor(PHONE).peopleRange && budgetFor(PHONE).peopleRange === 300 && budgetFor(null).peopleRange === 450);
  const o = occupanciesOf(compiled, 'S3')[0], stop = standById('S3').stop;
  for (const profile of [null, PHONE]) {
    const scene = new THREE.Scene(), layer = layerFor({scene, profile});
    const near = cameraAt(stop[0] - 25, 6, stop[1] + 25, [stop[0], 1, stop[1]]);
    let drawn = 0, marshals = 0;
    runDay(layer, near, o.start - 60, o.start + 600, 1, () => {
      const st = layer.stats();
      assert.equal(st.peopleCap, budgetFor(profile).people);
      assert.ok(st.people <= st.peopleCap && st.drawCalls <= MAX_DRAW_CALLS);
      drawn = Math.max(drawn, st.people); marshals = Math.max(marshals, st.marshals);
    });
    assert.ok(drawn >= 3, `${drawn} figures drawn at the stand`);
    assert.ok(marshals >= 1, 'the marshal is drawn with a wand pose');
    const meshes = scene.children.flatMap(g => g.children).filter(m => m.isInstancedMesh);
    const people = meshes.find(m => m.geometry.getAttribute('aFig'));
    assert.ok(people && people.count === layer.stats().people && people.instanceMatrix.count <= budgetFor(profile).people);
    assert.ok(meshes.length <= MAX_DRAW_CALLS);
    // from far away: the same stand draws nobody and costs nothing
    const far = cameraAt(stop[0] - 700, 60, stop[1] + 700, [stop[0], 1, stop[1]]);
    runDay(layer, far, o.start + 600, o.start + 640, 1, () => assert.equal(layer.stats().people, 0));
    // paused clock: the same time again gives the same figures
    layer.frame(near, o.start + 300, false);
    const snap = () => Array.from(people.instanceMatrix.array.slice(0, 16 * layer.stats().people)).join();
    const a = snap();
    layer.frame(near, o.start + 300, false);
    assert.equal(snap(), a);
    layer.dispose();
  }
  const layer = layerFor({profile: {turnaroundPeople: 4}});
  const near = cameraAt(stop[0] - 25, 6, stop[1] + 25, [stop[0], 1, stop[1]]);
  runDay(layer, near, o.start + 100, o.start + 400, 5, () => assert.ok(layer.stats().people <= 4));
  layer.dispose();
});

test('people: stands entering people range are planned one a frame and the plans stay lazy beyond it', () => {
  const layer = layerFor(), ids = airport.stands.map(s => s.id);
  const sky = cameraAt(270, 120, -100, [270, 0, -100]);
  const ready = () => ids.filter(id => { const p = layer.inspect(id)?.plan; return p?.active && !planner.peoplePending(p); }).length;
  let before = 0, grew = 0;
  for (let t = 43500; t < 43500 + 60; t += 1) {
    layer.frame(sky, t, false);
    const now = ready();
    assert.ok(now - before <= 1, `${now - before} stands planned their people in one frame`);
    if (now > before) grew++;
    before = now;
  }
  assert.ok(grew >= 2, `${grew} stands got their people`);
  // Far away nothing is ever computed.
  const far = layerFor(), distant = cameraAt(270, 150, -900, [270, 0, -100]);   // 800 m away: planned for the equipment, beyond people range
  runDay(far, distant, 43500, 43560, 1);
  const plans = ids.map(id => far.inspect(id)?.plan).filter(p => p?.active);
  assert.ok(plans.length >= 2, `${plans.length} plans built at 800 m`);
  assert.ok(plans.every(p => planner.peoplePending(p)), 'and none computed its people');
  layer.dispose(); far.dispose();
});

test('people: on the practice aerodrome every marshal has 2 m of room and a clear line to the nose-wheel stop', () => {
  const polyDist = (p, poly) => {
    let best = Infinity;
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i], b = poly[(i + 1) % poly.length], dx = b[0] - a[0], dz = b[1] - a[1];
      const u = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dz) / (dx * dx + dz * dz)));
      best = Math.min(best, Math.hypot(p[0] - a[0] - u * dx, p[1] - a[1] - u * dz));
    }
    return best;
  };
  const inside = (p, poly) => { let c = false; for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) { const a = poly[i], b = poly[j]; if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0]) c = !c; } return c; };
  let checked = 0;
  const layer = layerFor();
  for (const stand of airport.stands) {
    const o = occupanciesOf(compiled, stand.id)[0];
    if (!o) continue;
    const eye = cameraAt(stand.stop[0] - 25, 6, stand.stop[1] + 25, [stand.stop[0], 1, stand.stop[1]]);
    runDay(layer, eye, o.start - 400, o.start - 1, 5);
    const plan = layer.inspect(stand.id)?.plan, m = plan && planner.ensurePeople(plan).marshal;
    if (!m) { if (plan?.active) assert.ok(plan.notes.some(n => /marshal/.test(n)) || !o.arrives, `${stand.id}: no marshal and no note`); continue; }
    const out = [], stop = [plan.frame.x, plan.frame.z];
    for (let t = m.from + 30; t <= plan.start; t += 1) {
      planner.sampleTurnaround(plan, t, out, null);
      for (const p of out) {
        if (!p.visible) continue;
        const fp = planner.vehicleFootprint(p.kind, p.x, p.z, p.heading, p.carts);
        assert.ok(!inside([m.x, m.z], fp) && polyDist([m.x, m.z], fp) >= 2 - 1e-6, `${stand.id}: ${p.kind} within 2 m of the marshal at ${t - plan.start}`);
        for (let k = 0; k <= 60; k++) assert.ok(!inside([m.x + (stop[0] - m.x) * k / 60, m.z + (stop[1] - m.z) * k / 60], fp), `${stand.id}: ${p.kind} on the line of sight at ${t - plan.start}`);
      }
    }
    checked++;
  }
  assert.ok(checked >= 3, `${checked} practice stands checked`);
  layer.dispose();
});

test('a trip vehicle is detailed or a far box by its own distance, and one on the road is sampled when its stand is out of view', () => {
  const layer = layerFor();
  const overview = cameraAt(150, 60, 40, [250, 0, 0]);
  const o = occupanciesOf(compiled, 'S3')[0];
  runDay(layer, overview, o.start - 300, o.start + 2, 1);
  const wait = layer.inspect('S3').plan.visits.filter(v => v.kind === 'bus')[0];
  const tripOf = () => [layer.inspect('S3').trip[wait.actor]].filter(h => h?.pool);
  // at the crossing, 400 m from its stand: the bus is near the camera, so it is a detailed bus
  const crossing = cameraAt(135, 7, 236, [98, 1, 208]);
  const t = 41916;
  assert.ok(t > wait.leaves && t < wait.returns);
  runDay(layer, crossing, t - 12, t, 1);
  assert.equal(layer.inspect('S3').sampledAt, t, 'sampled although S3 is behind the camera');
  assert.deepEqual(tripOf().map(h => !!h.farBox), [false], 'detailed');
  const handle = layer.inspect('S3').trip[wait.actor];
  runDay(layer, crossing, t + 0.5, t + 3, 0.5);
  assert.equal(layer.inspect('S3').trip[wait.actor], handle, 'the instance handle is reused, not reallocated');
  // from the hills the same bus is a far box
  const hills = cameraAt(135, 150, 700, [98, 1, 208]);
  runDay(layer, hills, t + 1, t + 3, 1);
  assert.deepEqual(tripOf().map(h => !!h.farBox), [true], 'far');
  assert.ok(layer.stats().pools.far > 0);
  layer.dispose();
});

test('the flight card names the fuelling and the catering of a turnaround', () => {
  const layer = layerFor();
  const labels = new Set();
  const camera = cameraAt(150, 60, 40, [250, 0, 0]);
  for (const id of ['S1', 'S3', 'S4']) {
    const o = occupanciesOf(compiled, id)[0];
    runDay(layer, camera, o.start - 300, o.start + 2, 1);
    for (let t = o.start; t < o.end; t += 20) {
      const label = layer.status(o.arrival, t);
      if (label) labels.add(label);
    }
  }
  assert.ok(labels.has('Fuelling') && labels.has('Catering'), [...labels].join(', '));
  layer.dispose();
});
