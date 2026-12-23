// SPDX-License-Identifier: GPL-3.0-or-later
import {lookupAircraft} from './aircraft.js';
import {planFlightDay,checkFlightDay} from './flight-plan.js';
import {createFlightPath,flightSpeedStatus} from './flight-path.js';
import {createGroundPath} from './flight-ground.js';
import {flightNetwork} from './flight-frame.js';
import {linkNights,checkNights,unlinkNight} from './flight-nights.js';
import {giveWay,joinDay,parkLone,spreadLone} from './flight-stays.js';
import {chooseResidents,residentTrips,usedStands} from './flight-residents.js';
import {applyVisits,chooseVisits,joinVisits} from './flight-visits.js';

const day=86400;
export const bucketSeconds=60;
const maxTaxiDelay=240;

// When parking is exhausted, follow an outbound taxi lane to the edge of
// the apron. Never invent a parking spot beside a live runway exit.
function overflow(m,field,network,air,options) {
  const arrival=m.direction==='arrival', t=arrival?air.end:air.start;
  const p=air.sample(t,{});
  let stand, taxiRoute;
  if(network?.poseAt) {
    const taxi=new Set(), excluded=new Set();
    for(const [a,b,kind] of network.edges) {
      const nodes=kind==='runway'?excluded:taxi;
      if(kind!=='lead_in') { nodes.add(a); nodes.add(b); }
    }
    const candidates=[...taxi].filter(n=>!excluded.has(n));
    const distance=n=>Math.hypot(field.nodes[n][0]-p.x,field.nodes[n][1]-p.z);
    candidates.sort((a,b)=>distance(b)-distance(a));
    const start=Number.isInteger(air.exitNode)?{node:air.exitNode}:{exit:m.exit};
    for(const node of candidates) {
      const route=arrival?network.route(start,{node}):network.route({node},{hold:m.hold});
      if(!route || route.backtrack || route.length<60) continue;
      const {heading}=network.poseAt(route,arrival?route.length:0);
      stand={id:'remote-'+node,stop:field.nodes[node],heading_deg:heading};
      taxiRoute=route;
      break;
    }
  } else {
    // Only the fictional fallback has no taxi graph. Keep its remote row
    // outside the strip and spread aircraft across distinct stops.
    const side=m.sourceIndex%2?1:-1;
    stand={id:'remote',stop:[p.x+side*480,p.z+(m.sourceIndex%10)*55],heading_deg:side*90};
  }
  const remoteOptions={...options,reserveCrossing:(start,end,id)=>options.reserveCrossing(start,end,id,m)};
  const route=stand && createGroundPath({...m,stand,taxiRoute},field,network?.poseAt?network:null,air,0,remoteOptions);
  if(!route) throw Error('No safe route to remote parking');
  m.overflow=taxiRoute?'Remote taxiway transfer':'Synthetic remote parking';
  return route;
}

function runwayBookings(rows) {
  const bookings=rows.map(m=>({...m.runwayOccupancy,id:m.runway.id}));
  function reserve(start,end,id,m) {
    const duration=end-start;
    const arrival=m.direction==='arrival';
    for(;;) {
      const clash=bookings.find(b=>b.id===id && start<b.end+1-1e-8 && start+duration>b.start-1+1e-8);
      if(!clash) break;
      start=arrival?clash.end+1:clash.start-duration-1;
    }
    bookings.push({start,end:start+duration,id,m});
    return start;
  }
  reserve.has=m=>bookings.some(b=>b.m===m);
  reserve.release=m=>{
    for(let i=bookings.length-1;i>=0;i--) if(bookings[i].m===m) bookings.splice(i,1);
  };
  return reserve;
}

