import test from 'node:test';
import assert from 'node:assert/strict';
import {createTrafficState} from '../src/traffic-sim.js';
import {buildNetwork} from '../src/traffic-network.js';
import {prepareTripRoutes, tripOptions} from '../src/traffic-demand.js';
import {createAccessDemand, eventTimes, siteHour} from '../src/traffic-access.js';

// A fictional one-way street, 600 m, with a garage and a hotel forecourt on its right, in metres (x east, z south).
// The garage is a drive with a dead end. The forecourt is a loop: in at one end, out at the other, with no dead end.
const xy = (x, z) => [x / 111320, -z / 111132], date = '2026-12-04';  // a Friday
const flat = Array(24).fill(100 / 24), patterns = {
  even: {arrivals: flat, departures: flat, week: [1, 1, 1]},
  morning: {arrivals: flat.map((_, h) => h === 8 ? 100 : 0), departures: flat.map((_, h) => h === 17 ? 100 : 0), week: [1.4, 0, 0],
    weekend: {arrivals: flat, departures: flat}},
};
const lane = (id, way, from, to, s, e, role, site) => ({id, way, from, to, coordinates: [xy(...s), xy(...e)], speedKph: role ? 20 : 50,
  order: 0, direction: 'forward', offsetM: role ? 1.4 : 0, highway: role ? 'service' : 'secondary', trafficRole: role ?? 'through', ...(site && {site})});
function quarter(garage, hotel, {sites = true} = {}) {
  const access = 'local-access';
  const lanes = [
    lane('street-1', 1, 1, 2, [-300, 0], [-100, 0]), lane('street-2', 1, 2, 3, [-100, 0], [100, 0]),
    lane('street-3', 1, 3, 4, [100, 0], [160, 0]), lane('street-4', 1, 4, 5, [160, 0], [300, 0]),
    lane('garage-in', 2, 2, 6, [-100, 0], [-100, 60], access, 'garage'), lane('garage-out', 2, 6, 2, [-100, 60], [-100, 0], access, 'garage'),
    lane('hotel-in', 3, 3, 7, [100, 0], [110, 30], access, 'hotel'), lane('hotel-door', 3, 7, 8, [110, 30], [150, 30], access, 'hotel'),
    lane('hotel-out', 3, 8, 4, [150, 30], [160, 0], access, 'hotel'),
  ];
  const movements = [['street-1', 'street-2', 'through'], ['street-1', 'garage-in', 'right'], ['garage-out', 'street-2', 'right'],
    ['street-2', 'street-3', 'through'], ['street-2', 'hotel-in', 'right'], ['hotel-in', 'hotel-door', 'left'], ['hotel-door', 'hotel-out', 'left'],
    ['street-3', 'street-4', 'through'], ['hotel-out', 'street-4', 'right']].map(([from, to, turn]) => ({from, to, turn}));
  const site = (id, arrivalsByUse) => ({id, ways: [], gates: [], arrivalsByUse});
  return {version: 1, bbox: [-.01, -.01, .01, .01], lanes, movements, crossings: [], turnRestrictions: [], platforms: [], controls: [], signalPlans: {},
    ...(sites && {accessSites: {version: 1, sites: [site('garage', garage), site('hotel', hotel)], defaults: {patterns}}})};
}
const profile = {weekly: Array.from({length: 7}, () => Array(24).fill(.5))};
function simulate(raw, limits = {}, demand = profile) {
  const sim = createTrafficState(raw, demand, date, null, null, {limits: {carBubble: true, transitFollow: true, carBubbleRadiusM: 360, ...limits}});
  sim.attachService({version: 1, date, trips: [], stops: {}, shapes: {}, patterns: []}, []);
  sim.setBubble(xy(0, 0));
  return sim;
}
// The cars that drive from the street into each site and out again, between `start` and `minutes` later.
function watch(sim, start, minutes) {
  const {drivers} = sim, was = new Map(), result = {in: {}, out: {}, most: 0, deepest: 0, log: []};
  drivers.seekTo(start);
  for (let t = start + .5; t <= start + minutes * 60; t += .5) {
    drivers.stepToward(t);
    const cars = sim.carsAt(t);
    result.most = Math.max(result.most, cars.length);
    for (const c of cars) {
      const from = was.get(c.id);
      if (c.lane === 'garage-in') result.deepest = Math.max(result.deepest, c.m);
      if (from === c.lane) continue;
      was.set(c.id, c.lane);
      if (!from) continue;
      const [a, b] = [from, c.lane].map(id => id.split('-')[0]);
      if (a === 'street' && b !== 'street') { result.in[b] = (result.in[b] ?? 0) + 1; result.log.push([t, c.id, c.lane]); }
      if (a !== 'street' && b === 'street') { result.out[a] = (result.out[a] ?? 0) + 1; result.log.push([t, c.id, c.lane]); }
    }
  }
  return {...result, access: drivers.bubbleStats.access, cars: sim.carsAt(drivers.tick)};
}
const NINE = 9 * 3600;

