import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {packDisplayNetwork} from '../src/traffic-network.js';
import {createTrafficState} from '../src/traffic-sim.js';
import {accessRoads, createAccessDemand, siteHour} from '../src/traffic-access.js';
import {tripOptions} from '../src/traffic-demand.js';
import {trafficLanes, localTraffic, trafficClock} from '../src/road-flow.js';

// The same file and numbers as in tests/test_access_flow.py: the game and the city table spread a site alike.
const fixture = JSON.parse(readFileSync(new URL('../../tests/fixtures/access-shares.json', import.meta.url)));
const profile = {weekly: Array.from({length: 7}, () => Array(24).fill(.5))}, MONDAY = '2026-06-22', EIGHT = 8 * 3600;
const state = (raw = fixture.network, ...rest) => createTrafficState(structuredClone(raw), profile, MONDAY, ...rest);
const packedFlow = sim => { let packed = null; sim.accessFlow(value => { packed = value; }); return packed; };
const sites = fixture.network.accessSites, rate = id => siteHour(sites.sites.find(s => s.id === id), sites.defaults.patterns, 0, 8);
const project = ([x, y]) => [(x - 10) * 111320, -y * 111132];
// Way 7, a two-way drive in two pieces, as a scene feature with one lane for both directions.
const lanesOf = way => fixture.network.lanes.filter(l => l.way === way && l.direction === 'forward');
const road = (way, properties = {}) => ({id: `osm-way-${way}-road-0`, properties: {kind: 'road', highway: 'service', motorDirections: [true, true], ...properties},
  geometry: {type: 'LineString', coordinates: [lanesOf(way)[0].coordinates[0], ...lanesOf(way).map(l => l.coordinates[1])]}});

test('each lane has the part of its site that drives there', () => {
  const {net} = state(), demand = createAccessDemand(net);
  for (const [id, [arrivals, departures]] of Object.entries(fixture.shares)) {
    const lane = net.lanes.get(id), {arrivals: a, departures: d} = demand.flow(lane, EIGHT), all = rate(lane.site);
    assert.ok(Math.abs(a - all.arrivals * arrivals) < 1e-4 && Math.abs(d - all.departures * departures) < 1e-4, id);
  }
});

test('the estimated flow gets the roads of a site by way and direction', () => {
  const access = accessRoads(packedFlow(state()));
  const inward = access('osm-way-2-road-0', 0), outward = access('osm-way-2-road-0', 1), fork = rate('fork');
  // Way 2: 50 m with all cars of the site, then 64 m with half of them.
  const [a, b] = lanesOf(2).map(l => l.lengthM), part = (a + b / 2) / (a + b);
  assert.ok(Math.abs(inward.flow(EIGHT) - fork.arrivals * part) < .5);
  assert.equal(outward.flow(EIGHT), 0);  // nobody leaves at eight here
  assert.ok(outward.flow(17 * 3600) > 0);
  assert.equal(inward.flow(5 * 86400 + EIGHT), 0);  // Saturday
  assert.equal(access('osm-way-1-road-0', 0), null);
  assert.equal(access('osm-way-99-road-0', 0), null);
  const plain = structuredClone(fixture.network);
  delete plain.accessSites;
  assert.equal(packedFlow(state(plain)), null);
});

test('a phone gets the same roads from the worker', () => {
  const full = state(), packed = {...packDisplayNetwork(full.net), access: packedFlow(full)};
  const phone = createTrafficState(structuredClone(packed), profile, MONDAY, {postMessage() {}}, null,
    {limits: {mobileLanes: true}, junctions: {version: 2}});
  assert.deepEqual(packedFlow(phone), packedFlow(full));
});

test('beside a worker the roads come from it, asked for once', () => {
  const asked = [], got = [], worker = {postMessage: m => asked.push(m)}, sim = state(fixture.network, worker);
  sim.accessFlow(v => got.push(v)); sim.accessFlow(v => got.push(v));
  assert.deepEqual([asked, got], [[{type: 'access'}], []]);
  const access = packedFlow(state());
  worker.onmessage({data: {type: 'access', access}});
  assert.deepEqual(got, [access, access]);
  assert.equal(packedFlow(sim), access);
});

