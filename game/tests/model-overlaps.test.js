// SPDX-License-Identifier: GPL-3.0-or-later
// Models settled by the build (harness/model_overlaps.py) at the levels of detail the viewer draws: wherever small elements
// are left out, what they covered is still there. Skipped where the project's Python is not available.
import assert from 'node:assert/strict';
import test from 'node:test';
import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import * as THREE from 'three';
import {MeshBVH} from 'three-mesh-bvh';
import {landmarkGeometry} from '../src/architecture.js';
import {modelFlicker} from '../src/flicker-audit.js';

const root = fileURLToPath(new URL('../..', import.meta.url));
const python = ['.venv/bin/python', 'python3'].map(p => p.startsWith('.') ? root + p : p).find(p => !p.includes('/') || existsSync(p));

const MODELS = `
import json
from harness.architecture import Model
from harness.model_overlaps import settle
roof = Model()
roof.box((0, 2, 0), (12, 4, 12), "#888888")
for x in range(-5, 5):
    for z in range(-5, 5):
        roof.box((x + .5, 3.8, z + .5), (.96, .4, .96), "#225577")
wall = Model()
wall.box((0, 3, 0), (10, 6, 8), "#c8b89a")
for x in range(-4, 5, 2):
    for y in (1.5, 4):
        wall.box((x, y, 3.955), (1.2, 1.5, .1), "#f4f1ea")
        wall.box((x, y, 3.96), (1, 1.3, .1), "#39434a")
panel = Model()
panel.box((0, 2, 0), (4, 4, .012), "#c8b89a")
panel.box((.4, 2, .003), (.4, 2, .006), "#39434a")
panel.box((0, 2.4, -.003), (2, .4, .006), "#39434a")
print(json.dumps([[m.parts, settle(m.parts)] for m in (roof, wall, panel)]))`;
const models = python ? JSON.parse(execFileSync(python, ['-c', MODELS], {cwd: root})) : [];

// What is drawn of a model: as an HLOD parent that drops small parts, or as a tiered leaf up to a tier.
function drawn(parts, {dropBelow = 0, tier = null}) {
  const {geometry, tiers} = landmarkGeometry({target: 'm', origin: [0, 0], parts}, () => [0, 0], () => 0, [0, 0], {dropBelow, tiers: tier !== null});
  if (tiers) geometry.setIndex(new THREE.BufferAttribute(geometry.getIndex().array.slice(0, 3 * tiers.counts.slice(0, tier + 1).reduce((a, b) => a + b)), 1));
  return new MeshBVH(geometry);
}
// How much deeper than before the first thing is that a line of sight meets, at the worst of a grid of them; Infinity for a hole.
function deepest(before, after, from) {
  const toward = new THREE.Vector3(...from).normalize(), u = new THREE.Vector3(1, 0, 0), v = new THREE.Vector3().crossVectors(toward, u).normalize();
  let worst = 0;
  for (let i = -30; i <= 30; i++) for (let j = -30; j <= 30; j++) {
    const ray = new THREE.Ray(new THREE.Vector3(0, 2, 0).addScaledVector(toward, 40).addScaledVector(u, i * .217).addScaledVector(v, j * .211), toward.clone().negate());
    const was = before.raycastFirst(ray, THREE.DoubleSide);
    if (was) worst = Math.max(worst, (after.raycastFirst(ray, THREE.DoubleSide)?.distance ?? Infinity) - was.distance);
  }
  return worst;
}
const LEVELS = [{}, ...[.5, 1, 2].map(dropBelow => ({dropBelow})), ...[0, 1, 2, 3, 4, 5, 6].map(tier => ({tier}))];

for (const [k, name] of ['a roof under a hundred small details', 'a wall under window frames and panes', 'a thin panel between crossing strips'].entries()) {
  test(`${name} has no hole at any level of detail`, {skip: !python}, () => {
    const [parts, settled] = models[k];
    const flickering = shapes => modelFlicker({target: 'm', origin: [0, 0], parts: shapes}).reduce((sum, {area}) => sum + area, 0);
    assert.ok(flickering(parts) > .5);
    // In a panel of 12 mm nothing can be 10 mm from both of its sides: there some is left.
    assert.ok(flickering(settled) <= (k === 2 ? .25 * flickering(parts) : 0), `${flickering(settled)}`);
    for (const level of LEVELS) {
      const before = drawn(parts, level), after = drawn(settled, level);
      for (const from of [[0, 1, 0], [0, 0, 1], [.3, .6, 1]]) {
        const depth = deepest(before, after, from);
        assert.ok(depth < .04, `${JSON.stringify(level)} from ${from}: ${depth}`);
      }
    }
  });
}

test('a line of sight through the crossing meets the panel at every tier', {skip: !python}, () => {
  for (const level of LEVELS) for (const [x, y] of [[.401, 2.4], [.22, 2.22], [.58, 2.58]]) {
    const hit = drawn(models[2][1], level).raycastFirst(new THREE.Ray(new THREE.Vector3(x, y, 1), new THREE.Vector3(0, 0, -1)), THREE.DoubleSide);
    assert.ok(hit && Math.abs(hit.point.z) < .0061, `${JSON.stringify(level)} at ${x}, ${y}`);
  }
});

test('the roof covers what it did for a parent and for every tier of a leaf', {skip: !python}, () => {
  const [, settled] = models[0];
  for (const level of LEVELS) {
    const {geometry} = drawn(settled, level), at = geometry.getAttribute('position'), index = geometry.getIndex().array;
    let area = 0;
    for (let i = 0; i < index.length; i += 3) {
      const [a, b, c] = [0, 1, 2].map(n => new THREE.Vector3().fromBufferAttribute(at, index[i + n]));
      // Seen from above, the floors of the hollows 15 mm down included.
      if (Math.min(a.y, b.y, c.y) > 3.98 && Math.abs(a.y - b.y) + Math.abs(a.y - c.y) < 1e-4) area += b.sub(a).cross(c.sub(a)).y / 2;
    }
    assert.ok(area > 143.99, `${JSON.stringify(level)}: ${area}`);
  }
});