test('the times of an hour are stable, in order and apart, and add up to the rate', () => {
  assert.deepEqual(eventTimes(7.4, 'a'), eventTimes(7.4, 'a'));
  assert.notDeepEqual(eventTimes(7, 'a'), eventTimes(7, 'b'));
  for (const rate of [.3, 12, 200, 1500]) {
    let total = 0;
    for (let i = 0; i < 2000; i++) {
      const times = eventTimes(rate, 'hour/' + i);
      total += times.length;
      const gap = Math.min(5, 3600 / times.length) - 1e-6;
      assert.ok(times.every((t, k) => t >= 0 && t < 3600 && (!k || t - times[k - 1] >= gap)));
    }
    assert.ok(Math.abs(total / 2000 - rate) < .05, `${rate}: ${total / 2000}`);
  }
  assert.deepEqual(eventTimes(0, 'a'), []);
});

test('a site follows the hours and days of its uses, as the harness counts them', () => {
  const site = {arrivalsByUse: {even: 48, morning: 10}};
  assert.deepEqual(siteHour(site, patterns, 0, 8), {arrivals: 2 + 14, departures: 2});
  assert.deepEqual(siteHour(site, patterns, 4, 17), {arrivals: 2, departures: 2 + 14});
  assert.deepEqual(siteHour(site, patterns, 5, 8), {arrivals: 2, departures: 2});
});

test('each lane of a site carries its part of the flow, also where the site is a loop', () => {
  const net = buildNetwork(quarter({even: 240}, {even: 480}), profile, date);
  prepareTripRoutes(net);
  const access = createAccessDemand(net), flow = id => access.flow(net.lanes.get(id), NINE);
  const near = (a, arrivals, departures) => { assert.ok(Math.abs(a.arrivals - arrivals) < 1e-9 && Math.abs(a.departures - departures) < 1e-9, JSON.stringify(a)); };
  near(flow('garage-in'), 10, 0);
  near(flow('garage-out'), 0, 10);
  near(flow('hotel-in'), 20, 20);  // the only end of a one-way loop is where cars enter, so they leave through all of it
  near(flow('hotel-out'), 20, 20);
  assert.deepEqual(access.sites.get('hotel').entries.map(e => [e.from.id, e.lane.id]), [['street-2', 'hotel-in']]);
});

