// SPDX-License-Identifier: GPL-3.0-or-later
// What the airport interface knows about a movement. Every view reads flights through this file. It prefers the fields and
// functions of the flight-activity contract (`other_city`, `other_label`, `other_country`, `other_name`, `nextMovements`, `flight-activity.js`)
// and derives what it can from the plan when they are absent. Pure functions, no DOM.
import {plainText} from './flight-places.js';

const DAY=86400;
// A movement stays "now" this long after its runway time.
export const LINGER_S=20;

const typeNames={
  A318:'Airbus A318',A319:'Airbus A319',A320:'Airbus A320',A321:'Airbus A321',
  A19N:'Airbus A319neo',A20N:'Airbus A320neo',A21N:'Airbus A321neo',A321NX:'Airbus A321neo',
  A319S:'Airbus A319',A320S:'Airbus A320',A321S:'Airbus A321',
  A306:'Airbus A300',A310:'Airbus A310',A332:'Airbus A330-200',A333:'Airbus A330-300',A338:'Airbus A330-800',A339:'Airbus A330-900',
  A343:'Airbus A340-300',A346:'Airbus A340-600',A359:'Airbus A350-900',A35K:'Airbus A350-1000',A388:'Airbus A380',
  BCS1:'Airbus A220-100',BCS3:'Airbus A220-300',A221:'Airbus A220-100',A223:'Airbus A220-300',
  B733:'Boeing 737-300',B734:'Boeing 737-400',B735:'Boeing 737-500',B736:'Boeing 737-600',B737:'Boeing 737-700',B738:'Boeing 737-800',
  B73H:'Boeing 737-800',B739:'Boeing 737-900',B37M:'Boeing 737 MAX 7',B38M:'Boeing 737 MAX 8',B39M:'Boeing 737 MAX 9',B3XM:'Boeing 737 MAX 10',
  B712:'Boeing 717',B744:'Boeing 747-400',B748:'Boeing 747-8',B752:'Boeing 757-200',B753:'Boeing 757-300',B757:'Boeing 757',
  B762:'Boeing 767-200',B763:'Boeing 767-300',B764:'Boeing 767-400',B772:'Boeing 777-200',B773:'Boeing 777-300',B77W:'Boeing 777-300ER',
  B788:'Boeing 787-8',B789:'Boeing 787-9',B78X:'Boeing 787-10',
  E170:'Embraer 170',E175:'Embraer 175',E75L:'Embraer 175',E75S:'Embraer 175',E190:'Embraer 190',E195:'Embraer 195',
  E290:'Embraer 190-E2',E295:'Embraer 195-E2',
  AT42:'ATR 42',AT43:'ATR 42-300',AT45:'ATR 42-500',AT46:'ATR 42-600',AT72:'ATR 72',AT73:'ATR 72-200',AT75:'ATR 72-500',AT76:'ATR 72-600',ATR72:'ATR 72',
  DH8A:'Dash 8-100',DH8B:'Dash 8-200',DH8C:'Dash 8-300',DH8D:'Dash 8-400',Q400:'Dash 8-400',DHC8:'Dash 8',
  CRJ1:'Bombardier CRJ100',CRJ2:'Bombardier CRJ200',CRJ7:'Bombardier CRJ700',CRJ9:'Bombardier CRJ900',CRJX:'Bombardier CRJ1000',
  C25A:'Cessna Citation CJ2',C25B:'Cessna Citation CJ3',C25C:'Cessna Citation CJ4',C25M:'Cessna Citation M2',C56X:'Cessna Citation Excel',
  C680:'Cessna Citation Sovereign',C68A:'Cessna Citation Latitude',
  C150:'Cessna 150',C152:'Cessna 152',C172:'Cessna 172',C182:'Cessna 182',C182T:'Cessna 182',
  R22:'Robinson R22',R44:'Robinson R44',R66:'Robinson R66',EC135:'Airbus H135',H135:'Airbus H135',
};
const hasName=(table,key)=>typeof key==='string' && Object.hasOwn(table,key);
// The name a passenger would read, or null for a type we cannot name. Never the raw code.
export const typeName=type=>hasName(typeNames,type) ? typeNames[type] : null;
// The type as it may be stated: a stand-in model is not presented as a fact about the flight.
export const typeOf=m=>typeName(m?.typeFallback ? m.sourceType : m?.type);

