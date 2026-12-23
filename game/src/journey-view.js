// SPDX-License-Identifier: GPL-3.0-or-later
import {course,destinations,directory,registered,confirmDeparture} from './journey-directory.js';
import {journeyPath} from './journey-path.js';
import {flightNetwork} from './flight-frame.js';
import {createAircraftLayer} from './aircraft.js';
import {flightLamps} from './flight-lamps.js';
import {citySettings} from './city-settings.js';
import {showTransfer} from './journey-cover.js';
import {onField} from './airport-field.js';
import {arrivalCamera,chase,terminalView} from './journey-camera.js';
import './journey.css';
export {onField};

const code=a=>a.iata||a.icao;
const add=(parent,tag,text,cls)=>{
  const el=document.createElement(tag);
  if(cls) el.className=cls;
  el.textContent=text;
  parent.append(el);
  return el;
};

export async function prepareJourney(ticket,data) {
  const book=await directory(location.href,fetch,ticket);
  const fields=data.airfield_network.airfields;
  const airports=book.home.airports.filter(a=>fields.some(f=>f.id===a.icao));
  if(!airports.length) return null;
  let arrival;
  if(ticket && airports.some(a=>a.icao===ticket.toAirport)) {
    arrival=book.arrival;
  }
  return {arrival,install:options=>install({...options,data,book,airports,arrival})};
}

