// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import {journeyPath,expandRailNetwork} from '../src/rail-journey.js';
import {crossingState,prepareCrossing} from '../src/level-crossing.js';

const model={project:p=>p,unproject:(x,z)=>[x,z],elevation:()=>0};
const profile={line:'quay',point:[0,0],width:6,road:[[0,-50],[0,0],[0,50]]};
const date='2026-03-03';
function train(number,seconds,length_m,z=0,reverse=false) {
  const track=[[-1000,z],[0,z],[1000,z]];
  const path=journeyPath(reverse?track.reverse():track,model);
  const stops=[0,2000].map(at=>({at,call:{pass:true,arrival:seconds+at/10,departure:seconds+at/10}}));
  return {line:'quay',path,date,number,stops,consist:{length_m}};
}

test('replay warning, lowering, long freight tail, reopening and date changes',()=>{
  const site=prepareCrossing(profile,[train('freight',100,300)],model);
  const at=t=>crossingState(site,date,t);
  const {start,end}=site.events[0];
  assert.ok(Math.abs(start-160.5)<.001 && Math.abs(end-223.5)<.001);
  assert.equal(at(start).arm,0);
  assert.ok(at(start).closed);
  assert.equal(at(start+7).arm,.5);
  assert.equal(at(216).arm,1);
  assert.equal(at(end-2.5).arm,.5);
  assert.equal(at(end).closed,false);
  assert.equal(at(200).arm,1);
  assert.equal(crossingState(site,'2026-03-04',200).closed,false);
});

test('one continuous hold across opposing trains and no closures for a short working',()=>{
  const short=train('short',125,40);
  short.path=journeyPath([[-1000,0],[-250,0]],model);
  const site=prepareCrossing(profile,[train('A',100,40),train('B',132,60,-5,true),short],model);
  assert.equal(site.events.length,1);
  assert.deepEqual(site.events[0].numbers,['A','B']);
  assert.equal(site.rails.length,2);
  assert.equal(site.z,-2.5);
  assert.equal(crossingState(site,date,219).arm,1);
  assert.equal(crossingState(site,date,250).closed,false);
});

test('reviewed crossing vertices override schematic track spacing locally',()=>{
  const tracks={quay:[[-1000,0],[0,0],[1000,0]]};
  const crossings=[{...profile,alignments:[{runningOffset:-9,point:[0,5]}]}];
  const journeys=[{line:'quay',runningOffset:-9,start:0,end:2,stops:[]}];
  const {tracks:[line]}=expandRailNetwork({tracks,crossings,journeys},[],model);
  assert.ok(line.some(([x,z])=>x===0 && z===5));
  assert.deepEqual(line[0],[-1000,9]);
  assert.deepEqual(line.at(-1),[1000,9]);
});

test('daily simulated trains reserve crossings on the selected weekend', () => {
  const site=prepareCrossing(profile,[{...train('A',100,40),repeatDaily:true}],model);
  assert.equal(crossingState(site,'2026-03-07',200).closed,true);
  assert.equal(crossingState(site,'2026-03-08',200).closed,true);
  assert.equal(crossingState(site,'2026-03-08',250).closed,false);
});
