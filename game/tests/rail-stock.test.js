// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {createRailTrain} from '../src/rail-train.js';

test('730ML follows three independent car chords and retains a straight middle car', () => {
  const train = createRailTrain({scene: new THREE.Scene(), profile: {consist: {family: '730ml'}, side: 1}});
  const samples = [];
  train.update(z => { samples.push(z); return {x: 0, y: 0, z, yaw: 0}; });
  assert.deepEqual(samples, [-26,-14,-6,6,14,26]);
  assert.equal(train.group.children.find(m => m.name === 'middle:shell').count, 1);
  assert.equal(train.group.children.find(m => m.name === 'windshield:cab').count, 2);
  assert.ok(train.group.children.find(m => m.name === 'lettering:lettering'));
  train.dispose();
});

test('CityElefant has a taller body and two saloon window levels', () => {
  const train = createRailTrain({scene: new THREE.Scene(), profile: {consist: {family: 'ej575'}}});
  train.update(z => ({x: 0, y: 0, z, yaw: 0}));
  const shell = train.group.children.find(m => m.name === 'body:shell');
  shell.geometry.computeBoundingBox();
  assert.ok(Math.abs(shell.geometry.boundingBox.max.y - 4.65) < .001);
  const glass = train.group.children.find(m => m.name === 'box:glass');
  assert.ok(glass.count > 60);
  assert.ok(train.group.children.length < 20);
  train.dispose();
});

test('FLIRT uses three cars, a swept single windscreen and roof contact equipment', () => {
  const train = createRailTrain({scene: new THREE.Scene(), profile: {consist: {family: 'flirt'}}});
  const samples = [];
  train.update(z => { samples.push(z); return {x: 0, y: 0, z, yaw: 0}; });
  assert.deepEqual(samples, [-26,-14,-6,6,14,26]);
  const shell = train.group.children.find(m => m.name === 'body:shell');
  const p = shell.geometry.getAttribute('position');
  assert.ok(Array.from({length: p.count}, (_, i) => p.getZ(i)).some(z => Math.abs(z - 8.8) < .001));
  assert.ok(train.group.children.find(m => m.name === 'box:steel').count > 30);
  assert.ok(train.group.children.length < 20);
  train.dispose();
});

test('evening lights warm the saloon while cab glazing remains dark', () => {
  let night = 0;
  const train = createRailTrain({scene:new THREE.Scene(), night:() => night});
  const pose = z => ({x:0,y:0,z,yaw:0});
  train.update(pose);
  const material = name => train.group.children.find(m => m.name === name).material;
  assert.equal(material('box:glass').emissiveIntensity,0);
  night = 1;
  train.update(pose);
  assert.ok(material('box:glass').emissiveIntensity > .4);
  assert.equal(material('windshield:cab').emissive.getHex(),0);
  train.dispose();
});
