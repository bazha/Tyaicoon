// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {prepareDemo,demoState,createRailDemos} from '../src/rail-demo.js';
import {railGrade} from '../src/rail-journey.js';

const model={project:p=>p,unproject:(x,z)=>[x,z],elevation:()=>0};
const track=[[0,0],[300,0],[600,10]];
const sample={id:'quay',kind:'freight',cars:7,line:'port',end:2,date:'2026-03-03',start:'10:00:00',duration:70};

test('a through movement never opens doors or extrapolates beyond reviewed rail',()=>{
  for (const kind of ['freight','sleeper']) {
    const run=prepareDemo({...sample,kind},track,model);
    assert.equal(demoState(run,0).distance,run.length/2);
    assert.ok(Math.abs(demoState(run,run.finish).distance + run.length/2 - run.path.length)<1e-8);
    const mid=demoState(run,run.start+35);
    assert.equal(mid.doorOpen,0);
    assert.deepEqual(mid,demoState(run,run.start+35));
    assert.equal(mid.fraction,.5);
  }
  assert.throws(()=>prepareDemo({...sample,cars:20,end:1},track,model),/exceeds/);
});

test('bridge grade follows banks and blends back into local ground',()=>{
  const ground={...model,elevation:(x,z)=>x>10 && x<90 ? -4 : 0};
  const deck=railGrade(ground,[{ends:[[0,0],[100,0]],lift:.63}]);
  assert.ok(Math.abs(deck.elevation(50,0)-.63)<.00001);
  assert.equal(deck.elevation(50,20),-4);
  assert.equal(deck.elevation(-25,0),.315);
  assert.equal(deck.elevation(150,0),0);
  assert.equal(railGrade(ground,[]),ground);
});

test('explicit launch, camera detach, terminal pause, rewind and cleanup',()=>{
  let t=0, rate=1, pose;
  const scene=new THREE.Scene();
  const clock={serviceDate:()=>sample.date,localSeconds:()=>t,playAt:(_,s,r)=>{t=s;rate=r;}};
  const controls=Object.assign(new THREE.EventDispatcher(),{pose:()=>({}),flyTo:p=>{pose=p;}});
  const demos=createRailDemos({network:{demonstrations:[sample],tracks:{port:track}},
    scene,clock,model,controls,showBoard:false,night:()=>0});
  assert.equal(scene.children.length,0);
  const camera={aspect:1.6};
  demos.play(demos.runs[0]);demos.tick(camera);
  assert.equal(rate,8);
  assert.ok(Number.isFinite(pose.azimuth));
  controls.dispatchEvent({type:'input'});
  assert.equal(demos.tracking,false);
  t+=71;demos.tick(camera);
  assert.equal(rate,0);
  assert.equal(demos.stats().finished,true);
  t-=30;demos.tick(camera);
  assert.equal(demos.stats().finished,false);
  demos.dispose();
  assert.equal(scene.children.length,0);
});
