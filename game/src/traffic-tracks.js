// SPDX-License-Identifier: GPL-3.0-or-later
// Tram tracks across road lanes. A driver goes onto the tracks only when there is room to leave them again and no tram
// is about to pass, and otherwise waits in front of them (docs/JUNCTION_WAITS.md). The tracks are the paths of the
// timetable's trams, so a city without trams has none.
import {LANE_OFFSET} from './transit-follow.js';
import {pointAlong} from './transit-service.js';

const TRAM_HALF_M=1.25;
const CAR_HALF_M=.95;
const CLEAR_M=.3;            // between the body of a tram and a waiting car, on each side
const ALONG_COS=.86;         // under 30 degrees a lane runs along the track and shares the street with it
const NO_ROOM_M=7;           // two tracks closer than this are crossed in one go: no car fits between them
const CELL_M=32;

function* cells(x0,z0,x1,z1){
  for(let x=Math.floor(Math.min(x0,x1)/CELL_M);x<=Math.floor(Math.max(x0,x1)/CELL_M);x++)
    for(let z=Math.floor(Math.min(z0,z1)/CELL_M);z<=Math.floor(Math.max(z0,z1)/CELL_M);z++)yield x+':'+z;
}

// {lanes: Map(lane => [{from, to}]), trams: Set of trip ids}, in lane metres, in driving order; null without trams.
export function trackCrossings(net,service){
  const trams=new Set(),shapes=new Set();
  for(const trip of service.trips){
    if(trip[2]!=='tram')continue;
    trams.add(trip[0]);
    shapes.add(service.patterns[trip[4]].shape);
  }
  if(!trams.size)return null;
  // Many patterns run on one track: take each piece of it once.
  const pieces=new Map(),grid=new Map();
  for(const id of shapes){
    const shape=service.shapes[id];
    // The timetable's line runs between the two tracks of a street, and a tram beside it like every vehicle.
    const track=i=>net.project(pointAlong(shape,shape[i][2],LANE_OFFSET));
    for(let i=1;i<(shape?.length??0);i++){
      const key=shape[i-1].slice(0,2).join()+' '+shape[i].slice(0,2).join();
      if(pieces.has(key))continue;
      const [x,z]=track(i-1),[u,v]=track(i);
      const piece={x,z,dx:u-x,dz:v-z};
      pieces.set(key,piece);
      for(const cell of cells(x,z,u,v)){
        if(!grid.has(cell))grid.set(cell,[]);
        grid.get(cell).push(piece);
      }
    }
  }
  const lanes=new Map();
  for(const lane of net.lanes.values()){
    // The timetable does not say at which level a tram runs: only streets at ground level cross it.
    if(!lane.privateTraffic || lane.bridge || lane.tunnel || lane.layer)continue;
    const spans=[];
    let start=0;
    for(const part of lane.parts){
      const x=part.x-part.dz*lane.offsetM,z=part.z+part.dx*lane.offsetM;
      const ex=part.dx*part.length,ez=part.dz*part.length,seen=new Set();
      for(const cell of cells(x,z,x+ex,z+ez))for(const track of grid.get(cell)??[]){
        if(seen.has(track))continue;
        seen.add(track);
        const cross=ex*track.dz-ez*track.dx,size=part.length*Math.hypot(track.dx,track.dz);
        if(!size)continue;
        const cos=Math.abs(ex*track.dx+ez*track.dz)/size;
        if(cos>ALONG_COS)continue;
        const a=((track.x-x)*track.dz-(track.z-z)*track.dx)/cross,b=((track.x-x)*ez-(track.z-z)*ex)/cross;
        if(a<0 || a>1 || b<0 || b>1)continue;
        const half=(TRAM_HALF_M+CLEAR_M+CAR_HALF_M*cos)/Math.sqrt(1-cos*cos);
        spans.push({from:start+a*part.length-half,to:start+a*part.length+half});
      }
      start+=part.length;
    }
    if(!spans.length)continue;
    spans.sort((a,b)=>a.from-b.from);
    const merged=[spans[0]];
    for(const span of spans.slice(1)){
      const last=merged.at(-1);
      if(span.from-last.to<NO_ROOM_M)last.to=Math.max(last.to,span.to);else merged.push(span);
    }
    lanes.set(lane,merged);
  }
  return {lanes,trams};
}

export const onTracks=(tracks,lane,m,length)=>
  Boolean(tracks?.lanes.get(lane)?.some(s=>m+length/2>s.from && m-length/2<s.to));

