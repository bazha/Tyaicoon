// SPDX-License-Identifier: GPL-3.0-or-later
// The way out of a confirmed deadlock between cars (docs/JUNCTION_WAITS.md): one car backs off a little and lets the
// other go. It never drives through anything, and nobody passes a red light or a pedestrian because of it: a car that
// waits for those waits for no other car, so it is in no ring.
import {bodyOverlap,collisionIndex,movementSweep,privateBody} from './traffic-collisions.js';
import {waitRings} from './traffic-waits.js';

export const PAST_M=3;              // this far beyond where it was stuck, a car's failed attempts are forgotten
export const WATCH_S=10;            // a car standing this long notes whom it waits for
const CONFIRM_S=15, CHECK_S=2;      // every car of the ring has stood this long; how often rings are looked for
const BACK_M=10, STEP_M=.25;         // the farthest a car backs off, and how much of it in one step (0.5 m/s)
const GAP_M=.15, FREE_M=3, HOLD_S=15;
const QUEUE_CARS=8;                 // at most this many cars of a queue make room
const RETRY_S=20, FARTHER_M=2;      // a car whose backing off did not help is asked again after this long, and to go this much farther
const FREED_M=8;                    // the freed car must have this much of its way clear of the one that backs off

export function createDeadlockRelease(){
  const stats={confirmed:0,released:0,stuck:0,places:new Map()};
  const known=new Set();
  let next=-Infinity;
  // `held`: car id -> {car, for: ids}. buses: an index of the transit bodies, ahead: of where they are about to go.
  function look(t,held,{cars,buses,ahead,advance}){
    if(t<next)return;
    next=t+CHECK_S;
    const rows=new Map([...held].filter(([,h])=>h.car.wait>=CONFIRM_S && !h.car.backing));
    const rings=waitRings(rows),now=new Set();
    if(!rings.length){known.clear();return;}
    const bodies=collisionIndex();
    for(const car of cars)bodies.add(privateBody(car,car.m,t));
    for(const ring of rings){
      const key=ring.join(' ');
      now.add(key);
      if(!known.has(key))stats.confirmed++;
      const release=choose(ring.map(id=>rows.get(id)),t,{cars,bodies,buses,ahead,advance});
      if(!release){if(!known.has(key))stats.stuck++;continue;}
      const {car,plan,freed}=release;
      for(const [other,metres] of plan)other.backing={left:metres,metres,until:t+metres/STEP_M/2+HOLD_S,freed};
      stats.released++;
      const place=car.lane.to;
      stats.places.set(place,(stats.places.get(place)??0)+1);
    }
    known.clear();
    for(const key of now)known.add(key);
  }
  // The shortest way back, over the pairs of the ring, that gives a waiting car a clear way.
  function choose(ring,t,{cars,bodies,buses,ahead:busesAhead,advance}){
    let best=null;
    for(const {car} of ring){
      const failed=car.backedOff;
      if(t-(failed?.t??-Infinity)<RETRY_S)continue;
      // Measured from the place where it first got stuck: it may have crept forward again since.
      const ahead=failed?failed.at-car.m:0,least=Math.max(STEP_M,failed?failed.reach+FARTHER_M-ahead:0),most=BACK_M-ahead;
      for(const {car:other,for:ids} of ring){
        if(other===car || !ids.includes(car.id))continue;
        const way=[...movementSweep(other,t,advance,FREED_M)];
        if(way.some(({distance,body})=>distance<=FREE_M && meets(body,other,car,bodies,buses)))continue;
        for(let d=least;d<=most && !(best && d>=best.metres);d+=STEP_M){
          const back=privateBody(car,car.m-d,t);
          if(way.some(({body})=>bodyOverlap(body,back,GAP_M)>0))continue;
          const plan=backOff(car,d,t,cars,bodies,buses,busesAhead);
          if(!plan)break;
          best={car,metres:d,plan,freed:other.id};
          break;
        }
      }
    }
    return best;
  }
  return {look,stats};
}

function meets(body,self,except,bodies,buses){
  for(const other of bodies.nearby(body))if(other.id!==self.id && other.id!==except.id && other.lane!==self.lane.id && bodyOverlap(body,other,0)>0)return true;
  for(const bus of buses.nearby(body))if(bodyOverlap(body,bus,0)>0)return true;
  return false;
}
// The cars that have to back off, and how far each, for `car` to go back `metres`: itself and as much of the queue
// behind it as stands too close. Null when something else is in the way or a bus is about to be, or the queue is too long.
export function backOff(car,metres,t,cars,bodies,buses,ahead=null){
  const plan=[];
  for(let need=metres,at=car;need>0;){
    if(plan.length===QUEUE_CARS || at.m-need<0 || at.changing || at.backing)return null;
    plan.push([at,need]);
    let behind=null;
    for(const other of cars)if(other!==at && other.lane===at.lane && other.m<at.m && !(behind?.m>other.m))behind=other;
    for(let d=STEP_M;d<=need;d+=STEP_M){
      const start=privateBody(at,at.m,t),body=privateBody(at,at.m-d,t);
      for(const other of [...bodies.nearby(body),...buses.nearby(body),...ahead?.nearby(body)??[]])
        if(other.id!==at.id && other.id!==behind?.id && bodyOverlap(body,other,GAP_M)>bodyOverlap(start,other,GAP_M))return null;
    }
    if(!behind)break;
    const gap=at.m-behind.m-(at.length+behind.length)/2;
    need=Math.ceil((need-gap+GAP_M*2)/STEP_M)*STEP_M;
    if(need>0 && behind.speed>=.35)return null;
    at=behind;
  }
  return plan;
}
export {STEP_M as BACK_STEP_M};
