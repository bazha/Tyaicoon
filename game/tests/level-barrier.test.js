// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createLevelBarrier } from '../src/level-barrier.js';

const site = { id: 'test', x: 10, z: 20, dx: 1, dz: 0, stop: 16, width: 8, barrier: 'half',
  deckY: 0.2, trackSpan: 7 };
const model = { elevation: () => 1 };

test('half barriers cover the right inbound lanes and raise vertically', () => {
  const scene = new THREE.Scene();
  const crossing = createLevelBarrier({ scene, model, site });
  const arms = crossing.group.children.filter(child => child.isGroup);
  assert.equal(arms.length, 2);
  assert.ok(arms[0].position.x < 0 && arms[0].position.z > 0);
  assert.ok(arms[1].position.x > 0 && arms[1].position.z < 0);
  for (const arm of arms) {
    const sign = Math.sign(arm.position.x);
    assert.ok(Math.abs(arm.rotation.x + sign * Math.PI/2) < 1e-8);
  }
  crossing.update({ arm: 1, warning: true, time: 0 });
  for (const arm of arms) assert.equal(Math.abs(arm.rotation.x), 0);
  const lenses = new Set();
  crossing.group.traverse(o => {
    if (o.isMesh && o.material.emissive?.getHex() === 0xff2411) lenses.add(o.material);
  });
  assert.equal(lenses.size, 2);
  assert.deepEqual([...lenses].map(m => m.emissiveIntensity).sort(), [0, 2.3]);
  crossing.update({ arm: 0.5, warning: true, time: 0.5 });
  for (const arm of arms) assert.ok(Math.abs(Math.abs(arm.rotation.x) - Math.PI/4) < 1e-8);
  assert.deepEqual([...lenses].map(m => m.emissiveIntensity), [0, 2.3]);
  crossing.update({ warning: false });
  for (const lens of lenses) assert.equal(lens.emissiveIntensity, 0);
  crossing.dispose();
  assert.equal(scene.children.length, 0);
});

test('passive and unknown crossings have no moving arms', () => {
  for (const barrier of ['no', 'unknown']) {
    const scene = new THREE.Scene();
    const crossing = createLevelBarrier({ scene, model, site: { ...site, barrier, dx: 0, dz: 1 } });
    assert.equal(crossing.group.children.filter(child => child.isGroup).length, 0);
    assert.ok(Math.abs(crossing.group.rotation.y + Math.PI/2) < 1e-8);
    crossing.update({ arm: 1, warning: true });
    crossing.dispose();
  }
});

test('rail panels and stop bars follow the road terrain', () => {
  const scene = new THREE.Scene();
  const crossing = createLevelBarrier({ scene, model: { elevation: (x, z) => x*0.02 + z*0.03 },
    site: { ...site, rails: [{ along: 0, dx: 0, dz: -1 }] } });
  const meshes = crossing.group.children.filter(o => o.isMesh);
  const rail = meshes.find(o => o.material.metalness === 0.7);
  assert.ok(rail);
  const p = rail.geometry.attributes.position;
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), z = p.getZ(i);
    assert.ok(Math.abs(p.getY(i) - ((x+site.x)*0.02 + (z+site.z)*0.03 + 0.725)) < 1e-5);
  }
  assert.ok(Math.abs(p.getZ(0) + site.width/2) < 1e-5);
  crossing.dispose();
});

test('optional asphalt follows the mapped approach beneath the rails and stops at 100 m', () => {
  const scene=new THREE.Scene();
  const crossing=createLevelBarrier({scene,model:{...model,project:p=>p},
    site:{...site,road:[[-200,20],[10,20],[240,20]],approachSurface:true}});
  const mesh=crossing.group.children.find(o=>o.material?.color.getHex()===0x34363e);
  mesh.geometry.computeBoundingBox();
  const box=mesh.geometry.boundingBox;
  assert.equal(box.min.x,-100);
  assert.equal(box.max.x,100);
  assert.ok(Math.abs(box.max.y-1.58)<.001);
  assert.ok(mesh.geometry.attributes.normal.getY(0)>.99);
  crossing.dispose();
});