function journey(m,field,network,previous,reserveCrossing) {
  const arrival=m.direction==='arrival';
  const air=createFlightPath(m,field,network);
  const {airframe}=lookupAircraft(m.visualType??m.type,m.airline);
  const noseOffset=(.5-airframe.noseGear)*airframe.length;
  // Plan backwards from line-up. An aircraft ready up to a minute early
  // queues for the previous runway user. A clear runway needs only a stop.
  const prior=previous?.runwayOccupancy;
  if(prior && prior.end>=air.runwayStart) throw Error('Runway still occupied at clearance');
  const holdSeconds=arrival?0:Math.max(1,(prior?.end??-Infinity)-(air.start-60)+1);
  const options={holdSeconds,reserveCrossing};
  let ground=m.stand && createGroundPath(m,field,network,air,noseOffset,options);
  if(ground && !Number.isInteger(m.pair) && m.occupancy
      && (ground.start<m.occupancy.start||ground.end>m.occupancy.end)) {
    m.standReason='Taxi outside reserved time';
    ground=null;
  }
  if(!ground) {
    reserveCrossing.release(m);
    m.standReason??='No route';
    ground=overflow(m,field,network,air,options);
  }
  return {m,air,ground,airframe,holdSeconds,noseOffset,start:arrival?air.start:ground.start,end:arrival?ground.end:air.end,arrival,
    sample(t,p) {
      const taxi=arrival?t>air.end:t<air.start;
      (taxi?this.ground:air).sample(t,p);
      return m;
    }};
}

// Compare moving taxi poses at half-second intervals. The clearance
// envelope scales with aircraft size. Runway and parking have their own
// reservations and are excluded from this taxiway pass.
function taxiConflict(a,b) {
  if(a.m.pair===b.index) return null;
  const start=Math.max(a.ground.start,b.ground.start), end=Math.min(a.ground.end,b.ground.end);
  if(end<=start) return null;
  const safe=Math.min(22,(a.airframe.length+b.airframe.length)*.24+2);
  const x={},y={};
  for(let t=start;t<end;t+=.5) {
    a.ground.sample(t,x); b.ground.sample(t,y);
    if(Math.hypot(x.x-y.x,x.z-y.z)<safe) return t;
  }
  return null;
}

function waitOnTaxiway(path,at,delay) {
  const entry=path.start+at, speed=path.sample(entry,{}).speed;
  const brake=Math.min(8,Math.max(3,speed/1.5)), resume=entry+delay;
  if(delay<brake || entry+brake>=path.end) return null;
  return {...path,end:path.end+delay,sample(t,out) {
    if(t<=entry) return path.sample(t,out);
    if(t>=resume+brake) return path.sample(t-delay,out);
    const waited=t-entry;
    // Brake to zero at the same point used for the wait. Accelerate
    // smoothly into the original trajectory, with continuous pose and yaw.
    const u=Math.min(brake,waited), v=Math.max(0,t-resume);
    path.sample(entry+u-u*u/(2*brake)+v*v/(2*brake),out);
    out.speed*=1-u/brake+v/brake;
    if(out.speed<1e-8) out.phase='hold';
    return out;
  }};
}

function* taxiOptions(leg,field,network,conflict,reserve) {
  if(!leg.m.stand || leg.m.overflow || reserve.has(leg.m)) return;
  const connection=leg.m.occupancy, ground=leg.originalGround;
  const margin=leg.arrival ? connection.end-ground.end : ground.start-connection.start;
  const step=8, limit=Math.min(maxTaxiDelay,margin);
  for(let delay=step;delay<=limit;delay+=step) {
    if(leg.arrival) {
      for(let at=0;at<Math.min(45,conflict-ground.start-8);at+=12) {
        const path=waitOnTaxiway(ground,at,delay);
        if(path) yield {path,delay};
      }
    } else {
      const path=createGroundPath(leg.m,field,network,leg.air,leg.noseOffset,{
        holdSeconds:leg.holdSeconds+delay,
      });
      if(path) yield {path,delay};
    }
  }
}

