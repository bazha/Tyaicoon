import test from 'node:test';
import assert from 'node:assert/strict';
import * as T from 'three';
import {interpolateTransitRig, transitFootprints, transitRig, transitStaticFootprints} from '../src/transit-footprints.js';
import {pointAlong} from '../src/transit-service.js';
import {bodyOverlap} from '../src/traffic-collisions.js';
import {tramModules} from '../src/fleet-motion.js';

// Fictional: a tram line that turns by 90 degrees on a radius of about 18 m, and its way back.
const lon = x => x / 111320, lat = z => -z / 111132, project = p => [p[0] * 111320, -p[1] * 111132];
function shape(points) {
  let metre = 0;
  return points.map(([x, z], i) => {
    if (i) metre += Math.hypot(x - points[i - 1][0], z - points[i - 1][1]);
    return [lon(x), lat(z), metre];
  });
}
const arc = Array.from({length: 7}, (_, i) => [80 + 18 * Math.sin(i * Math.PI / 12), 18 - 18 * Math.cos(i * Math.PI / 12)]);
const points = [[0, 0], ...arc, [98, 100]], out = shape(points), back = shape([...points].reverse());
const tram = {length: 32, width: 2.4, joint: true, bodyStyle: 'tram', sections: [8, 4.2, 7.6, 4.2, 8]};
const state = (line, meter, more) => ({shape: line, meter, offset: 1.75, xy: pointAlong(line, meter, 1.75), trip: ['tram'], ...more});
const bodies = (line, meter, more) => transitFootprints(state(line, meter, more), tram, project);
const end = (b, s) => [b.x + s * b.dx * b.length / 2, b.z + s * b.dz * b.length / 2];
const apart = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const track = [];
for (let m = 0; m <= out.at(-1)[2]; m += .1) track.push(project(pointAlong(out, m, 1.75)));
const offTrack = p => Math.min(...track.map(q => apart(p, q)));

test('a tram stays on its track all the way round a bend', () => {
  for (let m = 20; m < out.at(-1)[2] - 20; m += 1) {
    const parts = bodies(out, m);
    assert.equal(parts.length, 5);
    for (const b of parts) {
      for (const s of [-1, 1]) assert.ok(offTrack(end(b, s)) < .15, `an end at ${m}`);
      assert.ok(offTrack([b.x, b.z]) < .7, `a middle at ${m}`);
    }
    parts.slice(1).forEach((b, i) => assert.ok(apart(end(parts[i], -1), end(b, 1)) < 1e-6, 'the modules hang together'));
    assert.ok(Math.abs(parts.reduce((sum, b) => sum + b.length, 0) - 32) < 1e-9);
  }
});

test('trams on the two tracks of a bend do not touch', () => {
  const whole = out.at(-1)[2];
  for (let a = 20; a < whole - 20; a += 2) for (let b = Math.max(20, whole - a - 34); b < Math.min(whole - 20, whole - a + 34); b += 2)
    for (const p of bodies(out, a)) for (const q of bodies(back, b)) assert.equal(bodyOverlap(p, q, 0), 0, `${a} ${b}`);
});

test('no part of a tram jumps while it goes on, also over the ends of its line', () => {
  let before;
  for (let m = 0; m <= out.at(-1)[2]; m += .25) {
    const parts = bodies(out, m);
    before?.forEach((b, i) => { for (const s of [-1, 1]) assert.ok(apart(end(b, s), end(parts[i], s)) < .4, `${m}`); });
    before = parts;
  }
  const [first] = bodies(out, out.at(-1)[2]), last = bodies(out, 0).at(-1);
  assert.ok(end(first, 1)[1] > 115, 'the nose is beyond the end');
  assert.ok(end(last, -1)[0] < -15, 'the tail is before the start');
});

test('the model is where the footprints are', () => {
  const {lengths, gap} = tramModules(tram);
  for (const m of [40, 85, 95, 105, 120]) {
    // The same tree of articulations as in vehicle-fleet.js tramTemplate.
    const rig = transitRig(state(out, m), tram), root = new T.Group(), modules = [];
    const [x, z] = project(rig.xy);
    root.position.set(x, 0, z);root.rotation.y = rig.xy[2];
    let parent = root, front = 16;
    lengths.forEach((length, i) => {
      const module = new T.Group();module.position.x = front - length / 2;parent.add(module);modules.push(module);
      if (i === lengths.length - 1) return;
      const joint = new T.Group();joint.position.x = front - length - gap / 2;joint.rotation.y = rig.bends[i];
      parent.add(joint);parent = joint;front = -gap / 2;
    });
    root.updateMatrixWorld(true);
    bodies(out, m).forEach((b, i) => {
      const at = new T.Vector3().setFromMatrixPosition(modules[i].matrixWorld);
      assert.ok(apart([at.x, at.z], [b.x, b.z]) < gap / 4 + 1e-6, `module ${i} at ${m}`);
    });
  }
});

test('the planner, the screen and a lane path agree', () => {
  const s = state(out, 95), xyAt = m => pointAlong(out, m, 1.75);
  assert.deepEqual(transitStaticFootprints(s, tram, project), bodies(out, 95));
  bodies(out, 95, {xyAt}).forEach((b, i) => assert.ok(apart([b.x, b.z], [bodies(out, 95)[i].x, bodies(out, 95)[i].z]) < .05));
  const rig = transitRig(s, tram);
  assert.equal(transitRig({...s, rig}, tram), rig, 'a rig is made once');
  assert.equal(interpolateTransitRig(rig, rig, .5), undefined, 'between two ticks it is put on the track again');
});

test('only a tram on its way has modules on the track', () => {
  const shifted = bodies(out, 40, {xy: [lon(40), lat(6), 0]});
  assert.ok(Math.abs(shifted[2].z - 6) < .3, 'the whole tram is beside the track');
  assert.equal(bodies(out, 95, {transfer: true}).length, 2);
  assert.equal(bodies(out, 95, {turnBend: .1}).length, 2);
  assert.equal(transitFootprints(state(out, 95), {length: 18, joint: true}, project).length, 2);
  assert.equal(transitFootprints(state(out, 95), {length: 12}, project).length, 1);
});
