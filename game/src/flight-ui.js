// SPDX-License-Identifier: GPL-3.0-or-later
// The interface of one airport: the provider of the next-event line, the arrivals and departures, the card of an aircraft.
// Driven by the flight layer's frame, once a second. It listens to the keyboard only while the board or a card is open.
import {Vector3} from 'three';
import {LINGER_S,activityOf,aircraftFor,aircraftOf,boardRows,cityIndex,legTime,placeOf,upcoming} from './flight-ui-data.js';
import {boardRow,cardLines,flightEvent} from './flight-text.js';
import {airportInView,behind,eventView,ofField,onField} from './airport-field.js';
import {boardSourceLine,boardView} from './flight-board-view.js';
import {flightCard} from './flight-card.js';

const DAY=86400;
// How long before the runway event a skip lands: the last 2 km of an approach, the line-up of a departure.
export const LEAD_S={arrival:30,departure:35};
// How long after a skip the aircraft may take to come into the city's bounds before the camera stays at the runway.
const WATCH_S=60;
// What an aircraft does and since when, from the flight-activity contract when that module is in the build.
const found=import.meta.env ? Object.values(import.meta.glob('./flight-activity.js',{eager:true})) : [];
const flightActivity=found[0]?.flightActivity ?? found[0]?.activityAt ?? found[0]?.default ?? null;

export function skipTarget(at,lead,date) {
  const start=at-lead, days=Math.floor(start/DAY);
  return {date:new Date(Date.parse(date+'T00:00Z')+days*DAY*1000).toISOString().slice(0,10),seconds:start-days*DAY,days};
}

