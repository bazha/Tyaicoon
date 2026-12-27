// SPDX-License-Identifier: GPL-3.0-or-later
// Tram tracks across road lanes. A driver goes onto the tracks only when there is room to leave them again and no tram
// is about to pass, and otherwise waits in front of them (docs/JUNCTION_WAITS.md). The tracks are the paths of the
// timetable's trams, so a city without trams has none.
import {LANE_OFFSET} from './transit-follow.js';
import {pointAlong} from './transit-service.js';
import {bodyOverlap} from './traffic-collisions.js';
import {sampleLane} from './traffic-network.js';

const TRAM_HALF_M=1.25;
const CAR_HALF_M=.95;
const CLEAR_M=.3;            // between the body of a tram and a waiting car, on each side
const ALONG_COS=.86;         // under 30 degrees a lane runs along the track and shares the street with it
const NO_ROOM_M=7;           // two tracks closer than this are crossed in one go: no car fits between them
const LINK_M=18;             // a road this short between two others inside a junction
const CELL_M=32;

function* cells(x0,z0,x1,z1){
  for(let x=Math.floor(Math.min(x0,x1)/CELL_M);x<=Math.floor(Math.max(x0,x1)/CELL_M);x++)
    for(let z=Math.floor(Math.min(z0,z1)/CELL_M);z<=Math.floor(Math.max(z0,z1)/CELL_M);z++)yield x+':'+z;
}

