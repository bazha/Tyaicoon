// SPDX-License-Identifier: GPL-3.0-or-later
// Apron service roads as a small routing graph: the roads that the buses, fuel bowsers and catering trucks of an airport
// drive from their depots to the stands (flight-turnaround.js plans the trips). Pure logic: no three.js, no DOM,
// no Math.random, no Date.
//
// INPUT (world metres, x east, z south; the harness decodes it, the rendering layer converts it):
//   roads = {nodes: [[x, z], ...],
//     edges: [{a, b, kind: 'mapped'|'derived'|'access', oneway: 0|1, crossing: 0|1, place: 0|1}],   // oneway: only a -> b
//     access: Map<standId, nodeIndex>,         // the head point of a stand, on its axis ahead of the nose
//     depots: {bus: [{node, x, z, heading}], bowser: [...], catering: [...]}}   // heading: degrees clockwise from north
//   `crossing: 1` marks an edge that crosses a taxiway centre line.
//   `place: 1` marks a mapped road piece that some stand's aircraft envelope overhangs: it may be driven only while no aircraft stands
//   there. A missing field means 0, and an access edge is never a place edge (a stand's own aircraft does not block its own visits).
//   The router avoids place edges (PLACE_PENALTY_M of extra cost, not a ban), a route lists the middle of each run of place edges in
//   `places`, and route(a, b, {clear: true}) never uses one. Whether a place is free is asked of the caller by flight-turnaround.js.
//
// A vehicle keeps to the right of an edge by LANE_OFFSET_M, so vehicles in opposite directions never share a line.
// The corners of the centre line are rounded before the offset, so the lane has a smooth bend with no loops.
// Everything here is a modelling choice, not data: the speeds and the corner radius are named constants.

export const LANE_OFFSET_M = 1.6;
export const ROAD_SPEED_MPS = 7;               // the speed limit on a mapped or derived road
export const ACCESS_SPEED_MPS = 4.5;           // the limit on an access edge, the last stretch to a stand
export const CORNER_RADIUS_M = 7;              // rounding of the road's centre line at a bend
export const PLACE_PENALTY_M = 1000;           // extra cost of a place edge, in metres of road: a detour of up to about this much is taken instead
const CACHE_MAX = 512;
const ROAD_KINDS = new Set(['mapped', 'derived', 'access']);
const edgeSpeed = kind => kind === 'access' ? ACCESS_SPEED_MPS : ROAD_SPEED_MPS;
const hypot = Math.hypot;

// A binary heap of [cost, node] pairs ordered by cost, then by node index: the order of equal costs is fixed.
function heapPush(heap, cost, node) {
  let i = heap.length;
  heap.push([cost, node]);
  while (i > 0) {
    const p = (i - 1) >> 1;
    if (heap[p][0] < cost || (heap[p][0] === cost && heap[p][1] <= node)) break;
    [heap[i], heap[p]] = [heap[p], heap[i]]; i = p;
  }
}
function heapPop(heap) {
  const top = heap[0], last = heap.pop();
  if (heap.length) {
    heap[0] = last;
    let i = 0;
    for (;;) {
      const l = 2 * i + 1, r = l + 1;
      let m = i;
      const less = (a, b) => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
      if (l < heap.length && less(heap[l], heap[m])) m = l;
      if (r < heap.length && less(heap[r], heap[m])) m = r;
      if (m === i) break;
      [heap[i], heap[m]] = [heap[m], heap[i]]; i = m;
    }
  }
  return top;
}

