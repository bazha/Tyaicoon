// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import {ACCESS_SPEED_MPS, LANE_OFFSET_M, PLACE_PENALTY_M, ROAD_SPEED_MPS, createApronRoads} from '../src/apron-roads.js';

// A fictional apron far from the origin. x east, z south. Nodes:
//   0 -- 1 -- 2        a mapped road east along z = 500 (0 -> 2: 200 m)
//        |    |
//        3 -- 4        1 -> 3 and 2 -> 4 run south, 3 -> 4 east again (a second way of the same length from 1 to 2 is 1-3-4-2)
//        5             an island: no edge reaches it
//   6 -- 1             an access edge from the stand head 6 to node 1
const X0 = 8000, Z0 = 3000;
const P = (x, z) => [X0 + x, Z0 + z];
const nodes = [P(0, 0), P(100, 0), P(200, 0), P(100, 100), P(200, 100), P(500, 500), P(100, -40)];
const edge = (a, b, extra = {}) => ({a, b, kind: 'mapped', oneway: 0, crossing: 0, ...extra});

function fixture(extra = {}) {
  return createApronRoads({
    nodes,
    edges: [edge(0, 1), edge(1, 2), edge(1, 3), edge(2, 4), edge(3, 4), edge(6, 1, {kind: 'access'})],
    access: new Map([['s1', 6]]),
    depots: {bus: [{node: 0, x: nodes[0][0], z: nodes[0][1], heading: 90}], bowser: [], catering: [{node: 5, x: nodes[5][0], z: nodes[5][1], heading: 0}]},
    ...extra
  });
}
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

test('a route follows the shortest road, never longer than the graph says', () => {
  const roads = fixture(), r = roads.route(0, 2);
  assert.ok(r && r.points.length >= 2);
  // 0 -> 1 -> 2 is 200 m of centre line; the lane line differs by the corner-free offset only.
  assert.ok(Math.abs(r.length - 200) < 0.5, `length ${r.length}`);
  assert.deepEqual(r.crossings, []);
  assert.equal(r.points.length, r.lim.length);
  assert.equal(r.points.length, r.cum.length);
  assert.ok(Math.abs(r.cum.at(-1) - r.length) < 1e-9);
  // Through the corner: 0 -> 1 -> 3 turns right (south) at node 1, the lane line is rounded and a little shorter than the sum of the edges.
  const bend = roads.route(0, 3);
  assert.ok(bend.length > 190 && bend.length < 200, `bend ${bend.length}`);
});

test('equal costs break ties deterministically (the lower node index wins)', () => {
  // 1 -> 4: via 2 (100 + 100 m) or via 3 (100 + 100 m). The lower intermediate node, 2, is settled first and keeps the tie.
  const a = fixture().route(1, 4), b = fixture().route(1, 4);
  assert.deepEqual(a.points, b.points);
  assert.ok(a.points.some(p => Math.abs(p[1] - (Z0 + LANE_OFFSET_M)) < 1e-6 && p[0] > X0 + 150), 'it runs east along z = 0 first (via node 2)');
  assert.ok(!a.points.some(p => Math.abs(p[0] - (X0 + 100 - LANE_OFFSET_M)) < 1e-6 && p[1] > Z0 + 40), 'and not south through node 3');
});

test('one-way edges are used in their direction only', () => {
  const roads = createApronRoads({nodes, edges: [edge(0, 1, {oneway: 1}), edge(1, 2), edge(0, 3), edge(3, 1)]});
  const forward = roads.route(0, 1), back = roads.route(1, 0);
  assert.ok(Math.abs(forward.length - 100) < 0.5, 'against nothing: the direct one-way edge');
  assert.ok(back.length > 150, `the way back goes around through node 3, ${back.length}`);
  const closed = createApronRoads({nodes, edges: [edge(0, 1, {oneway: 1})]});
  assert.ok(closed.route(0, 1));
  assert.equal(closed.route(1, 0), null, 'no way against a one-way edge');
});

