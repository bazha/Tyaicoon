import test from 'node:test';
import assert from 'node:assert/strict';
import {createTrafficState} from '../src/traffic-sim.js';
import {bodyOverlap} from '../src/traffic-collisions.js';
import {createFollowTransit} from '../src/transit-follow-traffic.js';
import {createTransitFollow,followIndex} from '../src/transit-follow.js';
import {serviceIndex} from '../src/transit-service.js';
import {busCrossings,busOffTracks,busTrackHold,insetOffTracks,onTracks,tracksTaken,trackCrossings,trackHold} from '../src/traffic-tracks.js';

// Fictional: a one-way street runs east through a node 12 m behind a tram track that crosses it from north to south.
const xy = (x, z) => [x / 111320, -z / 111132], date = '2026-12-04', TRACK = -14, START = 36000;
const lane = (id, from, to, s, e) => ({id, way: 1, from, to, coordinates: [xy(...s), xy(...e)], speedKph: 50, order: 0, direction: 'forward',
  highway: 'secondary', offsetM: 0});
const network = {version: 1, bbox: [-.01, -.01, .01, .01], lanes: [lane('west', 1, 2, [-300, 0], [0, 0]), lane('east', 2, 3, [0, 0], [300, 0])],
  movements: [{from: 'west', to: 'east', turn: 'through'}], crossings: [], turnRestrictions: [], platforms: [], controls: [], signalPlans: {}};
// The timetable's line is 1.75 m to the left of the tram. One tram south every 90 s, 400 m in 40 s.
const line = track => [[...xy(track + 1.75, -200), 0], [...xy(track + 1.75, 200), 400]];
const service = (mode, track = TRACK) => ({version: 1, date, stops: {n: ['North', ...xy(track, -200)], s: ['South', ...xy(track, 200)]}, routes: {}, shapes: {line: line(track)},
  patterns: [{shape: 'line', stops: ['n', 's'], matches: [[0, 0], [400, 0]]}],
  trips: Array.from({length: 9}, (_, i) => ['trip' + i, '1', mode, 'South', 0, [START - 60 + i * 90, START - 60 + i * 90, START - 20 + i * 90, START - 20 + i * 90]])});
const models = [{id: 'tram', mode: 'tram', length: 30, width: 2.4}, {id: 'bus', length: 12, width: 2.55}];

function simulate(mode, track) {
  const sim = createTrafficState(network, {weekly: Array.from({length: 7}, () => Array(24).fill(.75))}, date, null, null,
    {limits: {carBubble: true, transitFollow: true, carBubbleRadiusM: 360}});
  sim.attachService(service(mode, track), models);
  sim.setBubble(xy(0, 0));
  return sim;
}

test('only trams make tracks, and they lie where the tram runs', () => {
  const {net} = simulate('tram');
  assert.equal(trackCrossings(net, service('bus')), null);
  const {lanes, trams} = trackCrossings(net, service('tram'));
  assert.equal(trams.size, 9);
  const [span] = lanes.get(net.lanes.get('west'));
  assert.ok(Math.abs((span.from + span.to) / 2 - (300 + TRACK)) < .1, JSON.stringify(span));
  assert.ok(span.to - span.from > 2.4 && span.to - span.from < 4);
  assert.equal(lanes.has(net.lanes.get('east')), false);
});

// At 4 m from the node no car fits between the tracks and the junction: the first of the queue has to get its way through.
for (const at of [TRACK, -4]) test(`cars let the tram pass and do not stop on its tracks, ${-at} m before a junction`, () => {
  const sim = simulate('tram', at), {drivers, net} = sim, still = new Map();
  const [track] = net.project(xy(at, 0));
  let passed = 0, met = 0, stood = 0;
  drivers.seekTo(START);
  for (let t = .5; t <= 600; t += .5) {
    drivers.stepToward(START + t, Infinity);
    const trams = [...drivers.transitStates().values()].flatMap(state => state.footprints);
    for (const car of sim.carsAt(drivers.tick)) {
      const [x, z] = net.project(car.xy), before = still.get(car.id);
      if (before && before.x < track && x >= track) passed++;
      if (trams.some(body => bodyOverlap({x, z, dx: car.dx, dz: car.dz, length: car.length, width: car.width}, body, 0) > .1)) met++;
      if (before && x - before.x < .1 && onTracks(net.tracks, net.lanes.get(car.lane), car.m, car.length)) stood++;
      still.set(car.id, {x});
    }
  }
  assert.ok(passed > 40, `cars get through (${passed})`);
  assert.equal(met, 0);
  assert.equal(stood, 0);
});