function settleTaxiways(plan,legs,field,network,reserve) {
  for(let i=0;i<legs.length;i++) {
    legs[i].index=i;
    legs[i].originalGround=legs[i].ground;
  }
  // Adjacent rows may both be on taxiways for several minutes. Only
  // compare overlapping ground legs within the same apron time window.
  const neighbors=legs.map(a=>legs.filter(b=>a!==b && a.ground.start<b.ground.end+2*maxTaxiDelay
    && b.ground.start<a.ground.end+2*maxTaxiDelay));
  for(let i=0;i<legs.length;i++) {
    const a=legs[i];
    for(const b of neighbors[i]) {
      if(b.index<=i) continue;
      const conflict=taxiConflict(a,b);
      if(conflict===null) continue;
      // Try the outbound leg first, moving the taxi earlier and leaving
      // the line-up time unchanged. Every accepted change clears at least
      // one conflict without reintroducing a cleared conflict.
      for(const leg of a.arrival?[b,a]:[a,b]) {
        let adjusted=false;
        const previous=leg.ground, other=leg===a?b:a;
        const nearby=neighbors[leg.index];
        const wereConflicting=new Set(nearby.filter(n=>taxiConflict(leg,n)!==null));
        const partner=legs[leg.m.pair];
        for(const candidate of taxiOptions(leg,field,network,conflict,reserve)) {
          leg.ground=candidate.path;
          const connects=!partner || (leg.arrival ? leg.ground.end<=partner.ground.start
            : leg.ground.start>=partner.ground.end);
          if(connects && taxiConflict(leg,other)===null
              && !nearby.some(n=>!wereConflicting.has(n) && taxiConflict(leg,n)!==null)) {
            if(leg.arrival) leg.end=leg.ground.end;
            else leg.start=leg.ground.start;
            leg.m.taxiAdjustment={seconds:candidate.delay,action:leg.arrival?'Wait on taxiway':'Release early'};
            adjusted=true;
            break;
          }
          leg.ground=previous;
        }
        if(adjusted) break;
      }
    }
  }
  for(const a of legs) {
    if(a.m.taxiAdjustment) plan.issues.push({kind:'taxi resequenced',sourceIndex:a.m.sourceIndex,...a.m.taxiAdjustment});
    for(const b of neighbors[a.index]) {
      if(b.index<=a.index) continue;
      const time=taxiConflict(a,b);
      if(time!==null) plan.issues.push({kind:'taxi conflict',sourceIndex:a.m.sourceIndex,
        otherSourceIndex:b.m.sourceIndex,time,reason:'Taxi clearance could not be maintained within existing runway and stand reservations'});
    }
  }
}

function rotations(plan,field,network) {
  const reserve=runwayBookings(plan.movements);
  const legs=plan.movements.map((m,i,rows)=>journey(m,field,network,rows[i-1],reserve));
  if(network?.poseAt) settleTaxiways(plan,legs,field,network,reserve);
  // The two halves of a night belong to different days: joinNights makes one trip of them.
  const result=[], nights=new Map();
  for(let i=0;i<legs.length;i++) {
    const a=legs[i];
    if(!a) continue;
    const m=a.m,b=legs[m.pair];
    if(m.overnight || m.visit) { nights.set(m,a); continue; }
    if(b) {
      if(!a.arrival) continue;
      if(!a.m.overflow && !b.m.overflow && a.end<=b.start) {
        const change=(a.end+b.start)/2;
        result.push({start:a.start,end:b.end,parked:[a.ground.end,b.ground.start],legs:[a.m,b.m],sample(t,p) {
          return t<change?a.sample(t,p):b.sample(t,p);
        }});
        continue;
      }
    }
    if(m.pair!==null) {
      const reason=b?'Taxi routes exceed turnaround or are unavailable':'Incomplete turnaround';
      for(const leg of b?[a,b]:[a]) {
        leg.m.pair=null;
        leg.m.standReason=reason;
        reserve.release(leg.m);
        leg.ground=overflow(leg.m,field,network,leg.air,{holdSeconds:1,reserveCrossing:reserve});
        if(leg.arrival) leg.end=leg.ground.end;
        else leg.start=leg.ground.start;
      }
    }
    if(m.overflow) plan.issues.push({kind:m.overflow,sourceIndex:m.sourceIndex,reason:m.standReason});
    else reserveStand(a);
    result.push(a);
  }
  return {trips:result,nights};
}

