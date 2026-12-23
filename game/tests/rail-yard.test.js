// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'vite';
import {Scene} from 'three';
import {stationTrack, platformTrack} from '../src/rail-service.js';

const model = {project:p => p, elevation:()=>0};
const call = (number, trackIndex) => ({
  number, trackIndex, arrival:'10:00:00', departure:'10:02:00',
  direction:1, kind:'origin', destination:'East'
});
const profile = {
  id:'yard', name:'Yard', date:'2026-01-01', side:1,
  track:[[0,-100],[0,100]], stop:[0,0], tracks:[0,-9,-18],
  crowd:4, calls:[call('A',0),call('B',1),call('C',2)]
};

test('parallel platform frames retain the station direction and elevation', () => {
  const station = {profile, track:stationTrack(profile, model)};
  for (let i=0; i<3; i++) {
    const p = platformTrack(station, i).pose(12);
    assert.deepEqual(p, {x:i ? -9*i : 0,z:12,y:.34,yaw:0});
  }
});

test('concurrent local services, seeks and station disposal', async () => {
  const server = await createServer({configFile:false, root:new URL('..', import.meta.url).pathname,
    server:{middlewareMode:true, hmr:false, ws:false}, optimizeDeps:{noDiscovery:true, include:[]}, appType:'custom'});
  try {
    const {createRailLayer, nearbyJourneys} = await server.ssrLoadModule('/src/rail-station.js');
    const scene = new Scene();
    let time = 36010;
    const clock = {localSeconds:()=>time, serviceDate:()=>profile.date, playAt:()=>{}};
    const controls = {target:{x:0,z:0}, addEventListener(){}, removeEventListener(){}};
    const layer = createRailLayer({profiles:[profile],scene,model,clock,controls,phone:true});
    const camera = {position:{x:0,y:5,z:0},aspect:1};
    layer.tick(camera);
    const {trains,people} = layer.stats();
    assert.equal(trains.length,3);
    assert.deepEqual(trains.map(t=>t.trackIndex), [0,1,2]);
    assert.deepEqual(trains.map(t=>t.x), [0,-9,-18]);
    assert.equal(people.total,12);
    time = 37000;
    layer.tick(camera);
    assert.equal(layer.stats().trains.length,0);
    controls.target.x = 2000;
    layer.tick(camera);
    assert.equal(scene.children.length,0);
    layer.dispose();
    const candidates = Array.from({length:9}, (_,i)=>({trip:{number:String(i)},state:{x:i*10,z:0}}));
    const selected = nearbyJourneys(candidates, {x:0,z:0}, 3, 100, candidates[8].trip);
    assert.equal(selected.length,3);
    assert.equal(selected[0].trip,candidates[8].trip);
  } finally {
    await server.close();
  }
});


test('connected services coexist and Ride starts during origin boarding', async () => {
  const server = await createServer({configFile:false, root:new URL('..', import.meta.url).pathname,
    server:{middlewareMode:true, hmr:false, ws:false}, optimizeDeps:{noDiscovery:true, include:[]}, appType:'custom'});
  try {
    const {createRailLayer} = await server.ssrLoadModule('/src/rail-station.js');
    const end = {...profile, id:'end', track:[[0,900],[0,1100]],stop:[0,1000],
      calls:['A','B'].map((number,i)=>({...call(number,i),arrival:'10:05:00',departure:'10:05:30',kind:'terminal'}))};
    const start = {...profile, calls:['A','B'].map((number,i)=>({...call(number,i),arrival:'09:45:00'}))};
    const journeys = ['A','B'].map((number,i)=>({
      number,date:profile.date,consist:{style:i ? 'regional' : 'dmu',family:i ? 'regional' : 'single',cars:1},
      track:[[-9*i,0],[-9*i,1000]],stops:[{station:'yard',at:0},{station:'end',at:1}]
    }));
    const scene = new Scene();
    let time = 36010, played;
    const clock = {localSeconds:()=>time,serviceDate:()=>profile.date,playAt:(...args)=>{played=args;}};
    const controls = {target:{x:0,z:0},addEventListener(){},removeEventListener(){},flyTo(){}};
    const layer = createRailLayer({profiles:[start,end],journeys,scene,model,clock,controls,phone:true});
    const camera = {position:{x:0,y:5,z:0},aspect:1};
    layer.tick(camera);
    assert.deepEqual(layer.stats().trains.map(t=>t.family), ['single','regional']);
    assert.deepEqual(layer.stats().trains.map(t=>t.people), [4,4]);
    assert.equal(layer.ride('B'),true);
    assert.deepEqual(played,[profile.date,36120-60,8]);
    time = 36200;
    layer.tick(camera);
    assert.equal(layer.stats().journey.number,'B');
    assert.equal(layer.tracking,true);
    layer.dispose();
    assert.equal(scene.children.length,0);
  } finally {
    await server.close();
  }
});
