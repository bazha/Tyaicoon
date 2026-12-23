// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {levelPeopleAt, createLevelPeople} from '../src/level-people.js';

const site = {id:'fictional', x:0,z:0,dx:1,dz:0,stop:16,width:8,walkSide:1,walkers:8};
const windows = [[100,140],[220,260]];
test('walkers wait behind the lines and cross after release in both directions', () => {
  let waiting = 0, crossing = 0;
  const directions = new Set();
  for (let time = 0; time < 300; time += .25) {
    for (const p of levelPeopleAt(site, {time, windows})) {
      if (p.waiting) {
        waiting++;
        assert.ok(Math.abs(p.distance) >= site.stop);
        assert.equal(p.moving, false);
      }
      if (p.crossing) {
        crossing++;
        directions.add(p.heading);
        assert.ok(!windows.some(([a,b]) => time >= a && time < b));
      }
    }
  }
  assert.ok(waiting && crossing);
  assert.equal(directions.size, 2);
});
test('a closure forms spaced queues on both approaches and releases in stages', () => {
  const held = {time:180, windows:[[30,200]]};
  const people = levelPeopleAt(site, held);
  const waiting = people.filter(p => p.waiting);
  assert.ok(waiting.some(p => p.distance < 0));
  assert.ok(waiting.some(p => p.distance > 0));
  for (const sign of [-1,1]) {
    const positions = waiting.filter(p => Math.sign(p.distance) === sign)
      .map(p => Math.abs(p.distance)).sort((a,b) => a-b);
    for (let i=1;i<positions.length;i++) assert.ok(positions[i]-positions[i-1] >= 1);
  }
  const released = levelPeopleAt(site, {time:201, windows:held.windows});
  assert.ok(released.some(p => p.waiting));
  assert.ok(released.some(p => p.moving));
});
test('seeking is deterministic and position stays continuous', () => {
  const at = time => levelPeopleAt(site, {time, windows});
  assert.deepEqual(at(83), at(83));
  for (let t = 0; t < 300; t += .1) {
    const next = new Map(at(t + .1).map(p => [p.id,p]));
    for (const p of at(t)) {
      const q = next.get(p.id);
      if (q) assert.ok(Math.abs(q.distance - p.distance) <= .16);
    }
  }
});
test('renderer updates and releases its scene resources', () => {
  const scene = new THREE.Scene();
  const people = createLevelPeople({scene, model:{elevation:()=>0}, site, phone:true});
  const counts = people.update({time:110,windows});
  assert.equal(counts.total, site.walkers);
  assert.ok(counts.waiting > 0);
  people.dispose();
  assert.equal(scene.children.length, 0);
});
