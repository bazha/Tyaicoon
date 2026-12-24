import test from 'node:test';
import assert from 'node:assert/strict';
import {createTransitFollow} from '../src/transit-follow.js';
import {pointAlong, serviceIndex} from '../src/transit-service.js';
import {transitFootprints} from '../src/transit-footprints.js';
import {bodyOverlap} from '../src/traffic-collisions.js';

// Fictional: one tram line that bends in the middle, in both directions, and a line that crosses it there.
const lon = x => x / 111320, lat = z => -z / 111132;
function shape(points) {
  let metre = 0;
  return points.map(([x, z], i) => {
    if (i) metre += Math.hypot(x - points[i - 1][0], z - points[i - 1][1]);
    return [lon(x), lat(z), metre];
  });
}
const bend = [[0, 0], [150, 0], [172, 5], [190, 16], [290, 120]];
const line = {out: shape(bend), back: shape([...bend].reverse()), across: shape([[172, 160], [172, -160]]),
  // Two lines share a street, and at its end one turns left across the track of the other.
  left: shape([[145, 17], [74, 15], [83, 99], [162, 75], [146, 152]]), straight: shape([[221, 154], [146, 152], [83, 159], [83, 99], [74, 15]]),
  // Two lines join and go on as one.
  main: shape([[0, 0], [150, 0], [330, 0]]), side: shape([[20, 90], [150, 0], [330, 0]])};
const body = {length: 30, width: 2.4, joint: true};
function run(ids, start = {}, seconds = 50) {
  const stops = {}, patterns = ids.map(id => {
    const s = line[id];
    stops[id + 'A'] = [id, s[0][0], s[0][1]];
    stops[id + 'B'] = [id, s.at(-1)[0], s.at(-1)[1]];
    return {shape: id, stops: [id + 'A', id + 'B'], matches: [[0, 0], [s.at(-1)[2], 0]]};
  });
  const data = {version: 1, date: '2026-12-04', stops, routes: {}, shapes: line, patterns,
    trips: ids.map((id, i) => [id, String(i), 'tram', 'End', i, [0, 0, 50, seconds].map(s => s + (start[id] ?? 100))])};
  const index = {...serviceIndex(data, null, []), body: () => body};
  const follow = createTransitFollow(index, {catchUpMs: 0, laneSequences: {pathFor: () => null}});
  const shown = new Map(ids.map(id => [id, []]));
  for (let t = 100; t < 100 + seconds; t++) {
    follow.advance(t);
    for (const id of ids) shown.get(id).push(follow.state(index.byId.get(id), t)?.meter);
  }
  return shown;
}
const alone = id => run([id]).get(id);

test('trams that meet on a bend of their line pass each other', () => {
  const both = run(['out', 'back']);
  for (const id of ['out', 'back']) assert.deepEqual(both.get(id), alone(id), id);
});

test('a tram still waits for one that crosses its line', () => {
  const both = run(['out', 'across']);
  assert.notDeepEqual([...both.values()], ['out', 'across'].map(alone));
});

test('a tram does not turn left through an oncoming one', () => {
  for (let later = -12; later <= 12; later++) {
    const shown = run(['left', 'straight'], {left: 100 + Math.max(0, later), straight: 100 + Math.max(0, -later)});
    shown.get('left').forEach((metre, i) => {
      const bodies = [['left', metre], ['straight', shown.get('straight')[i]]].filter(([, m]) => m !== undefined)
        .map(([id, meter]) => transitFootprints({meter, xy: pointAlong(line[id], meter, 1.75), shape: line[id], trip: [id]}, body, p => [p[0] * 111320, -p[1] * 111132]));
      if (bodies.length < 2) return;
      for (const a of bodies[0]) for (const b of bodies[1]) assert.ok(bodyOverlap(a, b, 0) < 3, `${later} s: ${bodyOverlap(a, b, 0)} m at ${i} s`);
    });
  }
});

test('of two trams that meet where their lines join one goes and the other follows', () => {
  for (let later = -8; later <= 8; later++) {
    const shown = run(['main', 'side'], {main: 100 + Math.max(0, later), side: 100 + Math.max(0, -later)}, 100);
    for (const id of ['main', 'side']) assert.ok(shown.get(id).some(metre => metre > 220), `${id} gets through, ${later} s`);
    shown.get('main').forEach((metre, i) => {
      const other = shown.get('side')[i];
      if (metre === undefined || other === undefined) return;
      const under = (id, middle) => Array.from({length: 31}, (_, k) => middle - 15 + k).filter(m => m >= 0 && m <= line[id].at(-1)[2])
        .map(m => pointAlong(line[id], m, 1.75)).map(p => [p[0] * 111320, -p[1] * 111132]);
      const mine = under('main', metre), near = Math.min(...under('side', other).flatMap(p => mine.map(q => Math.hypot(p[0] - q[0], p[1] - q[1]))));
      assert.ok(near > 1.5, `${later} s: ${near} m apart at ${i} s`);
    });
  }
});