test('a vehicle keeps to the right of the edge, and opposite directions use opposite lanes', () => {
  const roads = fixture();
  const east = roads.route(0, 2), west = roads.route(2, 0);
  // Heading east, right is south (+z): the lane lies LANE_OFFSET_M south of the centre line z = Z0.
  for (const p of east.points) assert.ok(Math.abs(p[1] - (Z0 + LANE_OFFSET_M)) < 1e-6, `east lane z=${p[1] - Z0}`);
  for (const p of west.points) assert.ok(Math.abs(p[1] - (Z0 - LANE_OFFSET_M)) < 1e-6, `west lane z=${p[1] - Z0}`);
  // Heading south (node 1 -> 3), right is west (-x).
  const south = roads.route(1, 3);
  const last = south.points.at(-1);
  assert.ok(Math.abs(last[0] - (nodes[3][0] - LANE_OFFSET_M)) < 1e-6, `south lane x offset ${last[0] - nodes[3][0]}`);
  // The two lanes never come closer than twice the offset.
  for (const p of east.points) for (const q of west.points) assert.ok(dist(p, q) >= 2 * LANE_OFFSET_M - 1e-6);
});

test('corners are rounded: the heading changes a little between neighbouring points', () => {
  const r = fixture().route(0, 3);
  let worst = 0;
  for (let i = 1; i < r.hs.length; i++) worst = Math.max(worst, Math.abs(Math.atan2(Math.sin(r.hs[i] - r.hs[i - 1]), Math.cos(r.hs[i] - r.hs[i - 1]))));
  assert.ok(worst < 0.5, `largest heading step ${worst}`);
  // The route ends heading south, begins heading east.
  assert.ok(Math.abs(r.hs[0] - Math.PI / 2) < 1e-6 && Math.abs(Math.abs(r.hs.at(-1)) - Math.PI) < 1e-6);
});

test('speed limits: the road limit on mapped and derived edges, the access limit on an access edge', () => {
  const roads = fixture();
  const r = roads.route(6, 2);
  assert.equal(ACCESS_SPEED_MPS < ROAD_SPEED_MPS, true);
  assert.equal(r.lim[0], ACCESS_SPEED_MPS, 'starts on the access edge');
  assert.equal(r.lim.at(-1), ROAD_SPEED_MPS, 'ends on a mapped edge');
  assert.ok(Math.min(...r.lim) >= ACCESS_SPEED_MPS);
});

test('a taxiway crossing is a point on the lane line, in order of distance', () => {
  const roads = createApronRoads({nodes, edges: [edge(0, 1, {crossing: 1}), edge(1, 2), edge(2, 4, {crossing: 1})]});
  const r = roads.route(0, 4);
  assert.equal(r.crossings.length, 2);
  const [a, b] = r.crossings;
  assert.ok(a.s < b.s);
  assert.ok(Math.abs(a.s - 50) < 3, `first crossing at the middle of the first edge, s=${a.s}`);
  assert.ok(Math.abs(a.x - (X0 + 50)) < 1 && Math.abs(a.z - (Z0 + LANE_OFFSET_M)) < 1e-6, 'on the right-hand lane');
  // The same crossing from the other end lies on the other lane and the measure runs from the other end.
  const back = roads.route(4, 0);
  assert.equal(back.crossings.length, 2);
  assert.ok(Math.abs(back.crossings[1].s - (back.length - 50)) < 4, `s=${back.crossings[1].s} of ${back.length}`);
  assert.ok(Math.abs(back.crossings[1].z - (Z0 - LANE_OFFSET_M)) < 1e-6);
});

test('routes are cached and shared, and the cache is bounded', () => {
  const roads = fixture();
  assert.equal(roads.route(0, 2), roads.route(0, 2), 'the same object again');
  assert.notEqual(roads.route(2, 0), roads.route(0, 2));
  // A long chain: more routes than the cache holds; the first one is rebuilt (equal, not the same object).
  const many = Array.from({length: 700}, (_, i) => P(i * 3, 0));
  const chain = createApronRoads({nodes: many, edges: many.slice(1).map((_, i) => edge(i, i + 1))});
  const first = chain.route(0, 1);
  for (let to = 2; to < 700; to++) chain.route(0, to);
  const again = chain.route(0, 1);
  assert.notEqual(again, first, 'the oldest entry was dropped');
  assert.deepEqual(again.points, first.points);
});