const road = {id: 'a', length: 100, next: []}, tracks = {lanes: new Map([[road, [{from: 60, to: 63}]]]), trams: new Set()};
const hold = (car, rules = {}) => trackHold({id: 'car', lane: road, length: 4.6, speed: 5, ...car}, tracks, 0,
  {advance: null, rowsOn: () => [], standing: l => l.length - 3, lamp: () => null, open: () => true, arrival: () => Infinity, gap: 1.6, ...rules});

test('a car waits in front of the tracks for a tram, or while there is no room behind them', () => {
  assert.equal(hold({m: 50}), null);
  assert.equal(hold({m: 50}, {arrival: () => 2}), 60 - 1 - 2.3);
  assert.equal(hold({m: 50}, {arrival: () => 60}), null, 'there is time');
  const queue = m => ({rowsOn: () => [{id: 'other', m, length: 4.6, speed: 0}]});
  assert.equal(hold({m: 50}, queue(68)), 60 - 1 - 2.3);
  assert.equal(hold({m: 50}, queue(75)), null);
  assert.equal(hold({m: 60}, {arrival: () => 0}), null, 'on the tracks it goes on');
});

// Lanes of straight pieces through these points, `offsetM` to the right of them.
function roadThrough(id, points, offsetM = 0) {
  let at = 0;
  const parts = points.slice(1).map(([x, z], i) => {
    const [a, b] = points[i], length = Math.hypot(x - a, z - b), part = {x: a, z: b, dx: (x - a) / length, dz: (z - b) / length, length, at};
    at += length;
    return part;
  });
  return {id, parts, length: at, offsetM, next: [], privateTraffic: true};
}
const metres = ([lon, lat]) => [lon * 111320, -lat * 111132];
const crossed = roads => trackCrossings({project: metres, lanes: new Map(roads.map(r => [r.id, r]))}, service('tram'));

test('a car stays before its turn when it could only stand in the middle of it', () => {
  // The tracks leave room for a car on the short road, but its stop line is kept back to where the turn ends.
  const link = {id: 'link', length: 20, next: []}, from = {id: 'from', length: 50, next: []};
  const crossing = {lanes: new Map([[link, [{from: 10, to: 13}]]]), trams: new Set()};
  const wait = (line, rules = {}, m = 45) => trackHold({id: 'car', lane: from, m, length: 4.6, speed: 5, next: {lane: link}}, crossing, 0, {
    advance: car => ({...car, lane: link, m: 0, next: null}), rowsOn: () => [], standing: lane => lane === link ? line : 47,
    lamp: () => null, open: () => true, arrival: () => 2, gap: 1.6, ...rules});
  assert.equal(wait(6), 50 + 10 - 1 - 2.3);
  assert.equal(wait(1.5), 47);
  assert.equal(wait(1.5, {arrival: () => Infinity}), null);
  // It is let into the junction some way before it, when the tracks are still far off.
  assert.equal(wait(1.5, {}, 38), 47);
  assert.equal(wait(6, {}, 38), null);
});

test('a car goes to tracks with a light close behind them only if it makes it in time', () => {
  const far = {id: 'far', length: 6, next: []}, close = {id: 'close', length: 20, next: []}, from = {id: 'from', length: 50, next: []};
  const crossing = {lanes: new Map([[close, [{from: 10, to: 13}]]]), trams: new Set()};
  const wait = (at, exitLamp) => trackHold({id: 'car', length: 4.6, speed: 5, ...at}, crossing, 0, {
    advance: car => car.lane === from ? {...car, lane: close, m: 0, next: {lane: far}} : {...car, lane: far, m: 0, next: null},
    rowsOn: () => [], standing: lane => ({from: 47, close: 1.5, far: 3})[lane.id],
    lamp: () => null, exitLamp, open: () => true, arrival: () => Infinity, gap: 1.6});
  const before = {lane: from, m: 45, next: {lane: close}}, inTurn = {lane: close, m: 1.5, next: {lane: far}};
  const changing = (_, at) => at > 2 ? 'amber' : 'green';
  for (const free of [() => 'green', () => null]) for (const at of [before, inTurn]) assert.equal(wait(at, free), null);
  assert.equal(wait(before, () => 'red'), 47);
  assert.equal(wait(before, changing), 47);
  assert.equal(wait(inTurn, () => 'red'), 10 - 1 - 2.3);
  assert.equal(wait(inTurn, changing), null);        // it stands in everybody's way there
});

