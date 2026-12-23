// SPDX-License-Identifier: GPL-3.0-or-later
// The words of the airport interface. A line is a list of parts: a string, or {code} for the small secondary airport code.
import {airlineOf,legTime,placeOf,publishedLeg,publishedTime,typeOf} from './flight-ui-data.js';
import {clockTime,countdown} from './next-event-text.js';

export const plain=parts=>parts.map(p=>typeof p==='string' ? p : p.code).join('');
const place=(word,p)=>p.name ? [' '+word+' '+p.name,...(p.code && p.code!==p.name ? [{code:' '+p.code}] : [])] : [];
const standName=m=>m?.stand && !m.overflow ? 'stand '+(m.stand.ref??m.stand.id) : null;

const steps={
  deplaning:'passengers getting off',boarding:'passengers boarding','unloading bags':'unloading bags','loading bags':'loading bags',
  fuelling:'refuelling',catering:'loading meals',servicing:'being serviced','on stand':'waiting at the stand',
  'ready for pushback':'ready to leave',pushback:'pushing back',
};
export function stepText(step) {
  if(!step) return null;
  const key=step.trim().toLowerCase();
  return steps[key] ?? key;
}

function lateText(m) {
  const d=m?.boardInfo?.delayMinutes;
  return d>0 ? ' · '+d+' min late' : '';
}
function departs(a,activity,seconds,cities) {
  if(!a.departure) return null;
  const at=activity.next?.kind==='takeoff' ? activity.next.at : legTime(a,a.departure);
  // Hours ahead it is the timetable that is quoted; soon it is the aircraft that is watched.
  const wait=at-seconds, published=publishedLeg(a,a.departure), day=published>=86400 && seconds<86400 ? ' tomorrow' : '';
  const when=wait>=3*3600 ? ' at '+clockTime(published)+day : ' in '+countdown(wait);
  return ['Departs',...place('to',placeOf(a.departure,cities)),when+lateText(a.departure)];
}

// An aircraft type stays on one line: "Embraer 195" never breaks before its number.
const whole=name=>name?.replaceAll(' ','\u00a0') ?? null;
// How far and how long, from the positions of the two airports: a jet at 800 km/h and half an hour to climb, descend and line
// up. An estimate, and said as one.
export function legLength(m) {
  if(!(m?.otherKm>50)) return null;
  const minutes=Math.round((m.otherKm/800*60+30)/5)*5, km=Math.round(m.otherKm/10)*10;
  return 'About '+countdown(minutes*60)+' in the air · '+km.toLocaleString('en-US')+' km';
}
// Without a name the carrier's code is still better than nothing.
const whose=(m,owner)=>owner.name ?? (m.carrier ? 'Airline '+m.carrier : 'Airline not known');

const leavesIn=days=>days<=0 ? 'Leaves later today' : days===1 ? 'Leaves tomorrow' : 'Leaves in '+days+' days';

// The three lines of an aircraft card. a: aircraftOf(), activity: activityOf(), step: what the stand is doing (null when unknown).
export function cardLines(a,activity,seconds,{cities=null,step=null,liveryOf=null}={}) {
  const arrival=a.arrival, departure=a.departure,
    m=arrival && (!departure || ['approaching','landing','taxi-in'].includes(activity.phase)) ? arrival : departure ?? arrival;
  if(!m) {
    const r=a.resident, at=r?.residentStand;
    // Between two of its flights, days apart.
    if(r?.visit) {
      const owner=airlineOf(r,liveryOf);
      return {number:null,color:owner.color,who:[whose(r,owner),whole(typeOf(r))].filter(Boolean).join(' · '),
        doing:['Here for several days · stand '+(at.ref??at.id)],next:[leavesIn(r.visit.to-1-Math.floor(seconds/86400))]};
    }
    return {number:null,color:null,who:[r?.title,whole(typeOf(r))].filter(Boolean).join(' · ') || 'Aircraft',
      doing:[(r?.role==='freighter' ? 'Cargo aircraft' : 'Privately operated')+(at?' · parked at stand '+(at.ref??at.id):' · parked here')],next:['Not a scheduled flight']};
  }
  const owner=airlineOf(m,liveryOf);
  const from=arrival && placeOf(arrival,cities), to=departure && placeOf(departure,cities);
  const stand=standName(m) ?? standName(arrival) ?? standName(departure);
  // A stay of days says how long ago it landed.
  const ago=arrival?.visit ? Math.floor(seconds/86400)-Math.floor((arrival.time+a.offset)/86400) : 0;
  const arrived=(tail='')=>arrival ? ['Landed',...place('from',from),' at '+clockTime(arrival.time)+(ago===1?' yesterday':ago>1?' '+ago+' days ago':'')+tail] : null;
  const takeoff=departure && legTime(a,departure)-seconds;
  const leaves=departure && ['Takes off in '+countdown(takeoff)+' · runway\u00a0'+departure.end.designator+lateText(departure)];
  const work=stepText(activity.step ?? step);
  const unknown=[arrival?.visit && !departure ? leavesIn(arrival.visit.nights-ago) : 'Next flight not in this schedule'], length=departure && legLength(departure);
  let doing,next;
  // An aircraft without the leg its phase speaks of is described by where it stands.
  const lacks=['approaching','landing'].includes(activity.phase) ? !arrival : ['pushback','taxi-out','takeoff','climb'].includes(activity.phase) && !departure;
  switch(lacks ? 'stand' : activity.phase) {
    case 'approaching':
      doing=['Arriving',...place('from',from??{})];
      next=['Lands in '+countdown(legTime(a,arrival)-seconds)+' · runway\u00a0'+arrival.end.designator+lateText(arrival)];
      break;
    case 'landing':
      doing=['Landing',...place('from',from??{})];
      next=[stand ? 'Then taxis to '+stand : 'Then taxis to parking'];
      break;
    case 'taxi-in':
      doing=arrived(' · taxiing to '+(stand??'parking')) ?? ['Taxiing to '+(stand??'parking')];
      next=departs(a,activity,seconds,cities) ?? unknown;
      break;
    case 'pushback':
    case 'taxi-out':
      doing=['Leaving',...place('for',to??{}),activity.phase==='pushback' ? ' · pushing back from '+(stand??'the stand') : ' · taxiing to the runway'];
      next=leaves ?? unknown;
      break;
    case 'takeoff':
      doing=['Taking off',...place('for',to??{})];
      next=length ? [length] : null;
      break;
    case 'climb':
      doing=['Took off',...place('for',to??{}),...(departure?[' at '+clockTime(departure.time)]:[])];
      next=length ? [length] : null;
      break;
    case 'overnight':
      doing=arrived(' · parked overnight') ?? [(departure?.visit ? 'Here for several days' : 'Parked overnight')+(stand?' · '+stand:'')];
      next=departs(a,activity,seconds,cities) ?? unknown;
      break;
    case 'resident':
      doing=['Based at this airport'+(stand?' · '+stand:'')];
      next=departs(a,activity,seconds,cities) ?? ['No flight planned today'];
      break;
    default:
      doing=arrived(' · '+(work ?? 'at '+(stand??'the stand'))) ?? [stand ? 'At '+stand+(work?' · '+work:'') : work ?? 'Parked'];
      next=departs(a,activity,seconds,cities) ?? unknown;
  }
  return {number:m.flight_number||m.callsign||null,color:owner.color,
    who:[whose(m,owner),whole(typeOf(m))].filter(Boolean).join(' · '),doing,next};
}