// The right-hand lane line of a node sequence, with the speed limit of each point, as {pts, lim, cum, hs, length, crossings}.
function laneRoute(nodes, seq, edgeSeq, edges) {
  const raw = [];
  for (const n of seq) if (!raw.length || hypot(nodes[n][0] - raw.at(-1)[0], nodes[n][1] - raw.at(-1)[1]) > 1e-6) raw.push([nodes[n][0], nodes[n][1]]);
  if (raw.length < 2) {
    const p = raw[0] ?? [0, 0];
    return {points: [[p[0], p[1]]], lim: Float64Array.of(ACCESS_SPEED_MPS), cum: Float64Array.of(0), hs: Float64Array.of(0), length: 0, crossings: [],
      places: [], path: null};
  }
  // Per segment: its speed limit and whether it crosses a taxiway. Zero-length segments of the node sequence were removed above.
  const segSpeed = [], segCross = [], segPlace = [];
  for (let i = 0, k = 0; i < seq.length - 1; i++) {
    if (hypot(nodes[seq[i + 1]][0] - nodes[seq[i]][0], nodes[seq[i + 1]][1] - nodes[seq[i]][1]) <= 1e-6) continue;
    segSpeed[k] = edgeSpeed(edges[edgeSeq[i]].kind); segCross[k] = edges[edgeSeq[i]].crossing ? [raw[k], raw[k + 1]] : null;
    segPlace[k] = edges[edgeSeq[i]].place === 1; k++;
  }
  // 1. The centre line with rounded bends (quadratic fillets), each point with its limit.
  const centre = [raw[0]], limit = [segSpeed[0]];
  for (let i = 1; i < raw.length - 1; i++) {
    const a = raw[i - 1], b = raw[i], c = raw[i + 1];
    const ab = hypot(b[0] - a[0], b[1] - a[1]), bc = hypot(c[0] - b[0], c[1] - b[1]);
    const u = [(b[0] - a[0]) / ab, (b[1] - a[1]) / ab], v = [(c[0] - b[0]) / bc, (c[1] - b[1]) / bc];
    const turn = Math.acos(Math.max(-1, Math.min(1, u[0] * v[0] + u[1] * v[1])));
    const slow = Math.min(segSpeed[i - 1], segSpeed[i]);
    if (turn < 0.03) { centre.push(b); limit.push(slow); continue; }
    const cut = Math.min(CORNER_RADIUS_M * Math.tan(turn / 2), 0.45 * ab, 0.45 * bc);
    const p = [b[0] - u[0] * cut, b[1] - u[1] * cut], q = [b[0] + v[0] * cut, b[1] + v[1] * cut];
    centre.push(p); limit.push(segSpeed[i - 1]);
    const steps = Math.max(3, Math.ceil(turn / (Math.PI / 18)));
    for (let j = 1; j < steps; j++) {
      const t = j / steps, w = 1 - t;
      centre.push([w * w * p[0] + 2 * w * t * b[0] + t * t * q[0], w * w * p[1] + 2 * w * t * b[1] + t * t * q[1]]); limit.push(slow);
    }
    centre.push(q); limit.push(segSpeed[i]);
  }
  centre.push(raw.at(-1)); limit.push(segSpeed.at(-1));
  // 2. Offset to the right: right of a direction (ux, uz) is (-uz, ux) (x east, z south). A bend point takes the miter of its two segments.
  const n = centre.length, normals = [];
  for (let i = 0; i < n - 1; i++) {
    const dx = centre[i + 1][0] - centre[i][0], dz = centre[i + 1][1] - centre[i][1], d = hypot(dx, dz) || 1;
    normals.push([-dz / d, dx / d]);
  }
  const pts = [];
  for (let i = 0; i < n; i++) {
    const n0 = normals[Math.max(0, i - 1)], n1 = normals[Math.min(n - 2, i)];
    let mx = n0[0] + n1[0], mz = n0[1] + n1[1];
    const ml = hypot(mx, mz) || 1;
    mx /= ml; mz /= ml;
    const scale = LANE_OFFSET_M / Math.max(0.5, mx * n0[0] + mz * n0[1]);
    pts.push([centre[i][0] + mx * scale, centre[i][1] + mz * scale]);
  }
  const cum = new Float64Array(n), hs = new Float64Array(n);
  for (let i = 1; i < n; i++) cum[i] = cum[i - 1] + hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  for (let i = 0; i < n; i++) {
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(n - 1, i + 1)];
    hs[i] = Math.atan2(b[0] - a[0], -(b[1] - a[1]));
  }
  // 3. Where the lane crosses a taxiway, and the middle of each run of place edges: the lane point nearest to the given spot.
  const nearestLane = m => {
    let best = null;
    for (let i = 0; i < n - 1; i++) {
      const ex = pts[i + 1][0] - pts[i][0], ez = pts[i + 1][1] - pts[i][1], el = ex * ex + ez * ez;
      const t = el > 0 ? Math.max(0, Math.min(1, ((m[0] - pts[i][0]) * ex + (m[1] - pts[i][1]) * ez) / el)) : 0;
      const x = pts[i][0] + ex * t, z = pts[i][1] + ez * t, gap = hypot(m[0] - x, m[1] - z);
      if (!best || gap < best.gap - 1e-9) best = {gap, s: cum[i] + t * Math.sqrt(el), x, z};
    }
    return best && {s: best.s, x: best.x, z: best.z};
  };
  const crossings = [], places = [];
  for (let k = 0; k < segCross.length; k++) {
    if (!segCross[k]) continue;
    const [p, q] = segCross[k], dx = q[0] - p[0], dz = q[1] - p[1], d = hypot(dx, dz);
    const hit = nearestLane([(p[0] + q[0]) / 2 - dz / d * LANE_OFFSET_M, (p[1] + q[1]) / 2 + dx / d * LANE_OFFSET_M]);
    if (hit) crossings.push(hit);
  }
  for (let k = 0; k < segPlace.length; k++) {
    if (!segPlace[k]) continue;
    let end = k;
    while (end + 1 < segPlace.length && segPlace[end + 1]) end++;
    let total = 0;
    for (let j = k; j <= end; j++) total += hypot(raw[j + 1][0] - raw[j][0], raw[j + 1][1] - raw[j][1]);
    let rest = total / 2;
    for (let j = k; j <= end; j++) {
      const dx = raw[j + 1][0] - raw[j][0], dz = raw[j + 1][1] - raw[j][1], d = hypot(dx, dz);
      if (rest <= d || j === end) {
        const t = Math.min(1, rest / d);
        const hit = nearestLane([raw[j][0] + dx * t - dz / d * LANE_OFFSET_M, raw[j][1] + dz * t + dx / d * LANE_OFFSET_M]);
        if (hit) places.push(hit);
        break;
      }
      rest -= d;
    }
    k = end;
  }
  crossings.sort((x, y) => x.s - y.s);
  places.sort((x, y) => x.s - y.s);
  const length = cum[n - 1];
  return {points: pts, lim: Float64Array.from(limit), cum, hs, length, crossings, places,
    path: {pts, cum, hs, length, lim: Float64Array.from(limit)}};
}

