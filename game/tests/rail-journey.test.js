// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import {journeyPath, journeyMotion, prepareJourneys, journeyState} from '../src/rail-journey.js';
import {stationTrack,timetable} from '../src/rail-service.js';

const model = {project:p=>p,elevation:(x,z)=>z/10};
const profiles = ['a','b','c'].map((id,i)=>({
  id,date:'2026-01-01',side:1,track:[[0,i*1000-60],[0,i*1000+60]],stop:[0,i*1000],
  calls:[{number:'7',arrival:`10:${String(i*5).padStart(2,'0')}:00`,departure:`10:${String(i*5).padStart(2,'0')}:30`},
    {number:'8',arrival:`11:${String((2-i)*5).padStart(2,'0')}:00`,departure:`11:${String((2-i)*5).padStart(2,'0')}:30`}]
}));
const stations = profiles.map(profile=>({profile,track:stationTrack(profile,model),
  centre:stationTrack(profile,model).pose(0),calls:timetable(profile)}));
const inputs = [
  {number:'7',date:'2026-01-01',track:[[0,0],[0,1000],[0,2000]],stops:[{station:'a',at:0},{station:'b',at:1},{station:'c',at:2}]},
  {number:'8',date:'2026-01-01',track:[[0,2000],[0,1000],[0,0]],stops:[{station:'c',at:0},{station:'b',at:1},{station:'a',at:2}]}
];
test('projected polyline follows bends and extends terminal heading',()=>{
  const path = journeyPath([[0,0],[0,10],[0,10],[10,10]],model);
  assert.deepEqual(path.marks,[0,10,10,20]);
  assert.equal(path.pose(15).x,5);
  assert.equal(path.pose(25).x,15);
  assert.equal(path.pose(-5).z,-5);
});
test('speed integration is continuous, monotone and seekable',()=>{
  let prev = 0;
  for (let t=0;t<=300;t+=.1) {
    const d = journeyMotion(1000,300,t);
    assert.ok(d >= prev-1e-8);
    prev=d;
  }
  assert.ok(Math.abs(prev-1000)<.01);
  assert.equal(journeyMotion(1000,2,2),1000);
  assert.ok(journeyMotion(1000,2,1)>0);
});
test('through and reverse journeys stop with doors towards their platforms',()=>{
  const trips = prepareJourneys(inputs,stations,model);
  assert.equal(trips.length,2);
  assert.equal(trips[0].stops[1].side,1);
  assert.equal(trips[1].stops[1].side,-1);
  const mid = journeyState(trips[0],36300+15);
  assert.equal(mid.distance,1000);
  assert.equal(mid.doorOpen,1);
  const moving = journeyState(trips[0],36150);
  assert.ok(moving.distance > 0 && moving.distance < 1000);
  assert.equal(moving.doorOpen,0);
  assert.deepEqual(journeyState(trips[0],36150),moving);
  assert.equal(journeyState(trips[0],35999),null);
  assert.equal(prepareJourneys([{...inputs[0],date:'other'}],stations,model).length,0);
});

test('a timed pass keeps its speed at the edge without a false passenger stop', () => {
  assert.ok(journeyMotion(1000,100,1,true,false)>9);
  assert.ok(journeyMotion(1000,100,99,false,true)<991);
  assert.equal(journeyMotion(1000,100,50,true,true),500);
  const [trip] = prepareJourneys([inputs[0]],stations,model);
  trip.stops.at(-1).call = {...trip.stops.at(-1).call,pass:true};
  const pass = journeyState(trip,36600);
  assert.equal(pass.phase,'Passing');
  assert.equal(pass.doorOpen,0);
});

test('accelerated train replay uses scheduled transit poses and restores normal tracking', async () => {
  const {withTimetableReplay}=await import('../src/transit-service.js');
  const source=id=>({ready:()=>id,active:()=>[id],state:(trip,t)=>[trip,t,id]});
  let replay=false;
  const index=withTimetableReplay(source('plan'),source('follow'),()=>replay);
  for (const [mode,expected] of [[false,'follow'],[true,'plan'],[false,'follow']]) {
    replay=mode;
    assert.equal(index.ready(10),expected);
    assert.deepEqual(index.active(10),[expected]);
    assert.deepEqual(index.state('trip',10),['trip',10,expected]);
  }
});

test('ride camera frames the whole train in portrait and softens switches', async () => {
  const {rideCamera}=await import('../src/rail-journey.js');
  const [trip] = prepareJourneys(inputs,stations,model);
  const state = journeyState(trip,36150);
  const desktop = rideCamera(trip,state,false,false);
  const portrait = rideCamera(trip,state,true,false);
  assert.ok(portrait.distance > 2*desktop.distance-1);
  const regional = rideCamera({...trip,consist:{style:"regional"}},state,true,false);
  assert.ok(regional.distance >= 1.65 * portrait.distance);
  assert.equal(rideCamera(trip,state,false,true).azimuth,undefined);
  assert.equal(portrait.target.x, state.x);
  assert.equal(portrait.target.z, state.z);
});

test('opposing trains follow distinct rails and reach their assigned platforms', async () => {
  const {expandRailNetwork} = await import('../src/rail-journey.js');
  const sites = profiles.map(p => ({...p,tracks:[0,-9],calls:p.calls.map((c,i) => ({...c,trackIndex:i}))}));
  const network = {tracks:{north:inputs[0].track},journeys:inputs.map((input,i) => ({
    ...input, line:'north', start:0, end:2, reverse:!!i, runningOffset:i ? -9 : 0
  }))};
  const frame = {...model, unproject:(x,z) => [x,z]};
  const {journeys,tracks} = expandRailNetwork(network,sites,frame);
  assert.equal(tracks.length,2);
  assert.deepEqual(expandRailNetwork(null,sites,frame),{tracks:[],journeys:[]});
  for (const [i,j] of journeys.entries()) {
    assert.equal(j.track[0][1], i ? 2000 : 0);
    for (const [k,s] of j.stops.entries()) assert.deepEqual(j.track[s.at],[i ? -9 : 0,(i ? 2-k : k)*1000]);
    assert.ok(j.track.every(p => p[0] === (i ? -9 : 0)));
  }
  sites[0].calls[1].trackIndex = 0;
  const turned = expandRailNetwork(network,sites,frame).journeys[1];
  assert.equal(turned.track.at(-1)[0],0);
  assert.ok(turned.track.some(([x]) => x < 0 && x > -9));
});