test('the cars of an access road are its flow, and hold flow divided by speed', () => {
  const access = accessRoads(packedFlow(state())), clock = trafficClock(profile, MONDAY);
  const paths = trafficLanes([road(7)], project, undefined, null, undefined, access);
  const way = paths.find(p => !p.key.endsWith('/1')), wanted = access('osm-way-7-road-0', 0).flow(EIGHT);
  assert.equal(paths.length, 2);
  // Average many Mondays: a drive holds a car for seconds only.
  const seen = new Set();
  let cars = 0, samples = 0;
  for (let week = 0; week < 60; week++) {
    const history = {};
    for (let t = 0; t < 3600; t += 5) {
      const at = clock(week * 604800 + EIGHT + t);
      for (const c of localTraffic([way], at, 100, -50, 500, Infinity, {history})) { cars++; seen.add(week + c.id); }
      samples++;
    }
  }
  assert.ok(Math.abs(seen.size / 60 / wanted - 1) < .06, `${seen.size / 60} of ${wanted} cars an hour`);
  const held = cars / samples, expected = wanted * way.length / 1000 / 20;
  assert.ok(Math.abs(held / expected - 1) < .15, `${held} cars held, expected ${expected}`);
});

test('a road without a site keeps the rate of its class', () => {
  const access = accessRoads(packedFlow(state())), other = [{...road(7), id: 'osm-way-99-road-0'}, {...road(1), properties: {...road(1).properties, highway: 'secondary'}}];
  assert.deepEqual(trafficLanes(other, project, undefined, null, undefined, access), trafficLanes(other, project));
});

test('a lane that leads only to a site holds the cars of the site, and others pass it by', () => {
  const raw = structuredClone(fixture.network), [a, b] = [raw.lanes.find(l => l.id === 's12'), raw.lanes.find(l => l.id === 's23')];
  // The street goes on at both ends of the map.
  for (const [id, from, to, x] of [['s56', 5, 20, 10.005], ['s20', 2, 21, 9.997]]) {
    const near = raw.lanes.find(l => l.id === (from === 5 ? 's45' : 's32'));
    raw.lanes.push({...near, id, from, to, coordinates: [near.coordinates[1], [x, 0]]});
    raw.movements.push({from: near.id, to: id, turn: 'through'});
  }
  // A turning lane beside s12 that a rule sends into the drive of site `fork` only.
  raw.lanes.push({...a, id: 'turning', order: 1}, {...a, id: 's01', from: 0, to: 1, coordinates: [[9.9985, 0], a.coordinates[0]]});
  raw.movements = raw.movements.filter(m => m.from !== 's12' || m.to === b.id);
  raw.movements.push({from: 's01', to: 's12', turn: 'through'}, {from: 's01', to: 'turning', turn: 'through'}, {from: 'turning', to: 'fork2-6', turn: 'left'});
  const {net} = state(raw), demand = createAccessDemand(net), lane = id => net.lanes.get(id);
  assert.deepEqual([...net.lanes.values()].filter(l => l.siteOnly).map(l => l.id), ['turning']);
  const all = rate('fork').arrivals;  // from two streets: the other direction of way 1 leads in as well
  assert.equal(demand.flow(lane('turning'), EIGHT).arrivals, all / 2);
  const options = car => tripOptions(car, lane('s01'), lane('s01').next, .5, true).map(m => m.lane.id);
  assert.deepEqual(options({travel: 0, tripMetres: 500}), ['s12']);
  assert.deepEqual(options({travel: 0, tripMetres: 500, turnIn: {site: demand.sites.get('fork'), leadsIn: demand.leadsIn}}), ['turning']);
});