// `scheduled(icao)`: that airport has its own arrivals and departures, which offer the trip themselves (offer()).
function install({scene,controls,camera,model,data,frame,book,airports,arrival,reducedMotion,redraw,select,scheduled=()=>false}) {
  const fields=new Map();
  for(const a of airports) {
    const field=flightNetwork(data.airfield_network,a.icao,frame,data.terrain?.datum_m);
    field.terrainHeight=(x,z)=>model.elevation(x,z);
    const terminal=citySettings.airportArrivals?.[a.icao]?.lookAt;
    if(Array.isArray(terminal)&&terminal.length===2&&terminal.every(Number.isFinite)) field.terminal=model.project(terminal);
    fields.set(a,field);
  }
  const [west,south,east,north]=data.bbox;
  const bounds=[...model.project([west,north]),...model.project([east,south])];
  const dialog=add(document.body,'dialog','','trip-picker');
  dialog.setAttribute('aria-label','Fly to another city');
  const present=add(document.body,'div','','trip-stage');
  present.hidden=true;
  const chip=add(document.body,'button','','trip-open');
  chip.hidden=true;
  let active=null,near,revision=0;
  chip.textContent='✈   Fly to another city';
  chip.onclick=()=>open(near);
  // Where one can really go from here: a listed city other than this one, asked for the first time an airport comes into view
  // and again after ten minutes (one minute after a no). Until the answer is yes nothing offers a trip.
  const reach=new Map();
  function reachable(a) {
    const known=reach.get(a);
    if(!known || Date.now()-known.at>(known.yes?600000:60000)) {
      const next={at:Date.now(),yes:known?.yes ?? false};
      reach.set(a,next);
      next.done=book.list().then(({cities,live})=>{
        next.yes=Boolean(live && navigator.onLine && registered(book.home,cities,a.icao) && destinations(book.home,cities,a.icao).length);
      }).catch(()=>{next.yes=false;}).then(()=>{near=null; redraw(); return next.yes;});
    }
    return reach.get(a);
  }
  dialog.addEventListener('click',e=>{if(e.target===dialog) dialog.close();});

  async function open(here,message) {
    if(!here||active) return;
    select();
    const version=++revision;
    dialog.replaceChildren();
    const panel=add(dialog,'section','');
    const close=add(panel,'button','×','trip-close');
    close.setAttribute('aria-label','Close destinations');
    close.onclick=()=>dialog.close();
    add(panel,'small',here.icao+'   /   '+here.name);
    add(panel,'h2','Fly to another city');
    const notice=add(panel,'p',message||'Checking destinations…');
    if(!dialog.open) dialog.showModal();
    if(message) return;
    try {
      const {cities,live}=await book.list();
      if(version!==revision||!dialog.open) return;
      const routes=destinations(book.home,cities,here.icao);
      const online=live && navigator.onLine;
      const listed=registered(book.home,cities,here.icao);
      notice.textContent=!routes.length?'No other airports have joined yet.':
        !online?'Saved destinations · Connect to check availability.':
        !listed?'This airport is waiting for registry approval.':
        'You’ll open another builder’s site. Check the address. Flying needs no login or payment.';
      const list=add(panel,'div','','trip-options');
      for(const route of routes) {
        const {city,airport,url}=route;
        const row=add(list,'button','');
        add(row,'b',code(airport));
        const text=add(row,'span','');
        add(text,'strong',city.name);
        add(text,'span',airport.name+' · '+airport.icao);
        add(text,'small',url.host+(url.pathname==='/'?'':url.pathname));
        add(row,'i','↗').setAttribute('aria-hidden','true');
        row.disabled=!online||!listed;
        row.onclick=async()=>{
          for(const button of list.children) button.disabled=true;
          notice.textContent='Checking this route…';
          const selected=await confirmDeparture(book,here.icao,route).catch(()=>null);
          if(version!==revision||!dialog.open) return;
          if(!selected||!navigator.onLine) {
            notice.textContent='Route unavailable. Reopen destinations to refresh the list.';
            return;
          }
          dialog.close();
          begin(here,selected);
        };
      }
    } catch {notice.textContent='Destinations are temporarily unavailable.';}
  }

  function begin(here,other) {
    const outbound=Boolean(other.url);
    const from=outbound?here:other.airport,to=outbound?other.airport:here;
    let fleet;
    try {
      const path=journeyPath(fields.get(here),outbound?'departure':'arrival',course(here,other.airport),{bounds});
      fleet=createAircraftLayer({capacity:1,lamps:flightLamps});
      const plane=fleet.createAircraft('A320','TYC','near');
      scene.add(fleet.group);
      const shot=citySettings.airportArrivals?.[here.icao];
      const view=outbound?null:terminalView(fields.get(here),path.sample(path.duration),model,shot);
      active={path,here,other,outbound,plane,fleet,view,prior:controls.pose(),enabled:controls.enabled,
        elapsed:0,last:null};
      controls.cancelMotion();
      controls.enabled=false;
      document.body.classList.add('in-journey');
      chip.hidden=true;
      present.replaceChildren();
      present.hidden=false;
      const ticket=add(present,'div','','trip-ticket');
      add(ticket,'small','TYAICOON AIR   /   A320');
      add(ticket,'strong',code(from)+'   →   '+code(to));
      add(ticket,'span',outbound?'To '+other.city.name+' · '+other.url.host:'From '+other.city.name);
      active.progress=add(ticket,'progress','');
      active.progress.max=path.duration;
      active.progress.setAttribute('aria-label','Flight progress');
      const skip=add(present,'button',outbound?'Skip flight':'Skip landing');
      skip.onclick=()=>finish(true);
      skip.focus({preventScroll:true});
      active.welcome=add(present,'div','','trip-welcome');
      active.welcome.setAttribute('role','status');
      active.welcome.hidden=true;
      add(active.welcome,'small',shot?.greeting||'Welcome to');
      const name=add(active.welcome,'strong',book.home.name);
      name.style.setProperty('--characters',Math.max(7,[...book.home.name].length));
      redraw();
    } catch(error) {
      console.warn('Journey unavailable',error);
      if(active) finish(false); else fleet?.dispose();
      if(outbound) open(here,'This runway is unavailable for departure.');
    }
  }

  function finish(travel) {
    const trip=active;
    if(!trip) return;
    active=null;
    const {outbound,here,path,prior,enabled,fleet,other}=trip;
    fleet.group.removeFromParent();
    fleet.dispose();
    controls.enabled=enabled;
    near=null;
    document.body.classList.remove('in-journey');
    present.hidden=true;
    present.replaceChildren();
    if(outbound) {
      controls.flyTo(prior,{instant:true});
      if(travel && navigator.onLine) {
        // Do not leak a private scene, share URL or game settings to another host.
        const link=document.createElement('a');
        link.href=other.url.href;
        link.rel='noreferrer noopener';
        link.referrerPolicy='no-referrer';
        showTransfer(other.url.searchParams);
        link.click();
      } else if(travel) open(here,'Connect to travel to another city.');
    } else {
      const map=trip.arrivalMap??arrivalCamera(path,Infinity,trip.view,model,camera.aspect,true).map;
      controls.flyTo(map,{instant:true});
    }
    redraw();
  }
  function key(event) {
    if(!active||event.key!=='Escape') return;
    event.preventDefault();
    event.stopImmediatePropagation();
    finish(false);
  }
  function reset() {finish(false);}
  function visibility() {
    // A suspended browser tab can outlive the listing that authorized the trip.
    if(document.hidden && active?.outbound) reset();
  }
  document.addEventListener('visibilitychange',visibility);
  window.addEventListener('keydown',key,true);
  window.addEventListener('pagehide',reset);
  function paint(time,night) {
    const t=active;
    if(!t) {
      const {x,z}=controls.target;
      const current=controls.getDistance()<3500 && airports.find(a=>onField(fields.get(a),x,z));
      if(current!==near) {
        near=current;
        chip.hidden=!near || !reachable(near).yes || scheduled(near.icao);
      }
      return;
    }
    const dt=t.last===null||document.hidden?0:Math.min(.075,Math.max(0,(time-t.last)/1000));
    t.elapsed+=dt;
    t.last=time;
    const {path,plane,fleet,outbound}=t;
    const sec=reducedMotion?Infinity:t.elapsed;
    const arrive=outbound?null:arrivalCamera(path,sec,t.view,model,camera.aspect,reducedMotion);
    if(arrive) t.arrivalMap=arrive.map;
    if(outbound?sec>=path.duration:t.elapsed>=(reducedMotion?1.5:arrive.finish)) {
      finish(true);
      return;
    }
    const p=path.sample(sec);
    // Higher resolution ground can replace the initial profile during the
    // approach. Reconcile only the last few metres without jolting the camera.
    const agl=p.y-p.ground;
    if(agl<35) {
      const surface=model.elevation(p.x,p.z);
      if(Number.isFinite(surface)) {
        const correction=(surface-p.ground)*Math.min(1,(35-agl)/20);
        t.offset=correction+((t.offset??correction)-correction)*Math.exp(-dt*15);
        p.y+=t.offset;
        p.ground+=t.offset;
      }
    }
    t.progress.value=Math.min(sec,path.duration);
    fleet.setNight(night);
    plane.setPose(p,p.heading,p.pitch,p.bank,p.gear,{navigation:true,beacon:true,landing:p.landing,
      strobe:p.strobe,taxi:p.phase==='lineup',logo:night,ground:p.ground,grade:0,wash:night ? .45 : 0});
    fleet.setTime(Math.min(sec,path.duration));
    controls.hold(arrive??chase(path,sec,p,true,camera.aspect));
    if(arrive) {
      t.welcome.hidden=arrive.welcome<=0;
      t.welcome.style.opacity=arrive.welcome;
      t.welcome.style.transform='translateY('+((1-arrive.welcome)*14)+'px)';
      t.progress.parentElement.hidden=arrive.glide>.2;
    }
    redraw();
  }
  return {
    active:()=>Boolean(active),
    arrive(){ if(arrival) begin(arrival.here,arrival); },
    pick(position,canvas) {
      if(active) return true;
      const rect=canvas.getBoundingClientRect();
      const point=controls.groundAt(rect.left+(1+position.x)*rect.width/2,rect.top+(1-position.y)*rect.height/2);
      const a=point&&!point.clamped&&airports.find(a=>onField(fields.get(a),point.x,point.z));
      if(!a) return false;
      const {yes,done}=reachable(a);
      if(yes) open(a);
      else done.then(listed=>{ if(listed && !active) open(a); });
      return yes;
    },
    // The trip as an action for the airport's own board, or null while no city can be reached.
    offer(icao) {
      const a=airports.find(a=>a.icao===icao);
      return a && !active && reachable(a).yes ? {label:'Fly to another city',open:()=>open(a)} : null;
    },
    paint(time,night) {
      try {paint(time,night);}
      catch(error) {console.warn('Stopping journey',error);reset();}
    },
    dispose() {
      reset();
      window.removeEventListener('keydown',key,true);
      window.removeEventListener('pagehide',reset);
      document.removeEventListener('visibilitychange',visibility);
      dialog.remove(); chip.remove(); present.remove();
    },
  };
}