// A lone movement stands for its reserved time after taxi-in or before the pushback.
function reserveStand(leg) {
  const {occupancy}=leg.m;
  if(occupancy) {
    if(leg.arrival) leg.end=Math.max(leg.end,occupancy.end);
    else leg.start=Math.min(leg.start,occupancy.start);
  }
  leg.parked=leg.arrival?[leg.ground.end,leg.end]:[leg.start,leg.ground.start];
}

function leaveLone(leg,side) {
  if(leg.m.overflow) side.plan.issues.push({kind:leg.m.overflow,sourceIndex:leg.m.sourceIndex,reason:leg.m.standReason});
  else reserveStand(leg);
  side.trips.push(leg);
}

// One trip from yesterday's landing to today's take-off, on the evening's clock.
function joinNights(pairs,evening,morning,unpairedSeconds) {
  for(const [m,n] of pairs) {
    const a=evening.nights.get(m),b=morning.nights.get(n);
    evening.nights.delete(m); morning.nights.delete(n);
    if(m.overflow || n.overflow || a.ground.end>=b.ground.start+day) {
      unlinkNight(m,n,unpairedSeconds);
      leaveLone(a,evening); leaveLone(b,morning);
      continue;
    }
    const change=(a.ground.end+b.ground.start+day)/2;
    evening.trips.push({start:a.start,end:b.end+day,overnight:true,parked:[a.ground.end,b.ground.start+day],legs:[m,n],
      sample(t,p) { return t<change?a.sample(t,p):b.sample(t-day,p); }});
  }
}

// Minute bounds let the viewer reject distant and off-screen legs before evaluating
// the exact pose. Sample both boundaries and allow 5 s of travel at 150 m/s.
function index(rotations,offset,buckets,targets) {
  const pose={};
  for(const trip of rotations) {
    const first=Math.max(0,trip.start+offset),last=Math.min(day,trip.end+offset);
    if(!(last>first)) continue;
    const target={trip,offset,pose:{},handle:null,lights:{},distance:Infinity};
    const [stop,leave]=trip.parked??[Infinity,-Infinity];
    let still=null;
    targets.push(target);
    for(let i=Math.floor(first/bucketSeconds);i<Math.ceil(last/bucketSeconds);i++) {
      const start=Math.max(first,i*bucketSeconds),end=Math.min(last,(i+1)*bucketSeconds);
      if(start-offset>=stop && end-offset<=leave) {
        // Parked for the whole minute: one pose bounds it, however long the stay.
        if(!still) { trip.sample(start-offset,pose); still={x:pose.x,y:pose.y,z:pose.z}; }
        buckets[i].push({target,start,end,...still,radius:420});
        continue;
      }
      let minX=Infinity,minY=Infinity,minZ=Infinity,maxX=-Infinity,maxY=-Infinity,maxZ=-Infinity;
      for(let t=start;;t=Math.min(t+5,end)) {
        trip.sample(t-offset,pose);
        minX=Math.min(minX,pose.x); maxX=Math.max(maxX,pose.x);
        minY=Math.min(minY,pose.y); maxY=Math.max(maxY,pose.y);
        minZ=Math.min(minZ,pose.z); maxZ=Math.max(maxZ,pose.z);
        if(t===end) break;
      }
      const radius=Math.hypot(maxX-minX,maxY-minY,maxZ-minZ)/2+420;
      buckets[i].push({target,start,end,x:(minX+maxX)/2,y:(minY+maxY)/2,z:(minZ+maxZ)/2,radius});
    }
  }
}

function planDay(schedule,field,options,date) {
  const config={...options,date,network:field.route?field:null};
  const plan=spreadLone(joinDay(planFlightDay(schedule,field,config),field,config),field,config);
  try { checkFlightDay(schedule,plan,config); }
  catch(error) { error.dropped=plan.dropped; throw error; }
  return plan;
}