// source(): {service, block, date}; reference: the schedule the scene came with; live(): the applied board ({mode, updatedAt, rows}) or null; status(m, seconds): the stand's work;
// details(m, seconds, phase): provenance lines. view: {controls, follow, inside(x, z), parent}, absent where the camera is not ours.
export function createFlightUI({source,reference,live=()=>null,status=()=>null,details,clock=null,view=null,elevation=null,liveryOf=null,
  boardSource='Airport',activity=flightActivity,onSkip=()=>{},redraw=()=>{}}) {
  const parent=view?.parent ?? globalThis.document?.body, point=new Vector3(), pose={};
  // A live board carries codes only, so the city names come from the reference schedule.
  const cities=cityIndex(reference);
  let board=null,shown=[],card=null,selected=null,selectedOn=null,seconds=0,last=-Infinity,travel=()=>null,listening=false,failures=0;
  // The time on the clock of the plan in use. The clock may already show the next day while the plan of that day is compiled
  // only in the next frame of the layer: then it is a time after midnight of the plan's day.
  const noon=date=>Date.parse(date+'T12:00Z')/1000;
  function now() {
    if(!clock) return seconds;
    const {service,block,date}=source(), t=clock.localSeconds();
    if(!service.plan.date || block?.schedule?.date || block?.options?.date) return t;
    const ahead=noon(clock.serviceDate())-noon(date);
    return Math.abs(ahead)===DAY ? t+ahead : t;
  }
  const field=()=>source().service.field;
  const present=a=>a && now()>=a.trip.start+a.offset && now()<a.trip.end+a.offset;
  function sample(a) {
    a.trip.sample(now()-a.offset,pose);
    const surface=elevation && pose.y-pose.ground<50 ? elevation(pose.x,pose.z) : NaN;
    if(Number.isFinite(surface)) pose.y+=surface-pose.ground;
    return pose;
  }
  const inside=a=>{ if(!present(a)) return false; const p=sample(a); return !view?.inside || view.inside(p.x,p.z); };

  function key(event) {
    if(event.key!=='Escape' || event.defaultPrevented) return;
    if(card) card.close(); else board?.close();
  }
  function listen() {
    const wanted=Boolean(card || board?.isOpen);
    if(wanted===listening) return;
    listening=wanted;
    window[wanted?'addEventListener':'removeEventListener']('keydown',key);
  }
  // The aircraft a skip is about, until it is in view: the plan of another day is only compiled in the layer's next frame, and
  // an aircraft on approach may still be outside the city.
  let watched=null;
  view?.controls?.addEventListener?.('input',()=>{ watched=null; });
  function watch() {
    const {service}=source(), t=now(), {direction,sourceIndex,left}=watched;
    const e=service.nextMovements?.(t-LINGER_S,8).find(e=>e.direction===direction && e.movement.sourceIndex===sourceIndex);
    if(!e || t<watched.from-1 || t>watched.from+left) { watched=null; return; }
    const a=aircraftFor(service,e.movement,t);
    if(a && inside(a) && select(a) && following) { following.start(e.movement.end.heading_deg); card.refresh(); }
  }
  function goTo(target) {
    view?.follow?.stop();
    view?.controls?.flyTo(target);
    redraw();
  }

  // ---------------------------------------------------------------- the aircraft
  function leg(a) { return a.trip.sample(now()-a.offset,pose); }
  function lines() {
    const a=selected;
    if(!present(a)) return null;
    const m=leg(a);
    return cardLines(a,activityOf(a,now(),activity),now(),{cities,step:status(m,now()),liveryOf});
  }
  // One ride for the open card, whichever day's plan its aircraft is read from: a new plan does not restart the camera.
  const rideId={};
  const following=view?.follow && {
    possible:()=>inside(selected),
    active:()=>selected!==null && view.follow.following===rideId,
    // `heading`: seen from behind something that goes this way (degrees), with what lies ahead in view, as after a skip.
    start(heading=null) {
      const chase=Number.isFinite(heading);
      view.follow.follow({id:rideId,quiet:true,...(chase ? {azimuth:behind(heading)} : {}),ended:()=>card?.refresh(),distance:125,polar:chase ? 1.3 : 1.12,label:lines()?.who.split(' · ')[0] ?? 'aircraft',
        // Off the edge of the city there is nothing under the aircraft: the camera stays behind.
        // On a phone the card covers the lower part of the screen, so the aircraft rides above the middle.
        anchor:out=>inside(selected) ? out.set(pose.x,pose.y+(innerWidth<=620 ? -20 : 3),pose.z) : null});
      redraw();
    },
    stop() { if(view.follow.following===rideId) view.follow.stop(); },
  };
  // False when the aircraft has left since it was drawn: there is nothing to say about it any more.
  function select(a) {
    watched=null;
    card?.close();
    board?.close();
    if(!present(a)) return false;
    selected=a;
    selectedOn=source().date;
    card=flightCard({lines,parent,follow:following||null,onClose() { card=null; selected=null; listen(); },
      details() {
        const m=leg(selected), p=m.resident ? {} : placeOf(m,cities);
        const airport=[p.airport,p.country].filter(Boolean).join(', ');
        return [...(airport ? [airport+(p.code?' · '+p.code:'')] : []),...details(m,now(),activityOf(selected,now(),activity).phase)];
      }});
    listen();
    return true;
  }
  // The selected aircraft in a plan compiled since: the same resident on its stand, or the aircraft that flies one of its
  // flights, at about the same moment. It may be on its way since the day before. Null when it is not in the scene.
  function again() {
    const old=selected, {service,date}=source(), t=now(), legs=[old.departure,old.arrival].filter(Boolean);
    const moment=(a,m,day)=>noon(day)+legTime(a,m);
    for(const {trip,offset,gone} of service.aircraft ?? []) {
      if(gone || t<trip.start+offset || t>=trip.end+offset) continue;
      const a=aircraftOf(trip,offset);
      // One stay of days, whichever of its flights this plan knows.
      if(old.trip.visit) { if(trip.visit===old.trip.visit) return a; continue; }
      if(old.resident || a.resident) {
        if(old.resident && a.resident && old.resident.role===a.resident.role && old.resident.residentStand.id===a.resident.residentStand.id) return a;
        continue;
      }
      for(const m of [a.departure,a.arrival]) for(const was of legs) {
        if(!m || m.direction!==was.direction || Math.abs(moment(a,m,date)-moment(old,was,selectedOn))>DAY/2) continue;
        if(m.flight_number ? m.flight_number===was.flight_number : !was.flight_number && m.scheduledMinute===was.scheduledMinute && m.type===was.type) return a;
      }
    }
    return null;
  }

  // ---------------------------------------------------------------- the board
  function rows() {
    const t=now(), {service}=source();
    shown=boardRows(source(),t,live()?.rows);
    return shown.map(r=>{
      const a=r.m.boardInfo?.kind==='cancelled' ? null : aircraftFor(service,r.m,t);
      return {...boardRow(r,a && activityOf(a,t,activity),t,{cities,liveryOf}),present:Boolean(a)};
    });
  }
  function choose(i) {
    const {m}=shown[i], a=aircraftFor(source().service,m,now());
    if(!a || !select(a)) return;
    if(following && inside(a)) { following.start(); card.refresh(); }
    else if(view) goTo(eventView(m,field(),elevation));
  }
  function open(from) {
    card?.close();
    board??=boardView({name:'Arrivals and departures',rows,choose,parent,travel:()=>travel(),onToggle:listen,
      note:()=>boardSourceLine(live(),boardSource,source().block.schedule.timeZone)});
    board.open(from);
  }

  // ---------------------------------------------------------------- the next event (next-event.js)
  const place=clock && view ? {
    id:'airport',
    distance:(camera,target,was)=>airportInView(field(),camera,target,point,was),
    next(t) {
      const from=now(), [row]=upcoming(source(),from,1);
      return row ? {...flightEvent({...row,at:row.at+t-from},cities),id:row.m.sourceIndex,m:row.m} : null;
    },
    show(event) {
      watched=null;
      // The aircraft itself where it is in the scene, else the place where it will be.
      const a=event.m.end && following ? aircraftFor(source().service,event.m,now()) : null;
      if(a && inside(a) && select(a)) { following.start(pose.phase==='parked' ? null : event.at-now()<=LEAD_S.departure+1 ? event.m.end.heading_deg : pose.heading*180/Math.PI); card.refresh(); return; }
      const m=event.m.end ? event.m : null;
      // Tomorrow's flights have no runway yet: show the one in use today.
      const any=m ?? source().service.plan.movements.find(o=>o.direction===event.m.direction);
      if(any) goTo(eventView(any,field(),elevation));
    },
    skip:clock.playAt ? event=>{
      const to=skipTarget(event.at,LEAD_S[event.m.direction],clock.serviceDate());
      onSkip(to);
      clock.playAt(to.date,to.seconds,1);
      card?.close();
      place.show(event);
      if(following && !card) watched={direction:event.m.direction,sourceIndex:event.m.sourceIndex,from:to.seconds,left:WATCH_S};
    } : undefined,
    list:{label:'Flights',isOpen:()=>Boolean(board?.isOpen),open(from) { board?.isOpen ? board.close() : open(from); }},
  } : null;

  // A mistake in the interface closes the interface. It never reaches the loop that draws the aircraft.
  function failed(error) {
    if(!failures++) console.warn('Flight interface closed after an error:',error);
    for(const view of [card,board]) try { view?.close(); } catch { view.remove(); }
    card=selected=null;
    listen();
  }
  const safe=(fn,otherwise)=>(...args)=>{ try { return fn(...args); } catch(error) { failed(error); return otherwise; } };
  if(place) {
    for(const name of ['show','skip']) if(place[name]) place[name]=safe(place[name]);
    place.distance=safe(place.distance,null);
    place.next=safe(place.next,null);
    place.list.open=safe(place.list.open);
  }

  return {
    place,open:safe(open),select:safe(select,false),
    // A press on the runway, the apron or the terminal.
    pickField:safe((x,z)=>{ if(!view || !onField(field(),x,z)) return false; open(); return true; },false),
    // A press on a building: a terminal or another building of the airfield. `outline`: its footprint, [x, z] points.
    pickTerminal:safe((x,z,properties={},outline=[])=>{
      const terminal=[properties.aeroway,properties.building,properties.kind].some(v=>v==='terminal');
      if(!view || !ofField(field(),x,z,{outline,terminal})) return false;
      open();
      return true;
    },false),
    setTravel(fn) { travel=fn; },
    close:safe(()=>{ card?.close(); board?.close(); }),
    // Whether the open card is about this aircraft.
    holds:trip=>Boolean(card) && selected?.trip===trip,
    // The plan was compiled again: keep the open card, and the ride, on the same aircraft, or close them.
    rebind:safe(()=>{
      if(!card || !selected) return;
      const a=again();
      if(!a) { card.close(); return; }
      selected=a;
      selectedOn=source().date;
      card.refresh();
    }),
    frame:safe((time,wall)=>{
      seconds=time;
      if(watched) watch();
      if(wall-last<1000) return;
      last=wall;
      card?.refresh();
      board?.refresh();
    }),
    stats:()=>({board:Boolean(board?.isOpen),card:Boolean(card),listening,failures}),
    dispose() { card?.close(); board?.close(); board?.dispose(); },
  };
}