test('tracks are found where a lane bends right on them', () => {
  // On the outer side of the bend the two pieces of the lane lie apart, and the tracks run through the gap.
  const bend = roadThrough('bend', [[-60, 0], [TRACK - 1.5, 0], [30, 30]], -6);
  const spans = crossed([bend]).lanes.get(bend);
  assert.equal(spans?.length, 1);
  assert.ok(Math.abs((spans[0].from + spans[0].to) / 2 - (60 + TRACK - 1.5)) < 1, JSON.stringify(spans));
});

test('tracks right behind the end of a lane count, also for a car that turns along them', () => {
  const before = roadThrough('before', [[-60, 0], [TRACK - 1, 0]]), far = roadThrough('far', [[-60, 0], [TRACK - 4, 0]]);
  const {lanes} = crossed([before, far]);
  assert.ok(Math.abs((lanes.get(before)[0].from + lanes.get(before)[0].to) / 2 - (60 + TRACK)) < .1);
  assert.equal(lanes.has(far), false);
});

test('a car does not cross the tracks to wait on a short turn that lies on them', () => {
  const cross = roadThrough('cross', [[-60, 0], [TRACK + 1, 0]]), turn = roadThrough('turn', [[TRACK, 0], [TRACK, 11]]);
  const street = roadThrough('street', [[TRACK, 11], [TRACK, 200]]), side = roadThrough('side', [[TRACK + 1, 0], [TRACK + 12, 0]]);
  cross.next = [{lane: turn}, {lane: side}];
  turn.next = [{lane: street}];
  const found = crossed([cross, turn, street, side]);
  assert.deepEqual([...found.links.keys()].map(l => l.id), ['turn']);
  assert.equal(crossed([cross, {...turn, signal: {}}].map((road, _, [a, b]) => road === a ? {...a, next: [{lane: b}]} : b)).links.size, 0, 'at a light it waits');
  const way = [cross, turn, street], state = (k, rest) => ({...rest, lane: way[k], k, next: way[k + 1] && {lane: way[k + 1]}});
  const stopFor = other => trackHold(state(0, {id: 'car', m: 35, length: 4.6, speed: 5}), found, 0, {advance: s => state(s.k + 1, s),
    rowsOn: l => other && l === other.lane ? [{id: 'other', m: other.m, length: 4.6, speed: 0}] : [], standing: l => l.length - 3,
    lamp: () => null, open: () => true, arrival: (l, span) => l === other?.tram ? 0 : Infinity, gap: 1.6});
  const front = found.lanes.get(cross)[0].from - 1 - 2.3;
  assert.equal(stopFor(null), null);
  assert.equal(stopFor({lane: street, m: 5}), front, 'no room behind the turn');
  assert.equal(stopFor({lane: street, m: 20}), null);
  assert.equal(stopFor({tram: turn}), front, 'a tram on the turn');
});

test('a stop line close behind the tracks moves up only as far as a car needs', () => {
  const short = {length: 72}, zones = {lanes: new Map([[short, [{from: 60, to: 63}]]])};
  assert.equal(insetOffTracks(zones, short, 4.6, 7), 72 - (63 + .7 + 2.3));
  assert.equal(insetOffTracks(zones, short, 4.6, 4), 4, 'clear of them already');
  assert.equal(insetOffTracks(zones, short, 8.6, 7), 7, 'no room for a truck');
});

// ---- buses ----
// Buses run east along the same street in pairs, 14 s apart, and stop for 40 s with the first bus just clear of the
// tracks: behind it there is no room for the second.
const STOP = 300 + TRACK + 1.9 + 6.5, PAIR = 14;
const street = [[...xy(-300, -1.75), 0], [...xy(300, -1.75), 600]];
const busTimes = start => [start, start, start + STOP / 10, start + STOP / 10 + 40, start + STOP / 10 + 71, start + STOP / 10 + 71];
const withBuses = () => {
  const base = service('tram');
  return {...base, stops: {...base.stops, w: ['West', ...xy(-300, 0)], h: ['Halt', ...xy(STOP - 300, 0)], e: ['East', ...xy(300, 0)]},
    shapes: {...base.shapes, street}, patterns: [...base.patterns, {shape: 'street', stops: ['w', 'h', 'e'], matches: [[0, 0], [STOP, 0], [600, 0]]}],
    trips: [...base.trips, ...Array.from({length: 8}, (_, i) => ['bus' + i, '2', 'bus', 'East', 1, busTimes(START + 20 + Math.floor(i / 2) * 150 + i % 2 * PAIR)])]
      .sort((a, b) => a[5][0] - b[5][0])};
};

