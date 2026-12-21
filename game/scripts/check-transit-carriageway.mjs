// SPDX-License-Identifier: GPL-3.0-or-later
import {fileURLToPath} from 'node:url';
import {checkProfile} from './lib/check-profile.mjs';
const {host, required} = checkProfile('transit-carriageway');
// Scheduled vehicles off the drawn carriageway: every route pattern of the scene's timetable is walked metre by metre
// along the path the game drives it on (transit-service.js road path, transit-footprints.js body, rigid or
// articulated), and each body corner is measured against the carriageway as street-space.js draws it:
//  - a road line (kind road, or a road way on a bridge deck, which is drawn as road street space) is a ribbon of half
//    its width; a node where three or more road ends meet carries a disc of the widest half width (the junction fill);
//  - a mapped footway, path, cycleway or steps that is not a crossing is pavement, even where it lies on a ribbon;
//  - a swept turn sector for long bodies (kind transitSweep, a polygon) is carriageway. A road's width is read as the
//    tiles carry it, so a way widened for transit counts at its drawn width.
// Ribbons are taken as capsules, a little generous at free ends. A place is a group of neighbouring 25 m cells, per
// mode, where a body corner is off the carriageway or into pavement by more than half the vehicle's width. Its cause
// is read at its worst metre:
//  - shape: the timetable's own route shape is more than half a width off the carriageway (a chord across an
//    interchange, a stop beyond the drawn kerb);
//  - snapping: the shape is on the carriageway, the lateral offset towards a lane or kerb takes the path centre off;
//  - body: the path centre is on the carriageway and the body sweeps off it (a long body on a tight, narrow turn).
//  - undrawn: the route lies within 6 m of a lane of the road network and more than 5 m from every drawn
//    carriageway: the road exists but the tiles do not draw it there (outside the detailed areas).
// It also walks the path for out-and-back retraces (the path goes 2 m or more away and comes back within 1 m of a point
// within 4-30 m of travel,
// which folds an articulated body; asserted against the baseline, and none at all inside the lane network's coverage)
// and for sharp turns (heading over 20 degrees within a
// metre; reported). The scene is versioned, so the game checks its own input rather than rely on the build's gate.
// The gate counts the places inside the lane network's coverage (what the game simulates and the player watches) and
// fails on more places of a mode than the baseline, or on a place worse than --new (3 m) that the baseline does not
// have within 25 m. Places in all drawn tiles are reported, not asserted.
// GAME_SRC=<another game/src> measures a tree.
// usage: node game/scripts/check-transit-carriageway.mjs --scene <scene dir>/scene.json [--baseline file]
//   [--write-baseline file] [--out result.json] [--new 3]
import {readFileSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {readTile} from './lib/bundle-tiles.mjs';
import {parseArgs} from './lib/browser.mjs';

const metresPerDegree = lat => 111320 * Math.cos(lat * Math.PI / 180);
const opts = parseArgs(process.argv.slice(2), {scene: host.scene, new: '3'});
required(opts, 'scene');

const src = process.env.GAME_SRC ?? fileURLToPath(new URL('../src', import.meta.url));
const {createTrafficState} = await import(src + '/traffic-sim.js');
const {serviceIndex, pointAlong} = await import(src + '/transit-service.js');
const {transitFootprints} = await import(src + '/transit-footprints.js');
const dir = dirname(opts.scene);
const read = file => JSON.parse(readFileSync(join(dir, file), 'utf8'));
const scene = read('scene.json');
const network = read(scene.trafficNetwork.file), data = read(scene.liveTransit.file);
const traffic = createTrafficState(network, scene.roadTraffic, scene.clock.date);
const index = serviceIndex(data, traffic, scene.liveTransit.models), project = traffic.net.project;
const started = Date.now();
// A route within laneReach of a lane of the road network and more than undrawnMetres from every drawn carriageway runs
// on a road that the tiles do not draw there (outside the detailed areas): coverage, not a fault of the route's
// shape. A drawn road covers its own lanes and at least 1.5 m beyond their centres, so a point within 6 m of a lane
// whose road is drawn is never more than about 4.5 m off it.
const undrawnMetres = 5, laneReach = 6;

// Drawn street space of every tile, once per feature.
const CELL = 40, grid = new Map(), nodes = new Map(), seen = new Set();
const cellKey = (x, z) => Math.floor(x / CELL) + ',' + Math.floor(z / CELL);
const add = (x, z, item) => {
  for (const dx of [-1, 0, 1]) for (const dz of [-1, 0, 1]) {
    const key = (Math.floor(x / CELL) + dx) + ',' + (Math.floor(z / CELL) + dz);
    let list = grid.get(key);
    if (!list) grid.set(key, list = []);
    if (list.at(-1) !== item) list.push(item);
  }
};
const addSegment = (a, b, item) => {
  const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / (CELL / 2)));
  for (let j = 0; j <= n; j++) add(a[0] + (b[0] - a[0]) * j / n, a[1] + (b[1] - a[1]) * j / n, item);
};
const walking = new Set(['footway', 'path', 'cycleway', 'steps', 'pedestrian']);
const belowGround = p => p.tunnel || p.indoor || p.location === 'underground';
let roads = 0, pavements = 0, sweeps = 0;
for (const tile of scene.tiles) {
  for (const f of readTile(dir, tile).geography ?? []) {
    const p = f.properties;
    // Swept turn sectors for long bodies (harness street_space stage, kind transitSweep): carriageway.
    if (p.kind === 'transitSweep' && f.geometry.type === 'Polygon' && !seen.has(f.id)) {
      seen.add(f.id);
      sweeps++;
      const ring = f.geometry.coordinates[0].map(c => project(c));
      const item = {ring};
      for (let i = 1; i < ring.length; i++) addSegment(ring[i - 1], ring[i], item);
      const xs = ring.map(v => v[0]), zs = ring.map(v => v[1]);
      for (let x = Math.min(...xs); x <= Math.max(...xs); x += CELL / 2)
        for (let z = Math.min(...zs); z <= Math.max(...zs); z += CELL / 2) add(x, z, item);
      continue;
    }
    if (f.geometry.type !== 'LineString' || belowGround(p) || seen.has(f.id)) continue;
    const walk = walking.has(p.highway);
    const road = p.kind === 'road' || (p.kind === 'bridge' && p.highway && !walk);
    const crossing = p.footway === 'crossing' || p.cycleway?.both === 'crossing' || p.path === 'crossing';
    const pavement = (p.kind === 'path' || (p.kind === 'bridge' && walk)) && !crossing;
    if (!road && !pavement) continue;
    seen.add(f.id);
    const pts = f.geometry.coordinates.map(c => project(c));
    // street-space.js widthOf
    const half = (p.width || p.width_m || (pavement ? 1.8 : p.lanes ? p.lanes * 3.1 : 4.5)) / 2;
    if (road) {
      roads++;
      pts.forEach((v, i) => {
        const key = v[0].toFixed(2) + ',' + v[1].toFixed(2) + ',' + (p.layer ?? 0);
        const node = nodes.get(key) ?? {x: v[0], z: v[1], degree: 0, half: 0};
        node.degree += i === 0 || i === pts.length - 1 ? 1 : 2;
        node.half = Math.max(node.half, half);
        nodes.set(key, node);
      });
    } else pavements++;
    for (let i = 1; i < pts.length; i++)
      addSegment(pts[i - 1], pts[i], {ax: pts[i - 1][0], az: pts[i - 1][1], bx: pts[i][0], bz: pts[i][1], half, pavement,
        name: p.name ?? p.highway});
  }
}
for (const node of nodes.values()) if (node.degree >= 3) add(node.x, node.z, {cx: node.x, cz: node.z, half: node.half});