// The landing or take-off as an event of the next-event line (next-event.js).
export function flightEvent({m,at},cities=null) {
  const landing=m.direction==='arrival', p=placeOf(m,cities);
  const where=p.name ? (landing?' from ':' to ')+p.name : '';
  return {at,scheduled:at-m.time+publishedTime(m) || at,lead:(landing?'Landing':'Take-off')+where,later:(landing?'arrival':'departure')+where,
    tail:landing && m.end ? 'runway\u00a0'+m.end.designator : null};
}

// ---------------------------------------------------------------------------------------------- the board

export function eventLabel(info) {
  if(info.kind==='cancelled') return 'Cancelled';
  if(!info.event) return 'Scheduled';
  const d=info.delayMinutes;
  const delta=d===0?'On time':Math.abs(d)+' min '+(d<0?'early':'late');
  const next=info.event.slice(0,10)===info.scheduled.slice(0,10)?'':info.event.slice(5,10)+' ';
  return (info.kind==='actual'?'Actual ':'Est. ')+next+info.event.slice(11)+' · '+delta;
}
const doingNow={approaching:'On approach',landing:'Landing','taxi-in':'Landed · taxiing in',stand:'At the stand',overnight:'At the stand',resident:'At the stand',
  pushback:'Pushing back','taxi-out':'Taxiing out',takeoff:'Taking off',climb:'Departed'};
// One row: {time, tomorrow, place, code, airline, color, status, late, arrival}. `activity` is that of the aircraft now in the scene, or null.
export function boardRow({m,at,scheduled},activity,seconds,{cities=null,liveryOf=null}={}) {
  const p=placeOf(m,cities), owner=airlineOf(m,liveryOf), arrival=m.direction==='arrival', info=m.boardInfo;
  const landed=activity && ['taxi-in','stand','overnight','resident','pushback','taxi-out','takeoff','climb'].includes(activity.phase);
  let status;
  if(info?.kind==='cancelled') status='Cancelled';
  else if(at<=seconds) status=arrival ? (activity?.phase==='landing' ? 'Landing' : landed && activity.phase==='taxi-in' ? doingNow['taxi-in'] : 'Landed') : activity?.phase==='takeoff' ? 'Taking off' : 'Departed';
  else if(activity && (arrival ? !landed : ['stand','overnight','resident','pushback','taxi-out','takeoff'].includes(activity.phase))) status=doingNow[activity.phase];
  else status=null;
  // The published times of a live board stay beside what the scene shows.
  if(info?.event) status=[status,eventLabel(info)].filter(Boolean).join(' · ');
  return {time:clockTime(scheduled),tomorrow:scheduled>=86400,place:p.name ?? 'Not known',code:p.code && p.code!==p.name ? p.code : null,arrival,
    airline:owner.name ?? (m.carrier && !m.flight_number?.startsWith(m.carrier) ? m.carrier : null),named:Boolean(owner.name),number:m.flight_number||null,color:owner.color,status:status ?? 'Scheduled',
    late:info?.kind==='cancelled' || info?.delayMinutes>0};
}
