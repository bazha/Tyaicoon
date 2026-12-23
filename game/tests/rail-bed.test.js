import test from 'node:test';
import assert from 'node:assert/strict';
import {railBed, RAIL_TOP} from '../src/rail-bed.js';

const output = () => ({rail: [], railMetal: [], railHead: [], railTie: []});

test('raised rail heads preserve the train datum and mapped gauge', () => {
  const out = output();
  railBed([[0,0],[20,0]], () => 10, 1520, true, out);
  const heights = out.railHead.filter((_,i) => i%3 === 1);
  assert.ok(heights.every(h => Math.abs(h - (10 + RAIL_TOP)) < 1e-8));
  const cross = out.railHead.filter((_,i) => i%3 === 2);
  assert.ok(Math.abs((Math.min(...cross) + Math.max(...cross))/2) < 1e-8);
  assert.ok(Math.abs(Math.max(...cross) - (1.52/2 + .0575)) < 1e-8);
  assert.ok(out.railTie.length > 0 && out.railMetal.length > 0);
});

test('coarse parents retain the ballast and omit subpixel track details', () => {
  const out = output();
  railBed([[0,0],[0,20]], () => 0, null, false, out);
  assert.ok(out.rail.length > 0);
  assert.equal(out.railHead.length + out.railMetal.length + out.railTie.length, 0);
});

test('adjacent curved sections share the same rail ends when streamed separately', () => {
  const full = output(), first = output(), second = output();
  const points = [[0,0],[10,0],[20,5]];
  // The shared normal is computed from the neighbouring mapped points.
  const norm = Math.hypot(20,5);
  const shared = [5/norm,-20/norm];
  railBed(points, () => 0, 1520, true, full);
  railBed(points.slice(0,2), () => 0, 1520, true, first, {normals:[[0,-1],shared]});
  const end = [5/Math.hypot(10,5),-10/Math.hypot(10,5)];
  railBed(points.slice(1), () => 0, 1520, true, second, {normals:[shared,end], distance:10});
  const vertices = arr => Array.from({length:arr.length/3}, (_,i) => arr.slice(i*3,i*3+3));
  const atJoin = arr => vertices(arr).filter(([x]) => x > 9.7 && x < 10.3).map(p=>p.map(v=>v.toFixed(5)).join(','));
  const all = new Set(atJoin(full.railHead));
  assert.ok(atJoin(first.railHead).every(p=>all.has(p)));
  assert.ok(atJoin(second.railHead).every(p=>all.has(p)));
  assert.ok(atJoin(first.railHead).some(p=>new Set(atJoin(second.railHead)).has(p)));
});

test('streamed rail follows replacement terrain, shares overlapping edges and frees distant cells', async () => {
  const {createJourneyRails} = await import('../src/rail-corridor.js');
  const {Scene} = await import('three');
  const scene = new Scene();
  let y=2, reads=0;
  const model = {project:p=>p, elevation:()=>{reads++;return y;}};
  const line=[[0,0],[100,0]];
  const layer=createJourneyRails({scene,model,tracks:[line,line]});
  layer.tick(0,0);
  assert.equal(scene.children.length,1);
  assert.ok(reads<50);
  const first=scene.children[0];
  const base=first.children[0].geometry.attributes.position.getY(0);
  y=5;
  layer.tick(50,0);
  assert.ok(Math.abs(scene.children[0].children[0].geometry.attributes.position.getY(0)-base-3)<.001);
  layer.tick(1000,0);
  assert.equal(scene.children.length,0);
  layer.dispose();
});