// Distance from a point to a polygon ring: 0 inside.
function ringDistance(ring, x, z) {
  let inside = false, best = Infinity;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [ax, az] = ring[j], [bx, bz] = ring[i];
    if ((bz > z) !== (az > z) && x < (ax - bx) * (z - bz) / (az - bz) + bx) inside = !inside;
    const ux = bx - ax, uz = bz - az, t = Math.max(0, Math.min(1, ((x - ax) * ux + (z - az) * uz) / (ux * ux + uz * uz || 1)));
    best = Math.min(best, Math.hypot(x - ax - t * ux, z - az - t * uz));
  }
  return inside ? 0 : best;
}
// Distance off the carriageway (0 on it; null with no drawn road within a cell) and depth into pavement.
function measure(x, z) {
  const list = grid.get(cellKey(x, z));
  let off = Infinity, into = 0, road = null;
  for (const s of list ?? []) {
    if (s.ring) {
      const d = ringDistance(s.ring, x, z);
      if (d < off) {off = d; road = 'transitSweep';}
      continue;
    }
    if (s.cx !== undefined) {
      const d = Math.hypot(x - s.cx, z - s.cz) - s.half;
      if (d < off) {off = d; road = null;}
      continue;
    }
    const ux = s.bx - s.ax, uz = s.bz - s.az, t = ((x - s.ax) * ux + (z - s.az) * uz) / (ux * ux + uz * uz || 1);
    if (s.pavement) {
      if (t >= 0 && t <= 1) into = Math.max(into, s.half - Math.hypot(x - s.ax - t * ux, z - s.az - t * uz));
      continue;
    }
    const c = Math.max(0, Math.min(1, t)), d = Math.hypot(x - s.ax - c * ux, z - s.az - c * uz) - s.half;
    if (d < off) {off = d; road = s.name;}
  }
  return {off: off === Infinity ? null : Math.max(0, off), into, road};
}
const corners = f => {
  const hx = f.dx * f.length / 2, hz = f.dz * f.length / 2, wx = -f.dz * f.width / 2, wz = f.dx * f.width / 2;
  return [[f.x + hx + wx, f.z + hz + wz], [f.x + hx - wx, f.z + hz - wz], [f.x - hx + wx, f.z - hz + wz], [f.x - hx - wx, f.z - hz - wz]];
};
const coverage = scene.trafficNetwork.coverage?.map(c => c.bbox) ?? [];
const inCoverage = ([lon, lat]) => coverage.some(b => b[0] <= lon && lon <= b[2] && b[1] <= lat && lat <= b[3]);