function planTrips(plan,field) {
  const network=field.route?field:null;
  const {trips,nights}=rotations(plan,field,network);
  plan.assumptions.push({kind:'speeds',status:flightSpeedStatus},
    {kind:'path',status:'Synthetic',routing:network?'network':'straight fallback'});
  return {plan,trips,nights};
}

// One day on its own, without the aircraft that stay over from or until another day.
export function compileDay(schedule,field,options) {
  const {plan,trips}=planTrips(planDay(schedule,field,options,options.date??schedule.date),field);
  parkLone([{plan,trips}]);
  return {plan,trips};
}

// Consecutive dates with the aircraft that stay overnight between them. A dated table loops: its evening joins its own
// morning. A night is one trip of the evening it starts in and may end after 86400 s. The nights before the first
// date and after the last one are open, and their movements are left as single trips.
export function compileDays(schedule,field,options,dates) {
  const config={...options,network:field.route?field:null};
  const plans=dates.map(date=>planDay(schedule,field,options,date));
  const spans=schedule.date?plans.map((_,i)=>[i,i]):plans.slice(1).map((_,i)=>[i,i+1]);
  const linked=spans.map(([i,j])=>{
    const pairs=linkNights(plans[i],plans[j],field,config);
    return [i,j,pairs];
  });
  for(const [i,j,pairs] of linked) checkNights(pairs,plans[i],plans[j],config);
  applyVisits(plans,schedule.date?[]:options.visits,field,config);
  giveWay(plans,options.keep,field,config,Boolean(schedule.date));
  const days=plans.map(plan=>planTrips(plan,field));
  for(const [i,j,pairs] of linked) joinNights(pairs,days[i],days[j],config.unpairedSeconds);
  joinVisits(days,plans,field,(leg,side)=>{
    // Without its partner it has the short booking of a lone movement again.
    const {m}=leg, seconds=config.unpairedSeconds ?? 900;
    m.occupancy=leg.arrival ? {start:m.time,end:Math.min(day,m.time+seconds)} : {start:Math.max(0,m.time-seconds),end:m.time};
    leaveLone(leg,side);
  });
  parkLone(days,Boolean(schedule.date));
  return days.map(({plan,trips})=>({plan,trips}));
}

// For the build: the nights that follow each date and the resident aircraft, on stands that no covered date uses.
export function surveyDays(schedule,field,options,dates) {
  const config={...options,network:field.route?field:null}, used=new Map(), nights=[], plans=[];
  const join=(i,evening,morning)=>{
    const pairs=linkNights(evening,morning,field,config);
    checkNights(pairs,evening,morning,config);
    usedStands([evening,morning],used);
    nights[i]={date:evening.date,overnight:pairs.length,
      withoutStand:evening.issues.filter(issue=>issue.kind==='overnight unpaired').length};
  };
  const first=planDay(schedule,field,options,dates[0]);
  plans.push(first);
  let last=first;
  for(let i=1;i<dates.length;i++) {
    const next=planDay(schedule,field,options,dates[i]);
    plans.push(next);
    if(next.date===shift(last.date,1)) join(i-1,last,next);
    else { usedStands([last],used); nights[i-1]={date:last.date,overnight:null,withoutStand:null}; }
    last=next;
  }
  // A dated table repeats its day and a weekday table its week. Otherwise the night after the last date is not covered.
  const weekly=dates.length===7 && schedule.flights.every(f=>f.date==null);
  if(schedule.date || weekly) join(dates.length-1,last,first);
  else { usedStands([last],used); nights[dates.length-1]={date:last.date,overnight:null,withoutStand:null}; }
  const visits=weekly && dates.every((date,i)=>!i || date===shift(dates[i-1],1)) ? chooseVisits(plans,field,config) : [];
  for(const v of visits) used.set(v.stand+'/'+v.type,{stand:field.stands.find(s=>s.id===v.stand),type:v.type});
  return {nights,visits,residents:chooseResidents(field,used)};
}