test('a lane open at the edge lets in only the cars of the site it leads to', () => {
  // The street is open at both ends; a lane beside it may only turn into `fork`, and has nothing before it.
  const network = () => {
    const raw = structuredClone(fixture.network), get = id => raw.lanes.find(l => l.id === id);
    raw.lanes.push({...get('s12'), id: 'turning', order: 1, offsetM: 3.5}, {...get('s45'), id: 's56', from: 5, to: 22, coordinates: [get('s45').coordinates[1], [10.005, 0]]});
    raw.movements = raw.movements.filter(m => m.from !== 's12' || m.to === 's23');
    raw.movements.push({from: 'turning', to: 'fork2-6', turn: 'left'}, {from: 's45', to: 's56', turn: 'through'});
    return raw;
  };
  const from = (raw, limits, start, seconds) => {
    const sim = state(raw, null, null, {limits}), {drivers} = sim, at = new Map(), turned = new Set();
    sim.attachService({version: 1, date: MONDAY, trips: [], stops: {}, shapes: {}, patterns: []}, []);
    if (limits.carBubble) sim.setBubble([9.9995, 0]);
    drivers.seekTo(start);
    for (let t = start + .5; t <= start + seconds; t += .5) {
      drivers.stepToward(t, Infinity);
      for (const c of sim.carsAt(drivers.tick)) { if (at.get(c.id) === 'turning' && c.lane === 'fork2-6') turned.add(c.id); at.set(c.id, c.lane); }
    }
    return {turned: turned.size, ...drivers.bubbleStats.access};
  };
  const bubble = {carBubble: true, transitFollow: true, carBubbleRadiusM: 600};
  // The same lane at the edge of the camera bubble: the street before it is outside.
  const further = network(), first = further.lanes.find(l => l.id === 's12'), x = 9.99;
  further.lanes.push({...first, id: 'before', from: 30, to: 1, coordinates: [[x, 0], first.coordinates[0]], lengthM: 1113});
  further.movements.push({from: 'before', to: 's12', turn: 'through'}, {from: 'before', to: 'turning', turn: 'through'});
  for (const [name, raw, limits] of [['network', network(), {}], ['network in a bubble', network(), bubble], ['bubble', further, bubble]]) {
    const night = from(raw, limits, 23 * 3600, 3600);
    assert.deepEqual([night.arrivalsDue, night.arrived, night.turned], [0, 0, 0], name + ', nobody expected');
    const day = from(raw, limits, EIGHT, 1200);
    assert.ok(day.turned > 0 && day.arrived <= day.arrivalsDue + 3, `${name}: ${JSON.stringify(day)}`);
  }
});

test('a bus lane takes no share of the cars of an access road', () => {
  const at = EIGHT, cars = (access, properties) => trafficLanes([road(4, properties)], project, undefined, null, undefined, access)
    .reduce((sum, p) => sum + p.flow(at), 0);
  const access = accessRoads(packedFlow(state())), whole = access('osm-way-4-road-0', 0).flow(at), oneWay = {motorDirections: [true, false]};
  for (const properties of [{lanes: 1}, {lanes: 2}, {lanes: 2, transitLanes: [1]}, {lanes: 3, transitLanes: [0]}])
    assert.ok(Math.abs(cars(access, {...oneWay, ...properties}) - whole) < 1e-9, JSON.stringify(properties));
  // In the lane network the bus lane can be the first of the road, with two for cars beside it.
  const raw = structuredClone(fixture.network), extra = [];
  for (const l of raw.lanes.filter(l => l.way === 4)) { extra.push({...l, id: l.id + 'b', order: 2}, {...l, id: l.id + 't', transit: true}); l.order = 1; }
  raw.lanes.push(...extra);
  const twin = id => [id, id + 'b'], loop = id => raw.lanes.some(l => l.way === 4 && l.id === id);
  raw.movements = raw.movements.flatMap(m => (loop(m.from) ? twin(m.from) : [m.from]).flatMap((a, i) => (loop(m.to) ? twin(m.to) : [m.to])
    .filter((b, j) => !loop(m.from) || !loop(m.to) || i === j).map(b => ({...m, from: a, to: b}))));
  assert.ok(Math.abs(accessRoads(packedFlow(state(raw)))('osm-way-4-road-0', 0).flow(at) - whole) < 1e-6);
});
