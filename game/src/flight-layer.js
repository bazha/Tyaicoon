// SPDX-License-Identifier: GPL-3.0-or-later
import * as T from 'three';
import {createAircraftLayer,liveries} from './aircraft.js';
import {flightLamps} from './flight-lamps.js';
import {mixedBodies} from './flight-batch.js';
import {applyBoard} from './flight-board.js';
import {boardLines} from './flight-board-view.js';
import {createFlightRefresh} from './flight-refresh.js';
import {bucketSeconds,compileService} from './flight-service.js';
import {createFlightUI} from './flight-ui.js';
import {movementKey} from './flight-stays.js';
import {aircraftOf,nightsOf} from './flight-ui-data.js';
import {createTurnaroundLayer} from './turnaround-layer.js';

import * as followMeModule from './flight-followme.js';

// How long before a watched aircraft loses its stand the plan is changed for it, and the step of a clock that was set.
const GIVE_WAY_S=2400, JUMP_S=600;
const pad=n=>String(n).padStart(2,'0');
// The card's Details: where each thing on the card comes from, one short sentence each.
export function flightDetails(m,standStatus=null) {
  if(m.visit && m.resident) return ['Between two flights of the published timetable that are days apart.','That it is one aircraft, its type and its stand: assumed.'];
  if(m.resident) return [(m.role==='freighter'?'Cargo':'Private')+' flights are not in the timetable.','Its type, colours and stand are simulated.'];
  const arrival=m.direction==='arrival', number=m.flight_number||m.callsign, minute=m.scheduledMinute??m.minute;
  const stand=m.stand && !m.overflow ? 'Stand '+(m.stand.ref??m.stand.id) : null;
  const type=m.typeAdopted ? 'the same as on its other flight'
    : m.typeFallback ? 'not one the game has ('+m.sourceType+'), drawn as an Airbus A320'
      : m.typeStatus==='Observed' ? 'from the timetable'
        : m.typeReason==='carrier fleet' ? "assumed from the airline's fleet" : m.sourceType ? 'assumed in the timetable' : 'assumed';
  const airline=m.status?.airline==='Estimated' && m.carrierByNumber ? 'read from the flight number' : null;
  return [
    m.boardInfo ? 'Schedule: airport board.' : m.unassigned_service ? 'Schedule: hourly count, no flight number published.'
      : 'Schedule: published timetable'+(number?', '+number:'')+' at '+pad(Math.floor(minute/60))+':'+pad(minute%60)+'.',
    ...boardLines(m),
    ...(airline ? ['Airline: '+airline+(m.airline_name?'':' ('+m.carrier+')')+'.'] : []),
    'Aircraft type: '+type+(m.visualType && m.visualType!==m.type && !m.typeFallback ? ', drawn as a similar model' : '')+'.',
    ...(standStatus ? ['At the stand: '+standStatus+' (simulated).'] : []),
    (stand ? stand+', path' : 'Parking, path')+' and runway '+m.end.designator+': simulated.',
    ...(m.partnerNumber ? ['Same aircraft as '+m.partnerNumber+(m.longStay?' after a long stay':m.overnight?' over a night':m.visit?' after days here':'')+': assumed.']
      : m.stay ? ['Time on the stand: simulated, its '+(arrival?'next':'earlier')+' flight is not in the timetable.'] : [])];
}

// Flat plane coefficients avoid allocating boxed intermediates in Three's
// sphere/plane helpers on every candidate. The flight pass alone can see
// beyond the city far plane. Its shaders clamp only the distant depth.
function setPlanes(planes,m,extra) {
  for(let i=0;i<6;i++) {
    const j=i>>1, s=i%2?1:-1, k=i*4;
    const x=m[3]+s*m[j],y=m[7]+s*m[4+j],z=m[11]+s*m[8+j];
    const scale=1/Math.sqrt(x*x+y*y+z*z);
    planes[k]=x*scale;
    planes[k+1]=y*scale;
    planes[k+2]=z*scale;
    planes[k+3]=(m[15]+s*m[12+j])*scale+(i===4?extra:0);
  }
}
function intersects(planes,x,y,z,radius) {
  for(let i=0;i<24;i+=4)
    if(planes[i]*x+planes[i+1]*y+planes[i+2]*z+planes[i+3] < -radius) return false;
  return true;
}