// {lanes: Map(lane => [{from, to}]), trams: Set of trip ids}, in lane metres, in driving order; null without trams.
// `links` has the short lanes behind such tracks that lie on tracks from end to end: nobody can wait on them either,
// unless there is a light at their end.
// `across` finds the tracks a bus route crosses (busCrossings).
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
      const metres=[id,shape[i-1][2],shape[i][2]];
      if(pieces.has(key)){pieces.get(key).on.push(metres);continue;}
      const [x,z]=track(i-1),[u,v]=track(i);
      const piece={x,z,dx:u-x,dz:v-z,on:[metres]};
      pieces.set(key,piece);
      for(const cell of cells(x,z,u,v)){
        if(!grid.has(cell))grid.set(cell,[]);
        grid.get(cell).push(piece);
      }
    }
  }
  // The tracks across a straight piece of road: where on it (0 to 1), and how far to each side a vehicle of this half
  // width has to stay clear.
  function across(x,z,ex,ez,halfWidth){
    const found=[],seen=new Set(),length=Math.hypot(ex,ez);
    for(const cell of cells(x,z,x+ex,z+ez))for(const track of grid.get(cell)??[]){
      if(seen.has(track))continue;
      seen.add(track);
      const cross=ex*track.dz-ez*track.dx,size=length*Math.hypot(track.dx,track.dz);
      if(!size)continue;
      const cos=Math.abs(ex*track.dx+ez*track.dz)/size;
      if(cos>ALONG_COS)continue;
      const a=((track.x-x)*track.dz-(track.z-z)*track.dx)/cross,b=((track.x-x)*ez-(track.z-z)*ex)/cross;
      if(a<0 || a>1 || b<0 || b>1)continue;
      found.push({at:a,along:b,track,half:(TRAM_HALF_M+CLEAR_M+halfWidth*cos)/Math.sqrt(1-cos*cos)});
    }
    return found;
  }
  const lanes=new Map();
  for(const lane of net.lanes.values()){
    // The timetable does not say at which level a tram runs: only streets at ground level cross it.
    if(!lane.privateTraffic || lane.bridge || lane.tunnel || lane.layer)continue;
    const spans=[];
    let start=0;
    lane.parts.forEach((part,i)=>{
      const beside=p=>[p.x-p.dz*lane.offsetM,p.z+p.dx*lane.offsetM],next=lane.parts[i+1];
      const [x,z]=beside(part),ex=part.dx*part.length,ez=part.dz*part.length;
      for(const {at,half} of across(x,z,ex,ez,CAR_HALF_M))
        spans.push({from:start+at*part.length-half,to:start+at*part.length+half});
      start+=part.length;
      if(!next){
        // Tracks right behind the end of the lane: a car that turns along them there never crosses their middle.
        const on=TRAM_HALF_M+CLEAR_M;
        for(const {at,half} of across(x+ex,z+ez,part.dx*on,part.dz*on,CAR_HALF_M))spans.push({from:start+at*on-half,to:start+at*on+half});
      }
      if(!next || !lane.offsetM)return;
      // Beside the middle of the road the pieces do not meet on a bend, and the tracks can run through the gap.
      const [u,v]=beside(next);
      if(Math.hypot(u-x-ex,v-z-ez)>.01)for(const {half} of across(x+ex,z+ez,u-x-ex,v-z-ez,CAR_HALF_M))
        spans.push({from:start-half,to:start+half});
    });
    if(!spans.length)continue;
    spans.sort((a,b)=>a.from-b.from);
    const merged=[spans[0]];
    for(const span of spans.slice(1)){
      const last=merged.at(-1);
      if(span.from-last.to<NO_ROOM_M)last.to=Math.max(last.to,span.to);else merged.push(span);
    }
    lanes.set(lane,merged);
  }
  // Whether a car at this place, heading this way, is on a track that runs along with it.
  function along({x,z,dx,dz}){
    for(const track of grid.get(Math.floor(x/CELL_M)+':'+Math.floor(z/CELL_M))??[]){
      const size=Math.hypot(track.dx,track.dz);
      if(!size || Math.abs(dx*track.dx+dz*track.dz)/size<=ALONG_COS)continue;
      const at=((x-track.x)*track.dx+(z-track.z)*track.dz)/size**2;
      if(at>=0 && at<=1 && Math.abs((x-track.x)*track.dz-(z-track.z)*track.dx)/size<TRAM_HALF_M+CAR_HALF_M-CLEAR_M)return true;
    }
    return false;
  }
  const links=new Map();
  for(const [lane,spans] of lanes)if(lane.length-spans.at(-1).to<NO_ROOM_M)for(const {lane:link} of lane.next){
    if(links.has(link) || link.signal || link.length>=LINK_M || lanes.has(link) || !link.privateTraffic || link.bridge || link.tunnel || link.layer)continue;
    const steps=Math.ceil(link.length/2);
    if(Array.from({length:steps+1},(_,i)=>sampleLane(link,link.length*i/steps)).every(along))links.set(link,{from:0,to:link.length});
  }
  return {lanes,links,trams,across};
}

export const onTracks=(tracks,lane,m,length)=>
  Boolean(tracks?.lanes.get(lane)?.some(s=>m+length/2>s.from && m-length/2<s.to));

const WAIT_M=1;              // the front of a waiting car stands this far from the tracks
const BEHIND_M=.7;            // and its rear this far beyond them after crossing: a long tram swings out on a bend
const NOSE_M=.2;             // at the least between its front and the end of its lane
const MARGIN_S=2;
const HOPS=5;

