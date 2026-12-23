// SPDX-License-Identifier: GPL-3.0-or-later
// The interface of one airport: the provider of the next-event line, the arrivals and departures, the card of an aircraft.
// Driven by the flight layer's frame, once a second. It listens to the keyboard only while the board or a card is open.
import {Vector3} from 'three';
import {activityOf,aircraftFor,boardRows,cityIndex,placeOf,upcoming} from './flight-ui-data.js';
import {boardRow,cardLines,flightEvent} from './flight-text.js';
import {airportInView,eventView,onField} from './airport-field.js';
import {boardSourceLine,boardView} from './flight-board-view.js';
import {flightCard} from './flight-card.js';

const DAY=86400;
// How long before the runway event a skip lands: the last 2.5 km of an approach, the line-up of a departure.
export const LEAD_S={arrival:40,departure:35};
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
  let board=null,shown=[],card=null,selected=null,seconds=0,last=-Infinity,travel=()=>null,listening=false;
  const now=()=>clock ? clock.localSeconds() : seconds;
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
  const following=view?.follow && {
    possible:()=>inside(selected),
    active:()=>view.follow.following===selected && selected!==null,
    start() {
      const a=selected;
      view.follow.follow({id:a,ended:()=>card?.refresh(),distance:125,polar:1.12,label:lines()?.who.split(' · ')[0] ?? 'aircraft',
        // Off the edge of the city there is nothing under the aircraft: the camera stays behind.
        // On a phone the card covers the lower part of the screen, so the aircraft rides above the middle.
        anchor:out=>inside(a) ? out.set(pose.x,pose.y+(innerWidth<=620 ? -20 : 3),pose.z) : null});
      redraw();
    },
    stop() { if(view.follow.following===selected) view.follow.stop(); },
  };
  function select(a) {
    card?.close();
    board?.close();
    selected=a;
    card=flightCard({lines,parent,follow:following||null,onClose() { card=null; selected=null; listen(); },
      details() {
        const m=leg(selected), p=m.resident ? {} : placeOf(m,cities);
        const airport=[p.airport,p.country].filter(Boolean).join(', ');
        return [...(airport ? [airport+(p.code?' · '+p.code:'')] : []),...details(m,now(),activityOf(selected,now(),activity).phase)];
      }});
    listen();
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
    if(!a) return;
    select(a);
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
      const [row]=upcoming(source(),t,1);
      return row ? {...flightEvent(row,cities),id:row.m.sourceIndex,m:row.m} : null;
    },
    show(event) {
      const m=event.m.end ? event.m : null;
      // Tomorrow's flights have no runway yet: show the one in use today.
      const any=m ?? source().service.plan.movements.find(o=>o.direction===event.m.direction);
      if(any) goTo(eventView(any,field(),elevation));
    },
    skip:clock.playAt ? event=>{
      const to=skipTarget(event.at,LEAD_S[event.m.direction],clock.serviceDate());
      onSkip(to);
      clock.playAt(to.date,to.seconds,1);
      place.show(event);
    } : undefined,
    list:{label:'Flights',isOpen:()=>Boolean(board?.isOpen),open(from) { board?.isOpen ? board.close() : open(from); }},
  } : null;

  return {
    place,open,select,
    // A press on the runway, the apron or the terminal.
    pickField(x,z) { if(!view || !onField(field(),x,z)) return false; open(); return true; },
    // A press on a building: the terminal, by its reviewed place or its own name.
    pickTerminal(x,z,properties={}) {
      const {terminal}=field(), said=[properties.name,properties.building,properties.aeroway].filter(Boolean).join(' ');
      const near=terminal ? Math.hypot(terminal[0]-x,terminal[1]-z)<110 : /terminal|airport|aerodrome/i.test(said) && onField(field(),x,z);
      if(!view || !near) return false;
      open();
      return true;
    },
    setTravel(fn) { travel=fn; },
    close() { card?.close(); board?.close(); },
    // The plan was compiled again: keep the open card on the same flight, or close it.
    rebind() {
      if(!card || !selected) return;
      const old=selected.departure ?? selected.arrival;
      const same=source().service.plan.movements.find(m=>m.direction===old.direction && m.flight_number && m.flight_number===old.flight_number);
      const a=same && aircraftFor(source().service,same,now());
      if(!a) { card.close(); return; }
      const was=following?.active();
      selected=a;
      if(was) following.start();
      card.refresh();
    },
    frame(time,wall) {
      seconds=time;
      if(wall-last<1000) return;
      last=wall;
      card?.refresh();
      board?.refresh();
    },
    stats:()=>({board:Boolean(board?.isOpen),card:Boolean(card),listening}),
    dispose() { card?.close(); board?.close(); board?.dispose(); },
  };
}