test('a bus does not stop on the tracks behind another bus', () => {
  const sim = createTrafficState(network, {weekly: Array.from({length: 7}, () => Array(24).fill(.1))}, date, null, null,
    {limits: {carBubble: true, transitFollow: true, carBubbleRadiusM: 360}});
  // The 12 m body for all: no longer bus has room at a stop this close to the tracks.
  sim.attachService(withBuses(), models.filter(m => m.id === 'bus'));
  sim.setBubble(xy(0, 0));
  const {drivers, net} = sim, [track] = net.project(xy(TRACK, 0)), last = new Map();
  let stood = 0, met = 0;
  const passed = new Set();
  drivers.seekTo(START);
  for (let t = .5; t <= 640; t += .5) {
    drivers.stepToward(START + t, Infinity);
    const states = [...drivers.transitStates().values()], trams = states.filter(s => s.trip[2] === 'tram').flatMap(s => s.footprints);
    for (const {trip, footprints: [body]} of states.filter(s => s.trip[2] === 'bus' && s.footprints.length)) {
      const before = last.get(trip[0]);
      if (before !== undefined && body.x - before < .02 && Math.abs(body.x - track) < body.length / 2 + 1.25) stood += .5;
      if (trams.some(tram => bodyOverlap(body, tram, 0) > .1)) met++;
      if (body.x - body.length / 2 > track + 2) passed.add(trip[0]);
      last.set(trip[0], body.x);
    }
  }
  assert.equal(passed.size, 8, 'every bus gets across');
  assert.equal(stood, 0, `${stood} s on the tracks`);
  assert.equal(met, 0);
});

test('a bus keeps off the tracks from the moment the map opens', () => {
  // The first bus stands long at the stop behind the tracks, and the timetable has the second one there as well.
  const base = withBuses(), data = {...base, trips: base.trips.filter(t => t[2] === 'tram' || t[0] === 'bus0' || t[0] === 'bus1')
    .map(t => t[2] === 'tram' ? t : [...t.slice(0, 5), t[5].map((s, i) => i < 3 ? s : s + 120)])};
  const {net} = simulate('tram'), spec = trip => models.find(m => m.id === trip[2]), track = net.project(xy(TRACK, 0))[0];
  for (let open = 30; open <= 200; open += 5) {
    const index = followIndex({...serviceIndex(data, null, []), body: spec}, {catchUpMs: 0});
    const transit = createFollowTransit(index, net, {laneSequences: {pathFor: () => null}}), last = new Map();
    for (let t = START + open; t < START + open + 60; t++) {
      transit.advance(t);
      for (const {trip, st} of transit.snapshot().values()) {
        if (trip[2] !== 'bus') continue;
        const x = net.project(st.xy)[0], before = last.get(trip[0]);
        assert.ok(before === undefined || x - before > .02 || Math.abs(x - track) > 6 + 1.25, `${trip[0]} stands at ${(x - track).toFixed(1)} m, ${open} + ${t - START - open} s`);
        last.set(trip[0], x);
      }
    }
  }
});

test('a bus that the timetable puts on the tracks starts in front of them', () => {
  const two = (from, to) => [{from: 60, to: 64}, {from: 75, to: 79}].filter(s => s.from < to && s.to > from);
  assert.equal(busOffTracks(50, 12, two), 50);
  assert.equal(busOffTracks(62, 12, two), 53);
  assert.equal(busOffTracks(80, 12, two), 53, 'between the two there is no room either');
  assert.equal(busOffTracks(86, 12, two), 86);
});

test('a bus takes the tracks it goes onto and those it cannot wait before', () => {
  const spans = [{from: 60, to: 64}, {from: 66, to: 70}, {from: 100, to: 104}], near = (from, to) => spans.filter(s => s.from < to && s.to > from);
  const taken = (from, to) => tracksTaken(from, to, 12, near).map(s => s.from);
  assert.deepEqual(taken(45, 50), [], 'still in front of them');
  assert.deepEqual(taken(50, 56), [60, 66]);
  assert.deepEqual(taken(68, 70), [60, 66]);
  assert.deepEqual(taken(76.5, 80), []);
  assert.deepEqual(tracksTaken(50, 56, 18, near).map(s => s.from), [60, 66], 'a long bus has room before the third');
});