// Metres of these lanes, one behind the other, that are lost for standing cars: the tracks across them, and in front of
// each the rest that a car does not fit into.
const CAR_M=5;
export function lostToTracks(tracks,lanes){
  let lost=0,base=0,end=-Infinity;
  for(const lane of lanes){
    for(const span of tracks?.lanes.get(lane)??[]){
      const from=base+span.from-WAIT_M,to=base+span.to+BEHIND_M;
      if(from-end>=CAR_M)lost+=CAR_M+to-from;
      else lost+=Math.max(0,to-end);
      end=Math.max(end,to);
    }
    base+=lane.length;
  }
  return Math.min(lost,base);
}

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
//  exitLamp   the aspect of the light behind the junction at the end of the lane, if the car cannot wait there
//  open       lets the car (as it will be there, and as it is now) through the junction at the end of the lane for the
//             next seconds, or says that it is taken
//  arrival    seconds until a tram reaches this stretch of lane, 0 while one stands on it
export function trackHold(car,tracks,t,{advance,rowsOn,standing,lamp,exitLamp,open,arrival,gap}){
  const reach=car.m+car.length/2+Math.max(12,car.speed**2/3+8);
  let state=car,base=0;
  for(let hop=0;hop<HOPS && base<reach;hop++){
    for(const span of tracks.lanes.get(state.lane)??[]){
      const from=base+span.from;
      if(car.m+car.length/2>from)continue;      // on them already, or past them: go on
      const stop=from-WAIT_M-car.length/2;
      // It cannot stand between the junction and the tracks: it decides before the junction and waits at the line there.
      // The place where the lane lets it stand can be farther back than the tracks ask for, with the car still in the
      // turn onto the lane.
      const noRoom=hop && !car.committed && Math.min(stop-base,standing(state.lane,car.length))<car.length/2+1;
      if((noRoom ? base : from)>reach)return null;
      const group=together(state,base,span),need=group.at(-1).to+BEHIND_M+car.length/2;
      if(!blocked(group,from,need))continue;
      if(noRoom){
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
      const link=hop && tracks.links?.get(state.lane);
      if(link)group.push({state,base,span:link,to:base+link.to});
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
    const go=()=>unlit!==null && !open(unlit,clear,car);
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
        if(!now){
          unlit??=state;
          // The light may stand right behind that junction, with no room to wait for it there. A car that is still
          // before the lane has to make it in time. One that stands on it is in the way, so it goes as soon as it can.
          const red=at=>(exitLamp?.(state,at)??'green')!=='green';
          if(red(t) || state.lane!==car.lane && red(t+clear))return true;
        }
        else if(lane.signal.id!==car.enteredSignal && (now!=='green' || lamp(lane,t+clear)!=='green'))return true;
      }
      if(end>=need+car.length/2+gap)return go();
      base=end;
      state=advance(state,lane.length);
    }
    return go();
  }
}

// ---- buses ----
// A bus follows its route by the second and knows nothing of lanes ahead, so it has its own rule (transit-follow.js
// `trackHold`): the same as for cars, with the whole bus clear of the tracks before it goes.
const STEP_M=2,CHUNK_M=64;
const TRAM_NEAR_M=15;        // a held tram this close is about to go

const TRAM_MPS=10,TRAM_MPS2=1; // how a tram that is not at full speed goes on

// The tracks across a bus route, worked out for the part of it in use. at(metre) is [longitude, latitude, heading] on
// the route, level(metre) is false where the road is on a bridge or in a tunnel.
export function busCrossings(tracks,project,{at,level,length,halfWidth=1.275}){
  const chunks=new Map();
  // Where each tram shape is on this crossing, in its metres: more than once when a trip comes by again.
  function passes(track,along){
    const found=new Map();
    for(const [shape,from,to] of track.on){
      if(!found.has(shape))found.set(shape,[]);
      found.get(shape).push(from+along*(to-from));
    }
    return found;
  }
  function chunk(k){
    if(chunks.has(k))return chunks.get(k);
    const found=[];
    let [x,z]=project(at(k*CHUNK_M));
    for(let m=k*CHUNK_M;m<Math.min(length,(k+1)*CHUNK_M);m+=STEP_M){
      const [u,v]=project(at(Math.min(length,m+STEP_M)));
      if(level(m))for(const {at:a,along,track,half} of tracks.across(x,z,u-x,v-z,halfWidth))
        found.push({from:m+a*STEP_M-half,to:m+a*STEP_M+half,half,
          trams:passes(track,along)});
      x=u;z=v;
    }
    chunks.set(k,found);
    return found;
  }
  return (from,to)=>{
    const spans=[];
    for(let k=Math.max(0,Math.floor(from/CHUNK_M));k*CHUNK_M<Math.min(to,length);k++)spans.push(...chunk(k));
    return spans.sort((a,b)=>a.from-b.from);
  };
}