const shift=(date,days)=>new Date(Date.parse(date+'T00:00Z')+days*day*1000).toISOString().slice(0,10);

// `keep`: lone arrivals that must stay where they are because somebody watches them (flight-stays.js `giveWay`).
export function compileService(block,networkBlock,network=null,localDate,elevation=null,keep=null) {
  const {schedule,options={}}=block;
  const field=network?.runways?network:{...flightNetwork(networkBlock,schedule.airport),...network};
  if(elevation) field.terrainHeight=elevation;
  const date=options.date??schedule.date??localDate;
  const config={...options,residentStands:(block.residents??[]).map(r=>r.stand),visits:block.visits,keep};
  // A dated example loops as one day. Weekly tables use the adjacent weekdays.
  const days=schedule.date?compileDays(schedule,field,config,[date]):compileDays(schedule,field,config,[shift(date,-1),date,shift(date,1)]);
  const [before,current,after]=schedule.date?[days[0],days[0],days[0]]:days;
  const descriptors=new Map();
  for(const {plan} of new Set(days)) for(const m of plan.movements) {
    const t=m.visualType??m.type, key=t+'/'+m.airline;
    if(!descriptors.has(key)) descriptors.set(key,lookupAircraft(t,m.airline));
    m.aircraftDescriptor=descriptors.get(key);
    const {livery}=m.aircraftDescriptor;
    // The catalogue names a carrier only for its own code, never for the neutral paint.
    if(m.airline && !m.airline_name && livery.code===m.airline) {
      m.airline_name=livery.name;
      m.status={...m.status,airline_name:'Derived'};
    }
  }
  // Which flights one aircraft flies is never published: the card says so.
  for(const {plan} of new Set(days)) for(const m of plan.movements)
    m.partnerNumber=m.pair!==null ? plan.movements[m.pair]?.flight_number??null : (m.overnight??m.visit)?.partner.flight_number??null;
  // Neighbouring days hold trips of the same visit: the one of the day in view tells it.
  const residents=residentTrips(block.residents,field,[[before.plan,-day],[current.plan,0],[after.plan,day]]);
  for(const {m} of residents) {
    const key=m.type+'/resident';
    if(!descriptors.has(key)) descriptors.set(key,m.aircraftDescriptor);
    m.aircraftDescriptor=descriptors.get(key);
  }
  const buckets=Array.from({length:day/bucketSeconds},()=>[]), aircraft=[];
  // A watched aircraft that landed before the compiled days stands on until nobody looks.
  for(const k of keep?.watched??[]) if(k.trip && k.offset<-day) index([k.trip],k.offset,buckets,aircraft);
  index(current.trips,0,buckets,aircraft);
  index(before.trips,-day,buckets,aircraft);
  index(after.trips,day,buckets,aircraft);
  index(residents,0,buckets,aircraft);
  const events=[[before,-day],[current,0],[after,day]].flatMap(([{plan},offset])=>plan.movements.map(movement=>({
    at:movement.time+offset,kind:movement.direction==='arrival'?'landing':'takeoff',direction:movement.direction,movement})))
    .sort((a,b)=>a.at-b.at);
  return {...current,buckets,field,residents,aircraft,descriptors:[...descriptors.values()],
    // The next n landings and take-offs strictly after a clock time: [{at, kind, direction, movement}]. `at` is on the same
    // clock: 86400 and above is tomorrow. The list ends with the next day.
    nextMovements(seconds,n=1) {
      let lo=0,hi=events.length;
      while(lo<hi) { const mid=(lo+hi)>>1; if(events[mid].at>seconds) hi=mid; else lo=mid+1; }
      return events.slice(lo,lo+n);
    },
    // The aircraft {trip, offset} that flies a movement and is in the scene at the clock time, or null.
    aircraftOf(movement,seconds) {
      return aircraft.find(({trip,offset,gone})=>!gone && seconds>=trip.start+offset && seconds<trip.end+offset
        && (trip.m===movement || trip.legs?.includes(movement))) ?? null;
    }};
}