// One trip per pattern: the path and the body are pure functions of the pattern and the trip's vehicle.
const byPattern = new Map();
for (const trip of data.trips) if (!byPattern.has(trip[4])) byPattern.set(trip[4], trip);
const flagged = [], retraces = [], sharp = [];
const retraceReach = 1, retraceAway = 2, sharpTurn = 20;
let metres = 0, measured = 0;
for (const [pattern, trip] of byPattern) {
  const {shape, road} = index.roadFor(trip), spec = index.body(trip);
  if (!shape || !road) continue;
  const half = (spec.width ?? 2.55) / 2, end = shape.at(-1)[2];
  // The path the game drives, at 1 m: out-and-back retraces (at least retraceAway out, then back within retraceReach,
  // within 4-30 m of travel), and the
  // heading's turn per metre, which tells a spike (about 90 degrees within a metre) from a tight turn (about 6 per m).
  const track = [];
  for (let m = 0; m <= end; m++) {
    const [lon, lat, yaw] = road.xyAt(m), [x, z] = project([lon, lat]);
    track.push([x, z, yaw, lon, lat]);
  }
  for (let i = 0; i < track.length; i++) {
    let away = 0;
    for (let j = i + 1; j <= i + 30 && j < track.length; j++) {
      const gap = Math.hypot(track[j][0] - track[i][0], track[j][1] - track[i][1]);
      away = Math.max(away, gap);
      if (j - i >= 4 && away >= retraceAway && gap < retraceReach) {
        retraces.push({mode: trip[2], route: trip[1], pattern, meter: i, lon: track[i][3], lat: track[i][4], travel: j - i,
          coverage: inCoverage([track[i][3], track[i][4]])});
        break;
      }
    }
    if (i) {
      const turn = Math.abs(Math.atan2(Math.sin(track[i][2] - track[i - 1][2]), Math.cos(track[i][2] - track[i - 1][2]))) * 180 / Math.PI;
      if (turn > sharpTurn) sharp.push({mode: trip[2], route: trip[1], pattern, meter: i, lon: track[i][3], lat: track[i][4],
        degreesPerMetre: Math.round(turn), coverage: inCoverage([track[i][3], track[i][4]])});
    }
  }
  for (let m = 0; m <= end; m++) {
    metres++;
    const xy = road.xyAt(m), [x, z] = project(xy), centre = measure(x, z);
    if (centre.off === null) continue;
    measured++;
    let worst = 0;
    for (const f of transitFootprints({meter: m, xyAt: road.xyAt, xy, trip, speed: 1}, spec, project))
      for (const [cx, cz] of corners(f)) {
        const c = measure(cx, cz);
        worst = Math.max(worst, c.off ?? 99, c.into);
      }
    if (worst <= half) continue;
    const shapeXY = pointAlong(shape, m), [sx, sz] = project(shapeXY), raw = measure(sx, sz);
    const off = raw.off ?? 99;
    const cause = off > undrawnMetres && traffic.net.snap(shapeXY, undefined, laneReach) ? 'undrawn'
      : off > half ? 'shape' : Math.max(centre.off, centre.into) > half ? 'snapping' : 'body';
    flagged.push({mode: trip[2], route: trip[1], pattern, meter: m, x, z, lon: xy[0], lat: xy[1], worst: Math.min(worst, 99),
      cause, road: centre.road, shapeOff: raw.off, centreOff: centre.off, centreInto: centre.into, coverage: inCoverage(xy)});
  }
}