test('cars come to a site and leave it as often as it asks for', () => {
  const run = watch(simulate(quarter({even: 24 * 60}, {even: 24 * 30})), NINE, 60);
  const {access} = run;
  assert.ok(Math.abs(run.in.garage - 60) <= 3, `into the garage: ${run.in.garage}`);
  assert.ok(Math.abs(run.out.garage - 60) <= 3, `out of the garage: ${run.out.garage}`);
  assert.ok(Math.abs(run.in.hotel - 30) <= 3 && Math.abs(run.out.hotel - 30) <= 3, JSON.stringify([run.in, run.out]));
  assert.equal(access.arrivalsDue, 90);
  assert.equal(access.departuresDue, 90);
  assert.ok(access.arrivalsDropped + access.departuresDropped <= 3, JSON.stringify(access));
  assert.ok(run.deepest > 55 && run.deepest < 59, `an arrival stops inside, before the end (${run.deepest} m)`);
  assert.ok(!run.cars.some(c => c.lane === 'garage-in' && c.speed < .1 && c.m < 50), 'and nobody is left standing there');
});

// Both sites open off the junction at the end of street-2: the garage to the left, the hotel to the right. The left turn
// is forbidden for cars from street-2.
test('an arrival behind a forbidden turn does not keep a car from a legal one', () => {
  const raw = quarter({even: 24 * 240}, {even: 24 * 120});
  raw.lanes.find(l => l.id === 'street-2').way = 10;
  const garage = raw.lanes.find(l => l.id === 'garage-in');
  garage.from = 3;
  garage.coordinates = [xy(100, 0), xy(100, -60)];
  raw.lanes = raw.lanes.filter(l => l.id !== 'garage-out');
  raw.movements = raw.movements.filter(m => m.from !== 'garage-out');
  Object.assign(raw.movements.find(m => m.to === 'garage-in'), {from: 'street-2', turn: 'left'});
  raw.turnRestrictions = [{id: 1, ways: [1, 10, 2], rule: 'no_left_turn'}];
  const run = watch(simulate(raw), NINE, 60);
  assert.equal(run.in.garage, undefined, 'nobody makes the forbidden turn');
  assert.ok(run.in.hotel >= 118, `every arrival of the hotel turns in, but for one on its way at the end (${run.in.hotel} of 120)`);
  assert.ok(run.access.arrivalsDropped > 200, 'the arrivals of the garage wait and are dropped');
});

test('nobody turns into a site that expects nobody', () => {
  const run = watch(simulate(quarter({morning: 500}, {})), NINE + 600, 30);  // its arrivals were at eight
  assert.deepEqual([run.in, run.out], [{}, {}]);
  assert.ok(run.most > 3, 'while the street has its cars');
  assert.ok(watch(simulate(quarter({morning: 500}, {})), 8 * 3600, 10).in.garage > 30, 'and every car of the street turned in at eight');
});

test('the same clock gives the same cars, and going back repeats them', () => {
  const raw = quarter({even: 24 * 60}, {even: 24 * 30}), first = simulate(raw), one = watch(first, NINE, 10);
  assert.deepEqual(watch(simulate(raw), NINE, 10).log, one.log);
  const again = watch(first, NINE + 300, 5), departures = log => log.filter(r => r[1].includes('/departures/')).map(r => r[1]);
  assert.ok(departures(again.log).length > 3);
  assert.deepEqual(departures(one.log).filter(id => departures(again.log).includes(id)).length, departures(again.log).length);
});

test('an arrival that no car takes in time is dropped', () => {
  const quiet = {weekly: Array.from({length: 7}, () => Array(24).fill(0))};
  const {in: into, access} = watch(simulate(quarter({even: 24 * 120}, {}), {}, quiet), NINE, 30);
  assert.ok((into.garage ?? 0) < 20, `hardly a car passes (${into.garage})`);
  assert.ok(access.arrivalsDropped > 30, JSON.stringify(access));
  assert.equal(access.turnedIn, into.garage ?? 0);
});

test('the device limit on cars holds, and departures wait for room', () => {
  const run = watch(simulate(quarter({even: 24 * 600}, {}), {cars: 6}), NINE, 20);
  assert.ok(run.most <= 6, `${run.most} cars`);
  assert.ok(run.access.departuresDropped > 0, JSON.stringify(run.access));
});