// Where a bus that the timetable puts on the tracks can stand in front of them (metres of its centre).
export function busOffTracks(metre,length,crossings){
  for(;;){
    const on=crossings(metre-length/2,metre+length/2).filter(s=>s.from<metre+length/2 && s.to>metre-length/2);
    if(!on.length)return metre;
    metre=Math.min(...on.map(s=>s.from))-WAIT_M-length/2;
  }
}

// The tracks a bus is on, or goes onto in this step, with those behind them that it crosses in one go.
export function tracksTaken(from,to,length,crossings){
  const tail=from-length/2,close=length+BEHIND_M+WAIT_M,taken=[];
  let end=to+length/2;
  for(const span of crossings(tail,end+2*close)){
    if(span.to<=tail)continue;
    if(span.from>=(taken.length ? end+close : end))break;
    taken.push(span);
    end=Math.max(taken.length>1 ? end : -Infinity,span.to);
  }
  return taken;
}

// Where a bus (metres of its centre) has to wait for the tracks before it, or null.
//  metre, length  the bus now
//  goal           where it would be after this step
//  crossings      busCrossings of its route
//  poseAt         the box of a piece of the road, for its metre and length
//  obstacles      the vehicles near a box, as bodies with a speed
//  trams          the trams around: {shape, metre, length, speed, held}
//  closed         nobody may go onto the tracks now
export function busTrackHold({metre,length,speed,goal},{crossings,poseAt,obstacles,trams,gap,closed=false}){
  const nose=metre+length/2,tail=metre-length/2,close=length+BEHIND_M+WAIT_M;
  const spans=crossings(tail-1,nose+Math.max(12,goal-metre+WAIT_M)+3*length);
  // On some of them already: go on, also over those behind them where it could not stand in between.
  let i=0,on=-Infinity;
  while(i<spans.length && (spans[i].from<=nose || spans[i].from-on<close)){
    if(spans[i].to>tail)on=Math.max(on,spans[i].to);
    i++;
  }
  while(i<spans.length){
    if(spans[i].from-WAIT_M>=goal+length/2)return null;
    // Tracks without room for the bus between them are crossed in one go.
    const start=spans[i].from,group=[spans[i]];
    let to=spans[i].to;
    for(i++;i<spans.length && spans[i].from-to<close;i++){group.push(spans[i]);to=Math.max(to,spans[i].to);}
    const need=to+BEHIND_M+length/2;
    if(closed || tramComing(group,need) || !room(start,need+length/2+gap))return Math.max(metre,start-WAIT_M-length/2);
  }
  return null;

  function tramComing(group,need){
    const clear=(need-metre)/Math.max(speed,4)+MARGIN_S;
    return trams.some(tram=>group.some(span=>(span.trams.get(tram.shape)??[]).some(at=>{
      const left=at-span.half-(tram.metre+tram.length/2);
      if(tram.metre-tram.length/2>at+span.half)return false;
      if(left<=0)return true;
      if(tram.speed<=.3)return tram.held && left<TRAM_NEAR_M;
      // A tram that has just set off gets faster on its way.
      const later=Math.min(TRAM_MPS,Math.sqrt(tram.speed**2+2*TRAM_MPS2*left));
      return left/Math.max(tram.speed,(tram.speed+later)/2)<clear;
    })));
  }
  // Nobody stands, or will soon stand, where the bus has to be.
  function room(start,end){
    for(let m=start+1;m<end;m+=2){
      const box=poseAt(m,2);
      for(const body of obstacles(box)){
        if(bodyOverlap(box,body,0)<=.1)continue;
        const along=body.dx*box.dx+body.dz*box.dz;
        if(Math.abs(along)<.7 ? (body.speed??0)>1 : m+Math.min(body.speed??0,8)*along*1.5>=end)continue;
        return false;
      }
    }
    return true;
  }
}