const text=value=>typeof value==='string' && value.trim() ? value.trim() : null;
export const codeOf=m=>text(m?.other_iata) ?? text(m?.other_airport)
  ?? text(m?.direction==='arrival' ? m?.origin : m?.destination);

// City names by airport code from the reference schedule, for rows that reach us without them (a live board carries codes only).
export function cityIndex(schedule) {
  const places=new Map();
  for(const f of schedule?.flights ?? []) {
    const city=text(f?.other_city);
    if(!city) continue;
    const place={city:text(f.other_label) ?? city,country:text(f.other_country),name:text(f.other_name)};
    for(const code of [f.other_iata,f.other_airport,f.direction==='arrival'?f.origin:f.destination])
      if(text(code) && !places.has(code)) places.set(code,place);
  }
  return places;
}
// {name: what to call it, code: the secondary code or null, country, airport}. `name` is the code only when no city is known.
export function placeOf(m,cities=null) {
  const code=codeOf(m);
  const known=text(m?.other_city) ? {city:text(m.other_label) ?? text(m.other_city),country:text(m.other_country),name:text(m.other_name)}
    : cities?.get(m?.other_iata) ?? cities?.get(m?.other_airport) ?? cities?.get(code) ?? null;
  if(known) return {name:known.city,code,country:known.country,airport:known.name};
  return {name:text(m?.other_name) ?? code,code:text(m?.other_name)?code:null,country:text(m?.other_country),airport:text(m?.other_name)};
}

// Airlines reach us as a registry writes them ("NORWEGIAN AIR SHUTTLE AOC"). A label in capitals becomes ordinary words, short
// ones that read as initials (LOT, KLM) stay, and a legal form at the end goes. A label with lower case keeps its spelling.
const legal=/[\s,]+(?:AOC|A\/S|LTD|LIMITED|LLC|INC|GMBH|PLC|DAC|UAB|S\.?P\.?A|S\.?R\.?L|S\.A|SP\.? Z ?O\.? ?O)\.?$/i;
const shortWords=new Set(['AIR','SKY','JET','SUN','FLY','SEA','RED','BLU','NEW','THE','AND','OF','DE','DU','LA','LE']);
export function airlineLabel(label) {
  let name=text(label);
  if(!name || !plainText(name)) return null;
  while(legal.test(name) && name.replace(legal,'')) name=name.replace(legal,'');
  if(/\p{Ll}/u.test(name)) return name;
  return name.replace(/[\p{Lu}\p{M}]+/gu,word=>word.length<4 && !shortWords.has(word) || !/[AEIOUY\u00c0-\u00dd]/.test(word) ? word
    : word[0]+word.slice(1).toLowerCase());
}
const pale=hex=>typeof hex==='string' && /^#[a-f0-9]{6}$/i.test(hex)
  && [1,3,5].every(i=>parseInt(hex.slice(i,i+2),16)>215);
// `liveryOf(code)` returns the paint the aircraft wears; the neutral paint names no airline.
export function airlineOf(m,liveryOf=null) {
  const livery=m?.aircraftDescriptor?.livery ?? (m?.airline ? liveryOf?.(m.airline) : null);
  const own=livery && livery.code!=='DEFAULT' && livery.code===m?.airline ? livery : null;
  const said=text(m?.airline_name), readable=said && /\p{Ll}/u.test(said);
  const name=m?.unassigned_service ? null : readable ? airlineLabel(said) : text(own?.name) ?? airlineLabel(said);
  return {name,color:own ? (pale(own.tail) ? own.accent : own.tail) ?? null : null};
}

// ---------------------------------------------------------------------------------------------- one aircraft