// Places: neighbouring 25 m cells of one mode, described at their worst metre.
function places(rows) {
  const cells = new Map();
  for (const r of rows) {
    const key = r.mode + '|' + Math.round(r.x / 25) + '|' + Math.round(r.z / 25);
    if (!cells.has(key)) cells.set(key, []);
    cells.get(key).push(r);
  }
  const done = new Set(), out = [];
  for (const key of cells.keys()) {
    if (done.has(key)) continue;
    done.add(key);
    const stack = [key], group = [];
    while (stack.length) {
      const k = stack.pop(), [mode, cx, cz] = k.split('|');
      group.push(...cells.get(k));
      for (const dx of [-1, 0, 1]) for (const dz of [-1, 0, 1]) {
        const n = mode + '|' + (+cx + dx) + '|' + (+cz + dz);
        if (cells.has(n) && !done.has(n)) {done.add(n); stack.push(n);}
      }
    }
    const w = group.reduce((a, b) => (b.worst > a.worst ? b : a));
    const round = v => (v == null ? null : Math.round(v * 100) / 100);
    out.push({mode: w.mode, cause: w.cause, worst: round(w.worst), lon: +w.lon.toFixed(6), lat: +w.lat.toFixed(6), road: w.road,
      routes: [...new Set(group.map(r => r.route))].sort(), patternMetres: group.length,
      shapeOff: round(w.shapeOff), centreOff: round(w.centreOff), centreInto: round(w.centreInto)});
  }
  return out.sort((a, b) => b.worst - a.worst);
}
const summarize = list => Object.fromEntries(['bus', 'trolleybus', 'tram'].map(mode => {
  const q = list.filter(p => p.mode === mode);
  if (!q.length) return null;
  const causes = {};
  for (const p of q) causes[p.cause] = (causes[p.cause] ?? 0) + 1;
  return [mode, {places: q.length, causes, over3m: q.filter(p => p.worst > 3).length, over10m: q.filter(p => p.worst > 10).length}];
}).filter(Boolean));
const covered = places(flagged.filter(r => r.coverage)), all = places(flagged);
// Retrace and sharp-turn places: 25 m cells, the patterns that pass there.
const cells = rows => {
  const out = new Map();
  for (const r of rows) {
    const key = Math.round(r.lon / .0004) + ',' + Math.round(r.lat / .00022);
    const c = out.get(key) ?? {lon: +r.lon.toFixed(5), lat: +r.lat.toFixed(5), coverage: r.coverage, routes: new Set(), patterns: new Set(), worst: 0};
    c.routes.add(r.mode + ' ' + r.route); c.patterns.add(r.pattern); c.worst = Math.max(c.worst, r.degreesPerMetre ?? r.travel);
    out.set(key, c);
  }
  return [...out.values()].map(c => ({...c, routes: [...c.routes].sort(), patterns: c.patterns.size}));
};
const result = {scene: opts.scene, roadNetwork: scene.trafficNetwork.file, timetable: scene.liveTransit.file,
  basis: 'One trip per route pattern, 1 m steps, body corners against the drawn carriageway (road ribbons, junction ' +
    'fills and deck roads; mapped pavement subtracted). A place: neighbouring 25 m cells of one mode where a corner is ' +
    'off by more than half the vehicle width.',
  patterns: byPattern.size, patternMetres: metres, measuredMetres: measured, drawnRoads: roads, drawnPavements: pavements, drawnSweeps: sweeps,
  seconds: (Date.now() - started) / 1000, coverage: {summary: summarize(covered), places: covered},
  drawnTiles: {summary: summarize(all), places: all},
  retraces: {basis: 'the game path goes at least 2 m away from a point and comes back within 1 m of it, within 4-30 m of travel', places: cells(retraces)},
  sharpTurns: {basis: 'the game path heading turns more than 20 degrees within one metre (reported, not asserted)',
    places: cells(sharp)}};

