// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { railPeopleAt, createRailPeople } from '../src/rail-people.js';

const profile = { crowd: 36, side: 1, platformHeight: 0.9, platformWidth: 3 };
const dmu = { ...profile, consist: { style: 'dmu', cars: 1 } };
const state = time => ({ time, arrival: 100, departure: 160, doorOpen: 1, phase: 0 });
const pose = z => ({ x: 0, y: 0, z, yaw: 0 });

test('stable seeks and bounded paths through the correct doors', () => {
  for (const config of [profile, dmu]) {
    const doors = config === dmu ? [-6.5, 6.5] : [-16, -4, 4, 16];
    for (let t = 0; t < 205; t += 0.25) {
      const people = railPeopleAt(config, state(t));
      assert.deepEqual(people, railPeopleAt(config, state(t)));
      assert.ok(people.length <= 36);
      for (const p of people) {
        assert.ok(Math.abs(p.z) <= 42);
        assert.ok(p.x >= 0.55 && p.x <= 4.65);
        if (p.x < 1.65) {
          assert.ok(doors.includes(p.z));
          assert.ok(t >= 105 && t <= 154);
        }
      }
    }
    assert.equal(railPeopleAt(config, state(200)).length, 0);
  }
});

test('origin, terminal and through have distinct flows and zero crowd is empty', () => {
  const opening = railPeopleAt(dmu, { ...state(108), kind: 'terminal' });
  assert.ok(opening.length && opening.every(p => p.alight));
  const origin = railPeopleAt(dmu, { ...state(110), kind: 'origin' });
  assert.ok(origin.length && origin.every(p => !p.alight));
  assert.deepEqual(railPeopleAt(dmu, { ...state(120), kind: 'through' }), railPeopleAt(dmu, state(120)));
  assert.deepEqual(railPeopleAt({ ...dmu, crowd: 0 }, state(120)), []);
  const waiting = railPeopleAt(dmu, state(120)).filter(p => !p.alight && !p.moving);
  assert.ok(waiting.length > 4);
  assert.equal(new Set(waiting.map(p => p.x + ',' + p.z)).size, waiting.length);
});

test('instancing respects side, visibility and disposal', () => {
  const scene = new THREE.Scene();
  const people = createRailPeople({ scene, profile: { ...dmu, side: -1 }, phone: true });
  const counts = people.update(pose, state(120), true);
  assert.ok(counts.total > 0);
  assert.equal(counts.total, counts.alighting + counts.boarding);
  const coat = people.root.children[0];
  const matrix = new THREE.Matrix4();
  coat.getMatrixAt(0, matrix);
  assert.ok(matrix.elements[12] < 0);
  assert.deepEqual(people.update(pose, state(120), false), { total: 0, alighting: 0, boarding: 0, waiting: 0 });
  assert.equal(people.root.visible, false);
  people.dispose();
  assert.equal(scene.children.length, 0);
});

test('queue approaches and vestibule crossings stay at walking speed', () => {
  for (const kind of ['origin', 'through', 'terminal']) {
    let previous = new Map();
    const dt = 0.05;
    for (let t = 0; t < 205; t += dt) {
      const current = new Map();
      for (const p of railPeopleAt(dmu, { ...state(t), kind })) {
        const last = previous.get(p.id);
        if (last) {
          const speed = Math.hypot(p.x - last.x, p.z - last.z) / dt;
          assert.ok(speed <= 1.8, `passenger ${p.id} moved at ${speed} m/s at ${t}`);
        }
        if (p.x < 1.65) assert.ok(t >= 105 && t <= 154);
        current.set(p.id, p);
      }
      previous = current;
    }
  }
});

test('gait eases at stops and instance transforms survive arbitrary seeks', () => {
  const scene = new THREE.Scene();
  const people = createRailPeople({ scene, profile: dmu, phone: true });
  const snapshot = time => {
    people.update(pose, state(time));
    return people.root.children.map(mesh => ({
      count: mesh.count,
      matrices: Array.from(mesh.instanceMatrix.array.slice(0, mesh.count * 16))
    }));
  };
  const first = snapshot(120);
  snapshot(142);
  assert.deepEqual(snapshot(120), first);
  let walking = 0, waiting = 0;
  for (let t = 20; t < 180; t += .1) {
    for (const p of railPeopleAt(dmu, state(t))) {
      assert.ok(p.motion >= 0 && p.motion <= 1);
      if (p.moving) walking++;
      else { waiting++; assert.equal(p.motion, 0); }
    }
  }
  assert.ok(walking && waiting);
  people.dispose();
});