test('a tram waits in front of a crossing while a bus is on it', () => {
  // A tram goes north past a crossing at 300 m, which a bus from another street holds for a while.
  const way = (x, z) => [[...xy(0, 0), 0], [...xy(x, z), 600]], stops = ['a', 'b'], matches = [[0, 0], [600, 0]];
  const times = [START, START, START + 60, START + 60];
  const data = {version: 1, date, routes: {}, shapes: {rails: way(0, -600), road: [[...xy(-900, -300), 0], [...xy(-300, -300), 600]]},
    stops: {a: ['a', ...xy(0, 0)], b: ['b', ...xy(0, -600)]}, patterns: [{shape: 'rails', stops, matches}, {shape: 'road', stops, matches}],
    trips: [['tram', '1', 'tram', 'End', 0, times], ['bus', '2', 'bus', 'End', 1, times]]};
  const index = {...serviceIndex(data, null, []), body: () => ({length: 30, width: 2.4})};
  const run = freeAt => {
    let now = START;
    const f = createTransitFollow(index, {catchUpMs: 0, tracksTaken: e => e.trip[0] === 'bus' && now < freeAt ? [['rails', 300, 2]] : []});
    const metres = [];
    for (; now <= START + 58; now++) { f.advance(now); metres.push(f.state(index.byId.get('tram'), now)?.meter ?? 0); }
    return metres;
  };
  const free = run(0), held = run(START + 45);
  assert.ok(free[44] > 330, `${free[44]}`);
  assert.ok(Math.abs(held[44] - (300 - 2 - 2 - 15)) < .01, `${held[44]}`);
  assert.ok(held[57] > held[44] + 50, 'it goes on when the bus has left');
});

test('a bus finds the tracks of its route, but not under a bridge', () => {
  const {net} = simulate('tram'), at = m => [...xy(m - 300, 0), 0];
  const route = level => busCrossings(net.tracks, net.project, {at, level, length: 600})(0, 600);
  const [span, ...rest] = route(() => true);
  assert.equal(rest.length, 0);
  assert.ok(Math.abs((span.from + span.to) / 2 - (300 + TRACK)) < .1, JSON.stringify(span));
  assert.equal(span.trams.get('line').length, 1);
  assert.ok(Math.abs(span.trams.get('line')[0] - 200) < .1);
  assert.deepEqual(route(() => false), []);
});

const spans = [{from: 60, to: 63, half: 1.5, trams: new Map([['line', [200]]])}];
const busHold = (bus, {bodies = [], trams = [], crossings = () => spans} = {}) => busTrackHold({metre: 50, length: 12, speed: 8, goal: 58, ...bus},
  {crossings, trams, gap: 2, poseAt: (m, length) => ({x: m, z: 0, dx: 1, dz: 0, length, width: 2.2}), obstacles: () => bodies});
const body = (x, speed, more) => ({x, z: 0, dx: 1, dz: 0, length: 12, width: 2.5, speed, ...more});

test('a bus waits for room behind the tracks and for a tram', () => {
  const stop = 60 - 1 - 6;
  assert.equal(busHold(), null);
  assert.equal(busHold({}, {bodies: [body(80, 0)]}), stop, 'a bus stands too near behind them');
  assert.equal(busHold({}, {bodies: [body(80, 8)]}), null, 'it drives on');
  assert.equal(busHold({}, {bodies: [body(84, 0)]}), null, 'there is room');
  assert.equal(busHold({metre: 56, goal: 64}, {bodies: [body(80, 0)]}), null, 'on the tracks it goes on');
  assert.equal(busHold({metre: 30, goal: 38}, {bodies: [body(80, 0)]}), null, 'still far away');
  const tram = more => ({trams: [{shape: 'line', metre: 150, length: 30, speed: 10, held: false, ...more}]});
  assert.equal(busHold({}, tram()), stop, 'a tram comes');
  assert.equal(busHold({}, tram({metre: 20})), null, 'it is far away');
  assert.equal(busHold({}, tram({metre: 217})), null, 'it is past');
  assert.equal(busHold({}, tram({metre: 200, speed: 0})), stop, 'it stands on the crossing');
  assert.equal(busHold({}, tram({metre: 175, speed: 0})), null, 'it stands at its stop');
  assert.equal(busHold({}, tram({metre: 175, speed: 0, held: true})), stop, 'it is about to go');
  assert.equal(busHold({}, tram({metre: 175, speed: .5})), stop, 'it has just set off');
  const two = [spans[0], {...spans[0], from: 70, to: 73}];
  assert.equal(busHold({}, {crossings: () => two, bodies: [body(90, 0)]}), stop, 'no room between two tracks');
  assert.equal(busHold({metre: 58, goal: 66}, {crossings: () => two, bodies: [body(90, 0)]}), null, 'on the first it goes on over the second');
});