let failures = [];
if (opts.baseline) {
  const base = JSON.parse(readFileSync(opts.baseline, 'utf8')), limit = Number(opts.new);
  const before = base.coverage?.summary ?? {};
  for (const [mode, s] of Object.entries(result.coverage.summary))
    if (s.places > (before[mode]?.places ?? 0)) failures.push(`${mode}: ${s.places} places in coverage, baseline ${before[mode]?.places ?? 0}`);
  const known = base.coverage?.places ?? [];
  const near = (a, b) => a.mode === b.mode && Math.hypot((a.lon - b.lon) * metresPerDegree(a.lat), (a.lat - b.lat) * 111132) <= 25;
  for (const p of result.coverage.places)
    if (p.worst > limit && !known.some(k => near(k, p)))
      failures.push(`new place over ${limit} m: ${p.mode} ${p.routes.join(',')} at ${p.lon},${p.lat} (${p.road}), ${p.worst} m, ${p.cause}`);
  const knownRetraces = base.retraces?.places ?? [];
  for (const p of result.retraces.places)
    if (!knownRetraces.some(k => Math.hypot((k.lon - p.lon) * metresPerDegree(p.lat), (k.lat - p.lat) * 111132) <= 25))
      failures.push(`new out-and-back retrace: ${p.routes.slice(0, 6).join(',')} at ${p.lon},${p.lat} (${p.patterns} patterns)`);
  result.baseline = opts.baseline;
}
// Inside coverage, where the player watches the simulated vehicles, no retrace at all: a bus that backs up and spins
// (the inside offset of a sharp matched-shape vertex, before the mitre point in transit-service.js) fails whatever
// the baseline holds.
for (const p of result.retraces.places.filter(p => p.coverage))
  failures.push(`out-and-back retrace inside coverage: ${p.routes.slice(0, 6).join(',')} at ${p.lon},${p.lat} (${p.patterns} patterns)`);
result.failures = failures;
if (opts.writeBaseline) writeFileSync(opts.writeBaseline, JSON.stringify(result, null, 1) + '\n');
if (opts.out) writeFileSync(opts.out, JSON.stringify(result, null, 1) + '\n');
console.log(JSON.stringify({patterns: result.patterns, measuredMetres: measured, seconds: result.seconds,
  coverage: result.coverage.summary, drawnTiles: result.drawnTiles.summary,
  retracePlaces: result.retraces.places.length, sharpTurnPlaces: result.sharpTurns.places.length, failures}, null, 1));
if (failures.length) process.exitCode = 1;
