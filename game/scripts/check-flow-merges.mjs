// SPDX-License-Identifier: GPL-3.0-or-later
import {fileURLToPath} from 'node:url';
// tiles within the flow's keep radius on low, then localTraffic at 20 Hz from 08:00 with queue history. Every minute:
// cars computed, cars on dropped lanes, how many of them stand (< 0.3 m/s; a dropped lane must never queue without
// end) and cars merged into a neighbour lane. The count must level off, not grow with time.
// Also per minute: merges (a car first drawn on a host path), forced ones (its last position on its own lane was
// within the last 8 m, where it merges whatever the gap), the largest one-frame speed drop of a host's own car in a
// frame a car merges into that host or the next, and how many of those drops stop a car above 3 m/s dead (< 0.5 m/s),
// with their distances from the eye. For comparison, the same for host cars in frames no car merges into their host
// (maxDropOther, stoppedDeadOther): a car also brakes hard behind its own lane's cars.
// usage: node game/scripts/check-flow-merges.mjs <scene dir> <lon> <lat> [minutes=10] [game src]
import {readFileSync} from 'node:fs';
import {readTile} from './lib/bundle-tiles.mjs';
const [dir, lonS, latS, minutes = '10', srcArg] = process.argv.slice(2);
const src = srcArg ?? fileURLToPath(new URL('../src', import.meta.url));
const {trafficLanes, localTraffic, trafficClock} = await import(src + '/road-flow.js');
const scene = JSON.parse(readFileSync(dir + '/scene.json', 'utf8'));
const [olon, olat] = scene.origin, mLon = 111320 * Math.cos(olat * Math.PI / 180), mLat = 111132;
const project = ([lon, lat]) => [(lon - olon) * mLon, (olat - lat) * mLat];
const [ex, ez] = project([+lonS, +latS]);
const keep = 2 * 1.4 * 1.1 * 1600, reach = 1600, features = [];
for (const entry of scene.tiles) {
  const t = readTile(dir, entry);
  const [w, s, e, n] = t.bbox, [x0, z1] = project([w, s]), [x1, z0] = project([e, n]);
  if (Math.hypot(Math.max(x0 - ex, 0, ex - x1), Math.max(z0 - ez, 0, ez - z1)) > keep) continue;
  for (const g of t.geography ?? []) if (g.properties.kind === 'signal' || g.properties.motorDirections?.some(Boolean)) features.push(g);
}
const paths = trafficLanes(features, project, scene.roadTraffic.behaviour?.ambientDemand);
const dropped = new Set(paths.filter(p => p.merge).map(p => p.key)), byKey = new Map(paths.map(p => [p.key, p]));
let before = new Map(), entering = new Set(), minute = null;
const hosts = new Set(paths.filter(p => p.hosts).map(p => p.key));
const fresh = () => ({merges: 0, forced: 0, maxDrop: 0, stoppedDead: 0, deadAt: [], maxDropOther: 0, stoppedDeadOther: 0});
const clock = trafficClock(scene.roadTraffic, scene.clock.date), history = {}, rows = [];
for (let i = 0; i <= minutes * 1200; i++) {
  const t = 8 * 3600 + i * .05, at = {...clock(t), seconds: t};
  const cars = localTraffic(paths, at, ex, ez, 1.4 * reach, Infinity, {profile: scene.roadTraffic, history});
  minute ??= fresh();
  const now = new Map(), entered = new Set();
  for (const c of cars) {
    now.set(c.id, c);
    const was = before.get(c.id), own = c.id.startsWith(c.lane + ':');
    if (was && !own && was.lane !== c.lane) {
      minute.merges++; entered.add(c.lane);
      const from = byKey.get(was.lane);
      if (from?.merge && was.m > from.length - Math.min(8, from.merge.at) - .5) minute.forced++;
    }
    if (was && own && (entering.has(c.lane) || entered.has(c.lane))) {
      const drop = was.speed - c.speed;
      if (drop > minute.maxDrop) minute.maxDrop = drop;
      if (was.speed > 3 && c.speed < .5) {minute.stoppedDead++; minute.deadAt.push(Math.round(Math.hypot(c.x - ex, c.z - ez)));}
    } else if (was && own && hosts.has(c.lane)) {
      minute.maxDropOther = Math.max(minute.maxDropOther, was.speed - c.speed);
      if (was.speed > 3 && c.speed < .5) minute.stoppedDeadOther++;
    }
  }
  before = now; entering = entered;
  if (i % 1200) continue;
  const on = cars.filter(c => dropped.has(c.lane));
  rows.push({minute: i / 1200, cars: cars.length, onDropped: on.length, standing: on.filter(c => c.speed < .3).length,
    merged: [...(history.guests?.values() ?? [])].reduce((n, list) => n + list.length, 0), ...minute,
    maxDrop: +minute.maxDrop.toFixed(2), maxDropOther: +minute.maxDropOther.toFixed(2)});
  minute = fresh();
}
console.log(JSON.stringify({at: [+lonS, +latS], paths: paths.length, dropped: dropped.size, rows}));