test('a bus waits each time a tram trip comes by the same crossing', () => {
  // The tram goes south over the street, around the block and south over it again.
  const loop = [[1.75, -200, 0], [1.75, 200, 400], [101.75, 200, 500], [101.75, -200, 900], [1.75, -200, 1000], [1.75, 200, 1400]].map(([x, z, m]) => [...xy(x, z), m]);
  const {net} = simulate('tram'), trips = {...service('tram'), shapes: {line: loop}};
  const crossings = busCrossings(trackCrossings(net, trips), net.project, {at: m => [...xy(m - 61, 0), 0], level: () => true, length: 150});
  const tram = metre => busHold({}, {crossings, trams: [{shape: 'line', metre, length: 30, speed: 10, held: false}]});
  for (const metre of [150, 1150]) assert.ok(Math.abs(tram(metre) - 52.7) < .1, `${metre}: ${tram(metre)}`);
  for (const metre of [20, 230, 1000, 1230]) assert.equal(tram(metre), null, `${metre}: no tram is near`);
});

test('a tram looks for cars along its rails, not straight on past a bend', () => {
  // The rails run east and turn away to the north 6 m before the middle of the junction. The road goes straight on.
  const at = [[-100, 0], [-6, 0], [0, -2], [4, -7], [6, -13], [6, -100]], points = [];
  let metre = 0;
  at.forEach(([x, z], i) => {
    if (i) metre += Math.hypot(x - at[i - 1][0], z - at[i - 1][1]);
    points.push([...xy(x, z), metre]);
  });
  const base = service('tram'), data = {...base, shapes: {line: points}, trips: base.trips.slice(0, 1),
    patterns: [{shape: 'line', stops: ['n', 's'], matches: [[0, 0], [metre, 0]]}]};
  const {net} = simulate('tram'), index = followIndex({...serviceIndex(data, null, []), body: () => models[0]}, {catchUpMs: 0});
  const transit = createFollowTransit(index, net, {laneSequences: {pathFor: () => null}}), {options} = index.follow;
  options.side = 0;
  const car = (lane, m) => ({id: 'car', lane: net.lanes.get(lane), m, length: 4.6, width: 1.9, speed: 0, wait: 60});
  const held = car => {
    transit.attachCars(() => [car]);
    return Boolean(options.externalAhead({trip: data.trips[0], shape: points, metre: 90.5, length: 30}, START, 90));
  };
  assert.equal(held(car('west', 297)), true, 'on the rails in front of it');
  assert.equal(held(car('east', 8.6)), false, 'on the road straight on, right behind the bend');
});

test('a car behind the tracks does not stand in the way of those that come into the junction', () => {
  // The tracks cross the street 8 m before a junction where another street joins it. A car fits in between, but there
  // the others could not turn past it.
  const roads = {...network, lanes: [...network.lanes, {...lane('south', 4, 2, [0, 300], [0, 0]), way: 2}],
    movements: [...network.movements, {from: 'south', to: 'east', turn: 'right'}]};
  const sim = createTrafficState(roads, {weekly: Array.from({length: 7}, () => Array(24).fill(.9))}, date, null, null,
    {limits: {carBubble: true, transitFollow: true, carBubbleRadiusM: 360}});
  sim.attachService(service('tram', -8), models);
  sim.setBubble(xy(0, 0));
  const {drivers, net} = sim, west = net.lanes.get('west'), [span] = net.tracks.lanes.get(west), last = new Map(), passed = new Set();
  let stood = 0;
  drivers.seekTo(START);
  for (let t = .5; t <= 600; t += .5) {
    drivers.stepToward(START + t, Infinity);
    for (const car of sim.carsAt(drivers.tick)) {
      const before = last.get(car.id);
      if (car.lane === 'west' && before === car.m && car.m > (span.from + span.to) / 2) stood++;
      if (car.lane === 'east') passed.add(car.id);
      last.set(car.id, car.m);
    }
  }
  assert.equal(stood, 0);
  assert.ok(passed.size > 60, `cars get through (${passed.size})`);
});