export function createFlightLayer({scene,block,airfields,network=null,date,profile={},atlas,elevation=null,
  clock,boardUrl,boardAirport,boardSource='Airport',redraw,
  // The camera and the page the interface may use (flight-ui.js); `terminal(airport)` gives
  // the terminal's place in scene metres.
  view=null,terminal=null,
  // The turnaround at the stands (turnaround-layer.js): the scene's stand service table, the object layer whose static
  // equipment it replaces, and how to read the scene's coordinates. Without a table there is no turnaround layer.
  serviceTable=null,objects=null,project=null,frame:sceneFrame=null,followMe=followMeModule,carryOn=null}) {
  const capacity=40;
  // The movements of the aircraft in the scene now, by their days.
  const present=()=>{
    const keys=new Map(), t=lastSeconds??0;
    for(const {trip,offset,gone} of service.aircraft) if(!gone && t>=trip.start+offset && t<trip.end+offset)
      (trip.legs??[trip.m]).forEach((m,i)=>{ if(m.direction) keys.set(movementKey(dayOf((loops() ? 0 : offset)+(i ? nightsOf(trip)*86400 : 0)),m),m.stand?.id); });
    return keys;
  };
  const compile=(from,day)=>compileService(from,airfields,network,day,elevation,
    kept.length||moves.size ? {watched:kept,moves,present:present()} : null);
  let kept=[],moves=new Map(),refused=new Set(),service=compile(block,date), activeBlock=block;
  const terminalAt=terminal?.(block.schedule.airport)??null;
  if(terminalAt) service.field.terminal=terminalAt;
  const bodies=mixedBodies(capacity,atlas), fleet=createAircraftLayer({capacity,bodies,lamps:flightLamps,reuseHandles:true});
  function prepare() {
    bodies.prepare(service.descriptors);
  }
  prepare();
  const turnaround=serviceTable ? createTurnaroundLayer({scene,service:serviceTable,flights:()=>service,network,
    project:project??sceneFrame?.project??(p=>p),elevation,profile,objects,followMe,carryOn,
    setting:block.options?.followMe??'never'}) : null;
  const planes=new Float64Array(24),vp=new T.Matrix4();
  const possible=new Array(capacity),shown=new Array(capacity),distances=new Float64Array(capacity);
  const phone=profile.name==='low'||profile.name==='minimal';
  let count=0,lastNight=null;
  scene.add(fleet.group);

  const ui=createFlightUI({clock,view,elevation,boardSource,redraw,
    source:()=>({service,block:activeBlock,date:service.plan.date}),reference:block.schedule,
    live:()=>board && {...board,rows:boardRows},
    status:(m,seconds)=>turnaround?.status(m,seconds)??null,
    // Nobody works on an aircraft that stays the night.
    details:(m,seconds,phase)=>flightDetails(m,phase==='overnight' ? null : turnaround?.status(m,seconds)??null),
    liveryOf:code=>liveries[code]??null,
    onSkip:to=>{ if(board && to.days===0) skipped=to; }});
  const enabled=boardUrl && clock && block.schedule.airport===boardAirport && !block.schedule.date;
  // A skip along today's board keeps that board: the reference week may not have the flight that was skipped to. Pausing the
  // clock, leaving the day or going back in time returns to the reference timetable, as any manual time does.
  let skipped=null;
  const boardClock=clock && {
    serviceDate:()=>clock.serviceDate(),
    get live() {
      if(clock.live) { skipped=null; return true; }
      if(skipped && (clock.paused || clock.serviceDate()!==skipped.date || clock.localSeconds()<skipped.seconds-60)) skipped=null;
      return skipped!==null;
    }};
  let board=null,boardRows=null;
  const refresh=enabled ? createFlightRefresh({url:boardUrl,clock:boardClock,onChange(feed,day,now) {
    const next=feed?applyBoard(block,feed,day,now):null;
    if(next) for(const row of next.block.schedule.flights) row.boardInfo.source=boardSource;
    // Keep the current layer if a bad feed cannot produce a complete plan.
    const candidate=compile(next?.block??block,day);
    if(next && candidate.plan.dropped.length) throw Error('Incomplete board plan');
    bodies.prepare(candidate.descriptors);
    service=candidate;
    keepAway();
    activeBlock=next?.block??block;
    boardRows=next?.rows??null;
    board=next && {mode:next.mode,updatedAt:next.updatedAt,expiresAt:next.expiresAt,
      cancelled:next.cancelled,shifted:next.shifted};
    ui.rebind();
    redraw?.();
    return board;
  }}) : null;
  // An aircraft without a partner flight (flight-stays.js) comes to its stand and leaves it only while nobody looks: a departure
  // between `trip.start` and its pushback, an arrival after `trip.leaves`, and neither while its card is open. A clock that was
  // set, or a page just opened, shows the stand as it is by then. The keys outlive a new plan of the same days.
  let away=new Set(),here=new Set(),late=null,fresh=true,lastSeconds=null,lastDate=null;
  const stayKey=r=>Date.parse(service.plan.date)/1000+r.offset+'/'+(r.trip.m.flight_number??r.trip.m.sourceIndex);
  function keepAway() {
    const gone=new Set(),come=new Set();
    for(const r of service.aircraft) {
      if(r.trip.leaves!=null && away.has(stayKey(r))) { r.gone=true; gone.add(stayKey(r)); }
      if(r.trip.due!=null) { if(here.has(stayKey(r))) come.add(stayKey(r)); else r.gone=true; }
    }
    away=gone; here=come;
  }
  // `seen`: whether the camera has it in view. True when it is not there.
  function isAway(r,seconds,seen) {
    const {leaves,due,parked,end}=r.trip;
    if(leaves==null && due==null) return false;
    const t=seconds-r.offset;
    if(due!=null) {
      if(r.gone && (!seen || fresh || t>=parked[1])) { r.gone=false; here.add(stayKey(r)); }
      return Boolean(r.gone);
    }
    const over=t>=leaves, watched=seen || ui.holds(r.trip);
    if(r.gone ? !over : over && !watched) {
      r.gone=!r.gone;
      away[r.gone?'add':'delete'](stayKey(r));
    }
    // Still watched shortly before its stand is needed: the flight that needs it goes to another one.
    if(!r.gone && watched && end-t<GIVE_WAY_S && !refused.has(stayKey(r)) && !kept.some(k=>k.key===stayKey(r))) late=r;
    return Boolean(r.gone);
  }
  const dayOf=offset=>new Date(Date.parse(service.plan.date)+offset*1000).toISOString().slice(0,10);
  const loops=()=>Boolean(activeBlock.schedule.date || activeBlock.options?.date);
  function keepWatched() {
    const {trip,offset}=late, {m}=trip;
    kept.push({key:stayKey(late),date:dayOf(loops() ? 0 : offset),sourceIndex:m.sourceIndex,flight_number:m.flight_number??null,type:m.type,stand:m.stand.id});
    late=null;
    const old={service,kept:kept.slice(0,-1),moves:new Map(moves)}, was=present();
    replan(activeBlock,service.plan.date);
    // The change is for what has not come yet. If it would shift an aircraft that stands here, the old plan stays.
    if([...present()].some(([key,stand])=>was.has(key) && was.get(key)!==stand)) {
      ({service,kept,moves}=old);
      refused.add(stayKey({trip,offset}));
      keepAway();
      ui.rebind();
    }
  }
  // The plan of a day, with those that are watched now where they are. What landed two days ago is in no plan any more: it
  // goes on in the trip it came with.
  function replan(from,day) {
    const by=(Date.parse(service.plan.date)-Date.parse(day))/1000;
    kept=kept.filter(k=>loops() || service.aircraft.some(r=>!r.gone && r.trip.leaves!=null && stayKey(r)===k.key));
    if(!loops() && by===-86400) for(const r of service.aircraft) {
      if(r.gone || r.trip.leaves==null || r.offset+by>=-86400) continue;
      let k=kept.find(k=>k.key===stayKey(r));
      if(!k) kept.push(k={key:stayKey(r),date:dayOf(r.offset),sourceIndex:r.trip.m.sourceIndex,flight_number:r.trip.m.flight_number??null,type:r.trip.m.type,stand:r.trip.m.stand.id});
      k.trip={...r.trip,end:Infinity,parked:[r.trip.parked[0],Infinity]};
      k.offset=r.offset+by;
    }
    service=compile(from,day);
    if(terminalAt) service.field.terminal=terminalAt;
    keepAway();
    prepare();
    ui.rebind();
  }
  keepAway();
  function frame(camera,time,night,localDate) {
    refresh?.sync();
    if(localDate && !block.options?.date && !block.schedule.date && service.plan.date!==localDate) {
      replan(block,localDate);
    }
    if(lastNight!==night) { fleet.setNight(night); lastNight=night; }
    const seconds=((time%86400)+86400)%86400;
    ui.frame(seconds,performance.now());
    const candidates=service.buckets[Math.floor(seconds/bucketSeconds)];
    camera.updateMatrixWorld();
    const reach=night?24000:18000;
    vp.multiplyMatrices(camera.projectionMatrix,camera.matrixWorldInverse);
    setPlanes(planes,vp.elements,Math.max(0,reach-camera.far));
    // A clock that moved on by itself, or one that was set.
    const gap=lastSeconds===null ? Infinity : ((seconds-lastSeconds)%86400+86400)%86400;
    fresh=gap>JUMP_S || lastDate!==null && lastDate!==service.plan.date && seconds>=lastSeconds;
    lastSeconds=seconds; lastDate=service.plan.date;
    let visible=0;
    for(let i=0;i<candidates.length;i++) {
      const c=candidates[i];
      if(seconds<c.start||seconds>=c.end) continue;
      const r=c.target,p=r.pose;
      if(!intersects(planes,c.x,c.y,c.z,c.radius)) { isAway(r,seconds,false); continue; }
      r.m=r.trip.sample(seconds-r.offset,p);
      if(elevation && p.y-p.ground<150) {
        const surface=elevation(p.x,p.z);
        if(Number.isFinite(surface)) {
          const weight=Math.min(1,(150-(p.y-p.ground))/100);
          p.y+=(surface-p.ground)*weight;
          p.ground=surface;
        }
      }
      if(!intersects(planes,p.x,p.y,p.z,46)) { isAway(r,seconds,false); continue; }
      const dx=camera.position.x-p.x,dy=camera.position.y-p.y,dz=camera.position.z-p.z;
      const d=dx*dx+dy*dy+dz*dz;
      if(isAway(r,seconds,d<=reach*reach) || d>reach*reach) continue;
      let j=visible;
      while(j>0 && distances[j-1]>d) {
        if(j<capacity) { possible[j]=possible[j-1]; distances[j]=distances[j-1]; }
        j--;
      }
      if(j<capacity) { possible[j]=r; distances[j]=d; visible=Math.min(capacity,visible+1); }
    }
    if(late) keepWatched();
    let changed=count>0||visible>0;
    if(turnaround && turnaround.frame(camera,seconds,night)) changed=true;
    for(let i=0;i<visible;i++) possible[i].retain=true;
    for(let i=0;i<count;i++) {
      const r=shown[i];
      if(!r.retain) { r.handle.dispose(); r.handle=null; }
      shown[i]=null;
    }
    count=visible;
    for(let i=0;i<count;i++) {
      const r=shown[i]=possible[i],p=r.pose,m=r.m;
      r.retain=false;
      const level=i<(phone?6:12)&&distances[i]<(phone?350:650)**2?'near':
        i<(phone?18:32)&&distances[i]<(phone?1500:2400)**2?'mid':'far';
      if(!r.handle) r.handle=fleet.createPreparedAircraft(m.aircraftDescriptor,level);
      else r.handle.setLevel(level);
      const l=r.lights;
      l.navigation=p.nav; l.beacon=p.beacon; l.strobe=p.strobe; l.landing=p.landing; l.logo=night;
      l.taxi=p.phase==='taxi'||p.phase==='lineup';
      l.ground=p.ground??p.y;
      l.grade=p.grade??0;
      const agl=Math.max(0,p.y-l.ground);
      l.wash=night?(l.taxi?.36:.52)*Math.max(0,1-agl/45)**2:0;
      r.handle.setPose(p,p.heading,p.pitch,p.bank,p.gear,l);
    }
    fleet.setTime(seconds);
    return changed;
  }
  function pick(position,camera,canvas,padding=5,maxDistance=Infinity) {
    const point=new T.Vector3();
    let hit=null,best=Infinity;
    for(let i=0;i<count;i++) {
      const r=shown[i],p=r.pose;
      const distance=Math.sqrt(distances[i]);
      if(distance>maxDistance+5) continue;
      point.set(p.x,p.y+2,p.z).project(camera);
      if(point.z < -1 || point.z>1 && distance<=camera.far) continue;
      const error=Math.hypot((position.x-point.x)*canvas.clientWidth,(position.y-point.y)*canvas.clientHeight)/2;
      const size=r.handle.airframe.length*.5*camera.projectionMatrix.elements[5]*canvas.clientHeight/(2*distance);
      if(error<=padding+size && error<best) { best=error; hit=r; }
    }
    ui.close();
    return Boolean(hit) && ui.select(aircraftOf(hit.trip,hit.offset));
  }
  return {frame,pick,setInJourney(active) {
      fleet.group.visible=!active;
      turnaround?.setVisible(!active);
      if(active) ui.close();
    },ui,airport:block.schedule.airport,get service(){return service;},get turnaround(){return turnaround;},
    stats:()=>({visible:count,drawCalls:count?2:0,triangles:bodies.stats().triangles,
      paintBytes:bodies.stats().paintBytes,issues:service.plan.issues,dropped:service.plan.dropped,
      movements:service.plan.movements.length,day:service.plan.date,board,turnaround:turnaround?turnaround.stats():null,
      aircraft:shown.slice(0,count).map(r=>({number:r.m.flight_number,...r.pose}))}),
    dispose(){refresh?.dispose(); ui.dispose(); turnaround?.dispose(); fleet.dispose();}};
}
