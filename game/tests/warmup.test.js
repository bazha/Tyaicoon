import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {answerFirst, loadingOver} from '../src/turns.js';
import {installWarmup, warmObjects} from '../src/warmup.js';

const calls = [], scene = new THREE.Scene();
const record = kind => (root, camera, target) => {
  const names = [];
  root.traverse(object => names.push(object.name));
  calls.push([kind, target === scene ? 'main' : 'shadow', ...names]);
};
globalThis.requestIdleCallback = () => {};   // no idle time: the endless link check stops there
installWarmup({scene, camera: new THREE.PerspectiveCamera(), renderer: {
  debug: {}, info: {programs: []}, getContext: () => ({isContextLost: () => false}), getRenderTarget: () => null, setRenderTarget() {},
  compile: record('compile'), compileAsync: async (...args) => record('compileAsync')(...args)}});
const add = (name, material = new THREE.MeshBasicMaterial()) => {
  const mesh = new THREE.Mesh(new THREE.BufferGeometry(), material);
  mesh.name = name;
  mesh.castShadow = true;
  scene.add(mesh);
  return mesh;
};

test('without turns every new program is handed over at once', async () => {
  add('a'); add('b');
  const warmed = warmObjects(scene, () => calls.push('submitted'));
  assert.deepEqual(calls.splice(0), [['compileAsync', 'main', 'a', 'b'], ['compileAsync', 'shadow', 'a', 'b'], 'submitted']);
  await warmed;
});

test('in turns the same programs are handed over one object at a time, then waited for together', async () => {
  answerFirst(new EventTarget());
  add('c'); add('d');
  await warmObjects(scene, () => calls.push('submitted'));
  assert.deepEqual(calls.splice(0), [['compile', 'main', 'c'], ['compile', 'main', 'd'], ['compile', 'shadow', 'c'], ['compile', 'shadow', 'd'],
    ['compileAsync', 'main', 'c', 'd'], ['compileAsync', 'shadow', 'c', 'd'], 'submitted']);
});

test('an object that leaves between two turns is passed over, and the next one like it is not', async () => {
  add('e');
  const gone = add('f'), warmed = warmObjects(scene);
  gone.removeFromParent();
  await warmed;
  assert.deepEqual(calls.splice(0).flat().filter(name => name === 'f'), []);
  add('g', gone.material);
  await warmObjects(scene);
  assert.deepEqual(calls.splice(0)[0], ['compile', 'main', 'g']);
});

test('once loading is over new programs are handed over at once again, and those already in turns arrive', async () => {
  add('h'); add('i');
  const loading = warmObjects(scene);
  loadingOver();
  const tile = new THREE.Group();
  tile.add(add('j'), add('k'));
  const arrived = warmObjects(tile);
  assert.deepEqual(calls.splice(0), [['compileAsync', 'main', 'j', 'k'], ['compileAsync', 'shadow', 'j', 'k']]);
  await Promise.all([loading, arrived]);
  assert.deepEqual(calls.splice(0).slice(-2), [['compileAsync', 'main', 'h', 'i'], ['compileAsync', 'shadow', 'h', 'i']]);
});