test('unreachable and invalid requests give null, never an exception', () => {
  const roads = fixture();
  assert.equal(roads.route(0, 5), null, 'an island');
  assert.equal(roads.route(0, 99), null);
  assert.equal(roads.route(-1, 2), null);
  assert.equal(roads.route(0, 0).length, 0, 'the same node: no distance');
  assert.equal(roads.reachable('catering', 's1'), false, 'the catering depot is on the island');
  assert.equal(roads.reachable('bowser', 's1'), false, 'no bowser depot at all');
  assert.equal(roads.reachable('bus', 'no-such-stand'), false);
  assert.equal(roads.reachable('bus', 's1'), true);
  const empty = createApronRoads({});
  assert.equal(empty.route(0, 1), null);
  assert.equal(empty.nearestDepot('bus', 'x'), null);
  assert.equal(createApronRoads(undefined).reachable('bus', 'x'), false);
  // Bad edges and nodes are skipped.
  const messy = createApronRoads({nodes: [[0, 0], [NaN, 1], [10, 0]], edges: [edge(0, 1), edge(0, 0), edge(0, 2), {a: 'x', b: 2}]});
  assert.ok(messy.route(0, 2));
  assert.equal(messy.route(0, 1), null);
});

test('the nearest depot is the one with the shortest road, and it needs a way back', () => {
  const depots = {bus: [
    {node: 2, x: nodes[2][0], z: nodes[2][1], heading: 0},       // 2 -> 1 -> 6: 100 + 40 m
    {node: 0, x: nodes[0][0], z: nodes[0][1], heading: 0}         // 0 -> 1 -> 6: the same 100 + 40 m: a tie, the first one stays
  ]};
  const roads = createApronRoads({nodes, edges: [edge(0, 1), edge(1, 2), edge(6, 1, {kind: 'access'})], access: new Map([['s1', 6]]), depots});
  const near = roads.nearestDepot('bus', 's1');
  assert.equal(near.index, 0, 'ties go to the lower depot index');
  assert.equal(near.depot.node, 2);
  assert.ok(near.route.length > 100 && near.back.length > 100);
  assert.equal(roads.nearestDepot('bus', 's1'), near, 'cached');
  // Depot 1 is nearer here: a mapped road of 100 m from depot node 0 against a detour for node 2.
  const closer = createApronRoads({nodes, edges: [edge(0, 1), edge(1, 3), edge(3, 2), edge(6, 1, {kind: 'access'})], access: new Map([['s1', 6]]), depots});
  assert.equal(closer.nearestDepot('bus', 's1').depot.node, 0);
  // A depot that can reach the stand but not come back (one-way road towards the stand) is skipped.
  const oneWay = createApronRoads({nodes, edges: [edge(0, 1, {oneway: 1}), edge(6, 1, {kind: 'access'}), edge(2, 1)], access: new Map([['s1', 6]]), depots});
  assert.equal(oneWay.nearestDepot('bus', 's1').depot.node, 2);
});

test('the access map may be a plain object and the key may be a number', () => {
  const roads = createApronRoads({nodes, edges: [edge(0, 1), edge(6, 1, {kind: 'access'})], access: {12: 6},
    depots: {bus: [{node: 0, x: nodes[0][0], z: nodes[0][1], heading: 0}]}});
  assert.equal(roads.access(12), 6);
  assert.equal(roads.access('12'), 6);
  assert.ok(roads.nearestDepot('bus', 12));
});

// ---------------------------------------------------------------------------------------------- place edges
// A road piece that some stand's aircraft overhangs: driven only while that stand is empty.
//   0 -- 1 == 2 == 3 -- 4         a straight mapped road along z = 0 whose middle pieces 1-2 and 2-3 are `place` edges
//   1 -- 5 -- 6 -- 3              a detour south along z = 400 (1000 m, 800 m longer than the 200 m of place edges between 1 and 3)
//   7 -- 4                        an access edge, flagged place by mistake
const placeNodes = [P(0, 0), P(100, 0), P(200, 0), P(300, 0), P(400, 0), P(100, 400), P(300, 400), P(400, -30)];
function placeFixture({detour = true, extra = []} = {}) {
  return createApronRoads({
    nodes: placeNodes,
    edges: [edge(0, 1), edge(1, 2, {place: 1}), edge(2, 3, {place: 1}), edge(3, 4), edge(7, 4, {kind: 'access', place: 1}),
      ...(detour ? [edge(1, 5), edge(5, 6), edge(6, 3)] : []), ...extra],
    access: new Map([['s1', 7]]),
    depots: {bus: [{node: 0, x: placeNodes[0][0], z: placeNodes[0][1], heading: 90}], bowser: [], catering: []}
  });
}