test('a network without sites keeps the rates of its road classes', () => {
  const net = buildNetwork(quarter({}, {}, {sites: false}), profile, date);
  prepareTripRoutes(net);
  assert.equal(createAccessDemand(net), null);
  assert.equal(simulate(quarter({}, {}, {sites: false})).drivers.bubbleStats.access, null);
});

test('a car further up the streets takes an arrival and drives there', () => {
  // Everyone leaves the street with the garage at the junction before it, 200 m earlier.
  const raw = quarter({even: 24 * 120}, {});
  raw.lanes.push(lane('street-0', 1, 0, 1, [-600, 0], [-300, 0]), lane('away', 9, 1, 20, [-300, 0], [-300, -300]));
  raw.movements.push({from: 'street-0', to: 'away', turn: 'right'}, {from: 'street-0', to: 'street-1', turn: 'through'});
  const net = buildNetwork(raw, profile, date);
  prepareTripRoutes(net);
  const access = createAccessDemand(net), at = id => net.lanes.get(id);
  const driver = (id, m) => ({id: 'car-' + m, lane: at(id), m, length: 4.6, speed: 8, next: at(id).next[0]});
  const near = driver('street-0', 250), far = driver('street-0', 100), gone = driver('away', 20), legal = car => car.lane.next;
  access.due(NINE, NINE + 40);
  access.turnIn([far, gone, near], legal);
  assert.equal(near.turnIn?.site.id, 'garage');
  assert.equal(near.next.lane, at('street-1'), 'it no longer turns away');
  assert.ok(!gone.turnIn);
  // It keeps to the way there, and gives the arrival back when it cannot.
  assert.deepEqual(tripOptions(near, at('street-1'), at('street-1').next, .5, true).map(m => m.lane.id), ['garage-in']);
  near.next = {lane: at('away')};
  access.turnIn([near], () => []);
  assert.equal(near.turnIn, null);
  assert.ok(access.snapshot().arrivals.length > 0);
});

test('a car leaves a site whose inner end is too short for it', () => {
  const raw = quarter({even: 24 * 60}, {});
  raw.lanes.push(lane('garage-door', 2, 30, 6, [-100, 62], [-100, 60], 'local-access', 'garage'));
  raw.movements.push({from: 'garage-door', to: 'garage-out', turn: 'through'});
  const {out, access} = watch(simulate(raw), NINE, 30);
  assert.equal(access.departuresDropped, 0, JSON.stringify(access));
  assert.ok(out.garage >= 27, `${out.garage} of 30`);
});

test('a car takes an arrival within 500 m, however long its lane is', () => {
  // The street before the junction is 1500 m long, and the entrance is 200 m behind the junction.
  const raw = quarter({even: 24 * 120}, {});
  raw.bbox[0] = -.02;
  raw.lanes.push(lane('street-0', 1, 0, 1, [-1800, 0], [-300, 0]), lane('away', 9, 1, 20, [-300, 0], [-300, -300]));
  raw.movements.push({from: 'street-0', to: 'away', turn: 'right'}, {from: 'street-0', to: 'street-1', turn: 'through'});
  const net = buildNetwork(raw, profile, date), at = id => net.lanes.get(id);
  prepareTripRoutes(net);
  const offer = metres => {
    const access = createAccessDemand(net), street = at('street-0');
    const car = {id: 'car', lane: street, m: street.length + 200 - metres, length: 4.6, speed: 8, next: street.next[0]};
    access.due(NINE, NINE + 40);
    access.turnIn([car], c => c.lane.next);
    return [car.turnIn?.site.id, car.next.lane.id];
  };
  assert.deepEqual(offer(1600), [undefined, 'away'], 'too far: it keeps to its own way');
  assert.deepEqual(offer(520), [undefined, 'away']);
  assert.deepEqual(offer(480), ['garage', 'street-1']);
  assert.deepEqual(offer(400), ['garage', 'street-1']);
});
