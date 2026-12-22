// SPDX-License-Identifier: GPL-3.0-or-later
import {explainWaits} from '../../src/traffic-drivers.js';
import {bodyOverlap,collisionIndex} from '../../src/traffic-collisions.js';
import {waitRecorder,waitRings} from '../../src/traffic-waits.js';

const MOVED_M=2;
// Runs the lane simulation `sim` (createTrafficState, without a worker) for `seconds` from `start` and reports who
// waited for whom. A car counts as standing since it last moved 2 m or changed lane.
//  cars, standing  at the end, and those of them standing for `long` seconds or more
//  entered         moves from one lane to the next over the run: the throughput
//  overlapSeconds  how long pairs of cars overlapped by more than 0.1 m, summed over the pairs
//  reasons         why the long-standing cars stand at the end: {reason: cars}
//  rings           groups that waited for one another in a ring for `ring` seconds or more, the longest first
export function measureWaits(sim,{start,seconds,long=90,ring=30}){
  const recorder=waitRecorder(),{drivers}=sim,anchor=new Map(),open=new Map(),rings=[];
  let entered=0,cars=[],overlap=0;
  const close=h=>{if(h.seconds>=ring)rings.push(h);};
  explainWaits(recorder);
  try{
    drivers.seekTo(start);
    for(let t=.5;t<=seconds;t+=.5){
      drivers.stepToward(start+t,Infinity);
      cars=sim.carsAt(drivers.tick);
      for(const c of cars){
        const a=anchor.get(c.id);
        if(a?.lane===c.lane && Math.abs(c.m-a.m)<=MOVED_M)continue;
        if(a && a.lane!==c.lane)entered++;
        anchor.set(c.id,{lane:c.lane,m:c.m,t});
      }
      const bodies=collisionIndex();
      const drawn=cars.map(({id,xy,dx,dz,length,width,lane})=>{
        const [x,z]=sim.net.project(xy);
        return {id,x,z,dx,dz,length,width,layer:sim.net.lanes.get(lane).layer??0};
      });
      for(const body of drawn)bodies.add(body);
      for(const body of drawn)for(const other of bodies.nearby(body))
        if(other.id>body.id && bodyOverlap(body,other,0)>.1)overlap+=.5;
      const now=new Set();
      for(const ids of waitRings(recorder.rows)){
        const key=ids.join(' ');
        now.add(key);
        const h=open.get(key) ?? {seconds:0,from:t};
        h.seconds=t-h.from+.5;h.cars=ids.map(id=>recorder.rows.get(id));
        open.set(key,h);
      }
      for(const [key,h] of open)if(!now.has(key)){close(h);open.delete(key);}
    }
  }finally{explainWaits(null);}
  for(const h of open.values())close({...h,atEnd:true});
  const stood=cars.filter(c=>seconds-anchor.get(c.id).t>=long),reasons={};
  for(const c of stood){
    const row=recorder.rows.get(c.id),why=row ? row.why+(row.rule?': '+row.rule:'') : 'creeping';
    reasons[why]=(reasons[why]??0)+1;
  }
  const {confirmed,released,stuck,places}=drivers.bubbleStats.deadlocks ?? {places:new Map()};
  return {deadlocks:{confirmed,released,stuck,places:Object.fromEntries(places)},cars:cars.length,standing:stood.length,entered,overlapSeconds:overlap,reasons,rings:rings.sort((a,b)=>b.seconds-a.seconds)};
}