const WAIT_M=1;              // the front of a waiting car stands this far from the tracks
const BEHIND_M=.3;           // and its rear this far beyond them after crossing
const NOSE_M=.2;             // at the least between its front and the end of its lane
const MARGIN_S=2;
const HOPS=5;

// A stop line close behind the tracks would leave the rear of a car on them: it draws up nearer to the junction where
// that is enough to stand clear. `inset` and the result are metres from the lane's end to the car's centre.
export function insetOffTracks(tracks,lane,length,inset){
  for(const {from,to} of tracks.lanes.get(lane)??[]){
    const m=lane.length-inset,clear=to+BEHIND_M+length/2;
    if(m+length/2>from && m<clear && clear+length/2+NOSE_M<=lane.length)return lane.length-clear;
  }
  return inset;
}

// Where on its lane (metres of its centre) the car has to wait for the tracks ahead, or null.
//  advance    the car's planned route: advance(car, metres) is the car on its next lane
//  rowsOn     the vehicles on a lane
//  standing   where on a lane a car stops for its end (metres of its centre)
//  lamp       the aspect a lane's signal shows, null without one
//  open       lets the car through the junction at the end of the lane for the next seconds, or says that it is taken
//  arrival    seconds until a tram reaches this stretch of lane, 0 while one stands on it
export function trackHold(car,tracks,t,{advance,rowsOn,standing,lamp,open,arrival,gap}){
  const reach=car.m+car.length/2+Math.max(12,car.speed**2/3+8);
  let state=car,base=0;
  for(let hop=0;hop<HOPS && base<reach;hop++){
    for(const span of tracks.lanes.get(state.lane)??[]){
      const from=base+span.from;
      if(car.m+car.length/2>from)continue;      // on them already, or past them: go on
      if(from>reach)return null;
      const group=together(state,base,span),need=group.at(-1).to+BEHIND_M+car.length/2;
      if(!blocked(group,from,need))continue;
      const stop=from-WAIT_M-car.length/2;
      // It cannot stand between the junction and the tracks: it waits at the junction's own line.
      if(hop && !car.committed && stop-base<car.length/2+1){
        const line=standing(car.lane,car.length);
        if(line>=car.m-.5)return Math.max(car.m,line);
      }
      return Math.max(car.m,stop);
    }
    if(!state.next)return null;
    base+=state.lane.length;
    state=advance(state,state.lane.length);
  }
  return null;

  // These tracks and those behind them that the car cannot wait in between, also across the end of a lane.
  function together(state,base,span){
    const group=[{state,base,span,to:base+span.to}];
    for(let hop=0;hop<HOPS;hop++){
      for(const other of tracks.lanes.get(state.lane)??[]){
        const last=group.at(-1).to;
        if(base+other.to<=last)continue;
        if(base+other.from-last>=car.length+BEHIND_M+WAIT_M)return group;
        group.push({state,base,span:other,to:base+other.to});
      }
      base+=state.lane.length;
      if(!state.next || base-group.at(-1).to>=car.length+BEHIND_M+WAIT_M)break;
      state=advance(state,state.lane.length);
    }
    return group;
  }
  function blocked(group,start,need){
    const clear=(need-car.m)/Math.max(car.speed,3)+MARGIN_S;
    if(group.some(({state,span})=>arrival(state.lane,span)<clear))return true;
    let {state,base}=group[0],unlit=null;
    const go=()=>unlit!==null && !open(unlit,clear);
    for(let hop=0;hop<HOPS;hop++){
      const {lane}=state;
      for(const other of rowsOn(lane)??[]){
        if(other===car || other.id===car.id || base+other.m+other.length/2<=start)continue;
        const rear=base+other.m-other.length/2;
        if(rear+Math.min(other.speed??0,8)*1.5<need+car.length/2+gap)return true;
      }
      const end=base+lane.length;
      if(!state.next)return go();
      // It cannot wait between the tracks and the next junction: it goes when it can cross both.
      if(base+standing(lane,car.length)<need-.01){
        const now=lamp(lane,t);
        if(!now)unlit??=state;
        else if(lane.signal.id!==car.enteredSignal && (now!=='green' || lamp(lane,t+clear)!=='green'))return true;
      }
      if(end>=need+car.length/2+gap)return go();
      base=end;
      state=advance(state,lane.length);
    }
    return go();
  }
}