const aircraft=new WeakMap();
// The two legs of a trip record of the flight service. `offset` moves the neighbouring days' trips onto this day's clock.
export function aircraftOf(trip,offset=0) {
  let legs=aircraft.get(trip);
  if(!legs) {
    const pose={};
    const first=trip.m ?? trip.sample(trip.start,pose), last=trip.m ?? trip.sample(trip.end,pose);
    legs={arrival:[first,last].find(m=>m?.direction==='arrival')??null,
      departure:[last,first].find(m=>m?.direction==='departure')??null,
      // An aircraft that flies nothing: a resident of the airfield.
      resident:first?.direction ? null : first};
    aircraft.set(trip,legs);
  }
  return {...legs,trip,offset};
}
// The runway time of a leg on the clock. A trip that stays the night starts on one day and leaves on the next (`overnight`).
// How many midnights lie between the two flights of a trip.
export const nightsOf=trip=>trip?.legs ? trip.nights ?? (trip.overnight ? 1 : 0) : trip?.overnight && !trip.m ? 1 : 0;
export const legTime=(a,m)=>m.time+a.offset+(m===a.departure ? nightsOf(a.trip)*DAY : 0);
// The published time of a movement in seconds from the midnight its `time` counts from: what a timetable or a board shows.
// The runway time `time` is the simulation's. A flight announced for before midnight and flown after it is negative here.
export const publishedTime=m=>{
  const minute=m.scheduledMinute ?? m.minute;
  return Number.isFinite(minute) ? (minute-(m.boardInfo?.delayMinutes ?? 0))*60 : m.time;
};
export const publishedLeg=(a,m)=>legTime(a,m)-m.time+publishedTime(m);
// The aircraft that flies a movement, if it is in the scene at this clock time.
export function aircraftFor(service,m,seconds) {
  if(typeof service?.aircraftOf==='function') {
    const found=service.aircraftOf(m,seconds);
    return found && aircraftOf(found.trip,found.offset);
  }
  const bucket=service?.buckets?.[Math.floor(seconds/60)] ?? [];
  for(const c of bucket) {
    if(seconds<c.start || seconds>=c.end) continue;
    const a=aircraftOf(c.target.trip,c.target.offset);
    if(a.arrival===m || a.departure===m) return a;
  }
  return null;
}

export const PHASES=['approaching','landing','taxi-in','stand','pushback','taxi-out','takeoff','climb','overnight','resident'];
// Accepts the contract's wording ("taxiing in", "taxi_in", "at the stand") as well as the names above.
export function phaseName(value) {
  const s=String(value??'').toLowerCase().replace(/[^a-z]+/g,' ').trim();
  if(!s) return null;
  if(/resident|based/.test(s)) return 'resident';
  if(/overnight|night stop/.test(s)) return 'overnight';
  if(/push/.test(s)) return 'pushback';
  if(/taxi/.test(s)) return /\bin\b/.test(s) ? 'taxi-in' : 'taxi-out';
  if(/climb/.test(s)) return 'climb';
  if(/tak(e|ing) ?off/.test(s)) return 'takeoff';
  if(/landing|rollout/.test(s)) return 'landing';
  if(/approach|final/.test(s)) return 'approaching';
  if(/stand|turnaround|parked|servic/.test(s)) return 'stand';
  return null;
}
const nextKind=value=>/land|arriv/.test(String(value).toLowerCase()) ? 'landing' : 'takeoff';

const samplePose={};
function derived(a,seconds) {
  const t=seconds-a.offset, m=a.trip.sample(t,samplePose), phase=samplePose.phase;
  const arriving=m.direction==='arrival';
  if(m.resident) return {phase:'resident',step:null,since:null,next:null};
  let name;
  if(phase==='approach' || phase==='final' || phase==='flare') name=m.time-t>25 ? 'approaching' : 'landing';
  else if(phase==='rollout' || phase==='exit') name='landing';
  else if(phase==='parked') name='stand';
  else if(phase==='pushback') name='pushback';
  else if(phase==='lineup' || phase==='takeoff-roll' || phase==='rotation') name=phase==='lineup'?'taxi-out':'takeoff';
  else if(phase==='climb' || phase==='turn') name='climb';
  else name=arriving ? 'taxi-in' : 'taxi-out';
  const next=arriving && t<m.time ? {kind:'landing',at:legTime(a,m)}
    : a.departure && seconds<legTime(a,a.departure) ? {kind:'takeoff',at:legTime(a,a.departure)} : null;
  return {phase:name,step:null,since:null,next};
}
// {phase, step, since, next: {kind, at} | null}. `external` is flight-activity.js's function (aircraft, clockSeconds).
export function activityOf(a,seconds,external=null) {
  const own=derived(a,seconds);
  if(typeof external!=='function') return own;
  let given=null;
  try { given=external(a,seconds); } catch { /* fall back to the plan */ }
  const phase=phaseName(given?.phase);
  if(!phase) return own;
  return {phase,step:text(given.step),since:Number.isFinite(given.since)?given.since:null,
    next:Number.isFinite(given.next?.at) ? {kind:nextKind(given.next.kind),at:given.next.at} : own.next};
}