export function createApronRoads(roads) {
  const nodes = (Array.isArray(roads?.nodes) ? roads.nodes : []).map(p => [Number(p?.[0]), Number(p?.[1])]);
  const valid = nodes.map(p => Number.isFinite(p[0]) && Number.isFinite(p[1]));
  const edges = [];
  const adjacency = nodes.map(() => []);
  for (const raw of Array.isArray(roads?.edges) ? roads.edges : []) {
    const a = raw?.a, b = raw?.b;
    if (!Number.isInteger(a) || !Number.isInteger(b) || a === b || !valid[a] || !valid[b]) continue;
    const length = hypot(nodes[b][0] - nodes[a][0], nodes[b][1] - nodes[a][1]);
    if (!(length > 1e-6)) continue;
    const kind = ROAD_KINDS.has(raw.kind) ? raw.kind : 'mapped';
    const place = raw.place && kind !== 'access' ? 1 : 0;
    const e = {a, b, kind, oneway: raw.oneway ? 1 : 0, crossing: raw.crossing ? 1 : 0, place, length,
      cost: length / edgeSpeed(kind) + (place ? PLACE_PENALTY_M / ROAD_SPEED_MPS : 0)};
    edges.push(e);
    const id = edges.length - 1;
    adjacency[a].push({to: b, edge: id});
    if (!e.oneway) adjacency[b].push({to: a, edge: id});
  }
  for (const list of adjacency) list.sort((x, y) => x.to - y.to || x.edge - y.edge);
  const accessOf = roads?.access;
  const accessNode = standId => {
    const node = accessOf instanceof Map ? (accessOf.get(standId) ?? accessOf.get(String(standId))) : accessOf?.[standId];
    return Number.isInteger(node) && node >= 0 && node < nodes.length && valid[node] ? node : null;
  };
  const depots = {};
  for (const kind of ['bus', 'bowser', 'catering']) {
    depots[kind] = (Array.isArray(roads?.depots?.[kind]) ? roads.depots[kind] : []).filter(d =>
      d && Number.isInteger(d.node) && d.node >= 0 && d.node < nodes.length && valid[d.node] && Number.isFinite(d.x) && Number.isFinite(d.z));
  }

  const routes = new Map(), nearest = new Map();
  const remember = (cache, key, value) => {
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
    cache.set(key, value);
    return value;
  };

  function search(from, to, clear) {
    const cost = new Float64Array(nodes.length).fill(Infinity), prev = new Int32Array(nodes.length).fill(-1), via = new Int32Array(nodes.length).fill(-1);
    const done = new Uint8Array(nodes.length), heap = [];
    cost[from] = 0; heapPush(heap, 0, from);
    while (heap.length) {
      const [c, u] = heapPop(heap);
      if (done[u]) continue;
      done[u] = 1;
      if (u === to) break;
      for (const {to: v, edge} of adjacency[u]) {
        if (clear && edges[edge].place) continue;
        const next = c + edges[edge].cost;
        if (next < cost[v] - 1e-12) { cost[v] = next; prev[v] = u; via[v] = edge; heapPush(heap, next, v); }
      }
    }
    if (!done[to]) return null;
    const seq = [], edgeSeq = [];
    for (let n = to; n !== from; n = prev[n]) { seq.push(n); edgeSeq.push(via[n]); }
    seq.push(from);
    return {seq: seq.reverse(), edgeSeq: edgeSeq.reverse()};
  }

  // {points: [[x, z], ...] (the lane line), length, crossings: [{s, x, z}], lim, cum, hs, path} or null. The result is cached
  // and shared: callers must not change it. `path` is {pts, cum, hs, length, lim} for flight-turnaround's path sampler.
  // With {clear: true} no place edge is used (null when there is no other way). Otherwise a place edge is a last resort, and the route
  // lists the places it still passes in `places: [{s, x, z}]`.
  function route(fromNode, toNode, options) {
    if (!Number.isInteger(fromNode) || !Number.isInteger(toNode) || !valid[fromNode] || !valid[toNode]) return null;
    const clear = options?.clear === true, key = fromNode + (clear ? '>c' : '>') + toNode, other = fromNode + (clear ? '>' : '>c') + toNode;
    if (routes.has(key)) return routes.get(key);
    const found = fromNode === toNode ? {seq: [fromNode], edgeSeq: []} : search(fromNode, toNode, clear);
    if (!found) return remember(routes, key, null);
    // A route without a place edge is the same object with and without {clear: true}.
    const plain = !found.edgeSeq.some(e => edges[e].place), twin = plain ? routes.get(other) : null;
    const made = twin && twin.places.length === 0 ? twin : laneRoute(nodes, found.seq, found.edgeSeq, edges);
    if (plain && made !== twin) remember(routes, other, made);
    return remember(routes, key, made);
  }

  // The depot of a kind with the shortest road to the stand's access node (options {clear: true}: without place edges): {depot, route (depot -> stand), back (stand -> depot),
  // node (the access node), index}. A depot with no way back is skipped. Ties go to the lower depot index.
  function nearestDepot(kind, standId, options) {
    const clear = options?.clear === true, key = kind + (clear ? '|c|' : '|') + standId;
    if (nearest.has(key)) return nearest.get(key);
    const node = accessNode(standId);
    let best = null;
    if (node !== null) {
      (depots[kind] ?? []).forEach((depot, index) => {
        const into = route(depot.node, node, options), back = route(node, depot.node, options);
        if (!into || !back) return;
        const used = into.places.length + back.places.length > 0;       // a depot that needs no place edge wins over a nearer one that does
        if (!best || (best.used ? !used : false) || (best.used === used && into.length < best.route.length - 1e-9)) best = {depot, route: into, back, node, index, used};
      });
    }
    return remember(nearest, key, best);
  }

  return {
    nodeCount: nodes.length, edgeCount: edges.length,
    route, nearestDepot, access: accessNode,
    reachable: (kind, standId, options) => nearestDepot(kind, standId, options) !== null
  };
}