test('place edges: a route avoids them when a detour exists, and uses them only as a last resort', () => {
  const detour = placeFixture();
  const around = detour.route(0, 4);
  assert.deepEqual(around.places, [], 'the detour costs 800 m more, less than the penalty of ' + PLACE_PENALTY_M + ' m');
  assert.ok(around.length > 900, `detour length ${around.length}`);
  const only = placeFixture({detour: false}).route(0, 4);
  assert.ok(only && Math.abs(only.length - 400) < 1, `straight ${only.length}`);
  // One entry per run of place edges: the middle of the two pieces 1-2 and 2-3 (x = 200 on the lane to the right of the heading, south).
  assert.equal(only.places.length, 1);
  assert.ok(Math.abs(only.places[0].x - (X0 + 200)) < 1 && Math.abs(only.places[0].z - (Z0 + LANE_OFFSET_M)) < 0.01, JSON.stringify(only.places[0]));
  assert.ok(Math.abs(only.places[0].s - 200) < 1, `s ${only.places[0].s}`);
  assert.deepEqual(only.crossings, []);
  // The same road back: the lane is on the other side and the middle is the same.
  const back = placeFixture({detour: false}).route(4, 0);
  assert.equal(back.places.length, 1);
  assert.ok(Math.abs(back.places[0].x - (X0 + 200)) < 1 && Math.abs(back.places[0].z - (Z0 - LANE_OFFSET_M)) < 0.01);
});

test('place edges: route(a, b, {clear: true}) never uses one, and reachable and nearestDepot take the option', () => {
  const only = placeFixture({detour: false});
  assert.equal(only.route(0, 4, {clear: true}), null);
  assert.equal(only.route(0, 1, {clear: true}).length > 0, true, 'a road that needs no place edge is still routed');
  assert.ok(only.route(0, 4));
  assert.equal(only.reachable('bus', 's1'), true);
  assert.equal(only.reachable('bus', 's1', {clear: true}), false);
  assert.equal(only.nearestDepot('bus', 's1', {clear: true}), null);
  assert.equal(only.nearestDepot('bus', 's1').used, true, 'the depot route passes a place edge');
  const detour = placeFixture();
  const clear = detour.route(0, 4, {clear: true});
  assert.ok(clear && clear.places.length === 0 && clear.length > 900);
  assert.equal(detour.nearestDepot('bus', 's1', {clear: true}).route, detour.route(0, 7, {clear: true}));
  assert.equal(detour.nearestDepot('bus', 's1').used, false);
  // A route without a place edge is one cached object with and without the option; the two caches never mix a place route into {clear}.
  assert.equal(detour.route(0, 4), detour.route(0, 4, {clear: true}));
  assert.notEqual(only.route(0, 3), null);
  assert.equal(only.route(0, 3).places.length, 1);
});

test('place edges: the penalty is a detour budget, not a ban; an access edge is never a place edge; a missing field is 0', () => {
  // A detour that is shorter than the penalty is taken; a detour much longer than it is not.
  const near = createApronRoads({nodes: [P(0, 0), P(200, 0), P(100, 300)],
    edges: [edge(0, 1, {place: 1}), edge(0, 2), edge(2, 1)], access: new Map(), depots: {}});
  assert.deepEqual(near.route(0, 1).places, [], 'a 650 m detour beats a 200 m place edge with a penalty of ' + PLACE_PENALTY_M);
  const far = createApronRoads({nodes: [P(0, 0), P(200, 0), P(100, 3000)],
    edges: [edge(0, 1, {place: 1}), edge(0, 2), edge(2, 1)], access: new Map(), depots: {}});
  assert.equal(far.route(0, 1).places.length, 1, 'a 6 km detour does not');
  assert.ok(far.route(0, 1).length < 250);
  const access = placeFixture({detour: false}).route(7, 4);
  assert.deepEqual(access.places, [], 'an access edge ignores place');
  const none = fixture();
  assert.deepEqual(none.route(0, 2).places, [], 'no field means no place');
  assert.deepEqual(none.route(0, 0).places, []);
});