// ---------------------------------------------------------------------------------------------- the day's list

const weekdayOf=date=>(new Date(date+'T00:00Z').getUTCDay()+6)%7;
const nextDate=date=>new Date(Date.parse(date+'T00:00Z')+DAY*1000).toISOString().slice(0,10);
// Rows of the next local day: from the service when it knows them, so that an aircraft already here for the night is found,
// else from the schedule, since the plan covers one day. `at` counts from this day's midnight.
function tomorrow(source,before) {
  if(typeof source.service.nextMovements==='function')
    return source.service.nextMovements(DAY-.5,source.service.plan.movements.length+1000)
      .filter(e=>e.movement && e.at>=DAY && e.at<=DAY+before).map(e=>({m:e.movement,at:e.at,tomorrow:true}));
  const {schedule,options={}}=source.block, date=nextDate(source.date), weekday=weekdayOf(date);
  const loops=schedule.date || options.date;
  const rows=[];
  for(const f of schedule.flights) {
    if(!Number.isInteger(f?.minute) || f.minute*60>before) continue;
    if(!loops && (f.date!=null && f.date!==date || f.weekday!=null && f.weekday!==weekday)) continue;
    if(loops && f.date!=null && f.date!==(options.date??schedule.date)) continue;
    const airline=f.airline ?? (hasName(options.brands??{},f.airline_name) ? options.brands[f.airline_name] : null);
    rows.push({m:{...f,airline},at:DAY+f.minute*60,tomorrow:true});
  }
  return rows;
}
// The next `n` runway events from the clock time on: [{m, at}], at in seconds from this day's midnight.
// source: {service, block, date}.
export function upcoming(source,seconds,n=1) {
  const from=seconds-LINGER_S, given=source.service.nextMovements ?? source.service.plan.nextMovements;
  if(typeof given==='function') {
    const rows=given.call(source.service.nextMovements?source.service:source.service.plan,from,n) ?? [];
    return rows.map(r=>{
      const m=r.movement ?? r.m ?? r, at=r.at ?? m.time;
      return {m,at:at<from ? at+DAY : at};
    });
  }
  const rows=source.service.plan.movements.filter(m=>m.time>=from).slice(0,n).map(m=>({m,at:m.time}));
  if(rows.length<n) rows.push(...tomorrow(source,DAY).sort((a,b)=>a.at-b.at).slice(0,n-rows.length));
  return rows;
}

export const BOARD_PAST_S=600, BOARD_AHEAD_S=12*3600;
// Rows for the board: movements from ten minutes ago to twelve hours ahead, plus cancelled rows of a live board, by scheduled
// time. `at` is the runway time, `scheduled` the published one; both count from this day's midnight, 86400 and above is tomorrow.
export function boardRows(source,seconds,cancelled=[],limit=40) {
  const rows=[];
  for(const m of source.service.plan.movements) {
    if(m.time<seconds-BOARD_PAST_S || m.time>seconds+BOARD_AHEAD_S) continue;
    rows.push({m,at:m.time,scheduled:publishedTime(m)});
  }
  for(const m of cancelled) {
    const at=m.minute*60;
    if(m.boardInfo?.kind==='cancelled' && at>=seconds-BOARD_PAST_S && at<=seconds+BOARD_AHEAD_S) rows.push({m,at,scheduled:at});
  }
  for(const r of tomorrow(source,seconds+BOARD_AHEAD_S-DAY)) rows.push({...r,scheduled:DAY+publishedTime(r.m)});
  return rows.sort((a,b)=>a.scheduled-b.scheduled || a.at-b.at).slice(0,limit);
}
