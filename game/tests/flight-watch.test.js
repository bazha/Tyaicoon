// SPDX-License-Identifier: GPL-3.0-or-later
// The airport interface over time: a new plan under an open card, midnight, following at a fast clock, published times.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import * as T from 'three';
import {createFlightLayer} from '../src/flight-layer.js';
import {surveyDays} from '../src/flight-service.js';
import {createFlightUI} from '../src/flight-ui.js';
import {createRide} from '../src/hud/ride.js';
import {behind} from '../src/airport-field.js';
import {createCameraRig} from '../src/camera-rig.js';
import {startClock} from '../src/city-clock.js';
import {practiceRouter} from '../src/flight-apron.js';
import {airlineLabel,airlineOf,boardRows} from '../src/flight-ui-data.js';
import {boardRow,flightEvent} from '../src/flight-text.js';
import {nextEventText} from '../src/next-event-text.js';
import {cleanPlaces} from '../src/flight-places.js';
import {createReach} from '../src/journey-reach.js';
import {onPage} from './fake-page.js';

const fixture=name=>JSON.parse(readFileSync(new URL('./fixtures/'+name+'.json',import.meta.url)));
const week=fixture('flights-week'), airfields=fixture('flight-network'), airport=airfields.airfields[0];
const network=practiceRouter(airport), options={runway:'18'}, H=3600;
const dates=Array.from({length:7},(_,i)=>`2026-06-${15+i}`);
const residents=surveyDays(week,{...airport,...network},options,dates).residents;
const row=(weekday,minute,direction,flight_number,more={})=>({...week.flights[0],weekday,minute,direction,flight_number,...more});

// A flight layer with its interface, a clock that can be set and a camera above the apron.
function airportOf(page,{schedule=week,seconds=43000,date=dates[1],follow=null,...more}={}) {
  const at={seconds,date}, camera=new T.PerspectiveCamera(54,1,.5,20000);
  camera.position.set(200,850,0); camera.lookAt(200,0,0);
  const clock={live:false,paused:false,localSeconds:()=>at.seconds,serviceDate:()=>at.date,playAt(day,s) { at.date=day; at.seconds=s; }};
  const layer=createFlightLayer({scene:new T.Scene(),clock,block:{schedule,options,residents},airfields,network,date,profile:{name:'low'},atlas:()=>new T.Texture(),
    view:{controls:{flyTo() {},target:new T.Vector3()},follow,parent:page.body},...more});
  return {layer,at,camera,clock,card:()=>page.body.find('flight-card'),frame:()=>layer.frame(camera,at.seconds,false,at.date),
    go(day,s) { at.date=day; at.seconds=s; return layer.frame(camera,s,false,day); },
    open(find) {
      const hit=layer.service.aircraft.find(({trip,offset})=>at.seconds>=trip.start+offset && at.seconds<trip.end+offset && find(trip,offset));
      const legs=hit.trip.legs ?? [hit.trip.m];
      return layer.ui.select({arrival:legs.find(m=>m.direction==='arrival')??null,departure:legs.find(m=>m.direction==='departure')??null,
        resident:hit.trip.resident?hit.trip.m:null,trip:hit.trip,offset:hit.offset});
    }};
}
const fakeRide=()=>({subject:null,follow(s) { this.subject=s; },stop() { this.subject=null; },get following() { return this.subject?.id ?? null; }});

test('the card of a resident stays open over midnight and a date jump',()=>onPage(page=>{
  const a=airportOf(page,{seconds:86398});
  a.frame();
  assert.equal(a.open(t=>t.resident),true);
  const words=a.card().textContent;
  for(const [day,s] of [[dates[2],1],[dates[5],40000]]) {
    a.go(day,s);
    assert.equal(a.card()?.textContent,words);
    assert.ok(a.layer.service.residents.length>0);
  }
  a.layer.dispose();
}));

test('a card whose aircraft is not in the new plan closes and the aircraft stay',()=>onPage(page=>{
  const a=airportOf(page);
  a.go(dates[1],36700);
  assert.equal(a.open(t=>!t.resident),true);
  a.go(dates[4],3*H);
  assert.equal(a.card(),null);
  assert.ok(a.layer.stats().visible>0);
  a.layer.dispose();
}));

test('an aircraft that climbs over midnight keeps its card and its follower',()=>onPage(page=>{
  const flights=[...week.flights,...Array.from({length:7},(_,d)=>row(d,1439,'departure','QZ901'))], ride=fakeRide();
  const a=airportOf(page,{schedule:{...week,flights},seconds:86390,follow:ride});
  a.frame();
  assert.equal(a.open(t=>(t.legs??[t.m]).some(m=>m.flight_number==='QZ901')),true);
  a.card().find('flight-action').onclick();
  const {subject}=ride;
  assert.ok(subject);
  a.go(dates[2],.5);
  assert.match(a.card()?.textContent ?? 'closed',/QZ901/);
  assert.equal(ride.subject,subject,'the ride goes on without a new start');
  assert.ok(subject.anchor(new T.Vector3()));
  a.layer.dispose();
}));

test('a fault in the interface closes the interface only',()=>onPage(page=>{
  const warn=console.warn, said=[];
  console.warn=(...words)=>said.push(words);
  try {
    let broken=false;
    const a=airportOf(page,{seconds:86398});
    a.frame();
    const ui=createFlightUI({source:()=>{ if(broken) throw Error('broken'); return {service:a.layer.service,block:{schedule:week},date:dates[1]}; },
      reference:week,clock:a.clock,view:{parent:page.body,controls:{}},details:()=>[]});
    ui.open();
    assert.equal(ui.stats().board,true);
    broken=true;
    assert.doesNotThrow(()=>{ ui.frame(5,5000); ui.rebind(); });
    assert.deepEqual([ui.stats().board,ui.place.next(5),said.length],[false,null,1]);
    broken=false;
    a.layer.dispose();
  } finally { console.warn=warn; }
}));

test('an aircraft that has just left opens no card',()=>onPage(page=>{
  const a=airportOf(page);
  a.frame();
  const {trip,offset}=a.layer.service.aircraft.find(r=>!r.trip.resident && r.offset===0 && r.trip.end<80000);
  a.at.seconds=trip.end+.01;
  assert.equal(a.layer.ui.select({arrival:trip.legs?.[0]??trip.m,departure:null,trip,offset}),false);
  assert.equal(a.card(),null);
  a.layer.dispose();
}));

test('the clock never names a day with the seconds of another',()=>{
  const saved={location:globalThis.location,document:globalThis.document,window:globalThis.window};
  Object.assign(globalThis,{location:{search:'?date=2026-12-01&time=23:59:57&speed=1'},document:Object.assign(new EventTarget(),{getElementById:()=>({})}),window:new EventTarget()});
  try {
    const clock=startClock({bbox:[0,0,1,1],clock:{date:'2026-07-14',timeZone:'Etc/GMT-2'}},null,null,null,null,null,null,()=>{},null,null,()=>{});
    const seen=[];
    for(let t=0;t<=9000;t+=500) { clock.tick(t); seen.push([clock.serviceDate(),clock.localSeconds()]); }
    for(const [date,s] of seen) { assert.ok(s>=0 && s<86400,date+' '+s); assert.equal(date,s>43200?'2026-12-01':'2026-12-02'); }
    assert.equal(seen.at(-1)[0],'2026-12-02');
  } finally { Object.assign(globalThis,saved); }
});

test('the next event is right in the moment before the plan of the new day exists',()=>onPage(page=>{
  // The new day alone has a flight at 00:10.
  const a=airportOf(page,{seconds:86399,schedule:{...week,flights:[...week.flights,row(2,10,'departure','QZ902')]}});
  a.frame();
  const before=a.layer.ui.place.next(86399,dates[1]);
  a.at.date=dates[2]; a.at.seconds=1;
  const during=a.layer.ui.place.next(1,dates[2]);
  a.frame();
  const after=a.layer.ui.place.next(1,dates[2]);
  assert.equal(before.at-86400,after.at);
  assert.deepEqual([during.at,during.lead],[after.at,after.lead]);
  a.layer.dispose();
}));

test('following an approach holds at every clock speed',async()=>{
  const saved=globalThis.window, now=performance.now;
  let wall=0;
  performance.now=()=>wall;
  globalThis.window={addEventListener() {}};
  try {
    for(const speed of [1,8,20,60]) {
      wall=0;
      const camera=new T.PerspectiveCamera(45,1,1,20000), element=new EventTarget();
      Object.assign(element,{style:{},clientWidth:800,clientHeight:600,getBoundingClientRect:()=>({left:0,top:0,width:800,height:600})});
      camera.position.set(0,400,300);
      const rig=createCameraRig(camera,element,{keyboard:null,collide:false,reducedMotion:false});
      rig.update();
      const ride=createRide({button:{setAttribute() {},addEventListener() {}},controls:rig,camera,getTransit:()=>null,reducedMotion:false,onStart() {}});
      const at=()=>-20000+72*speed*wall/1000;
      ride.follow({id:'a',label:'a',distance:125,polar:1.1,anchor:out=>out.set(at(),200,40)});
      for(let i=0;i<180;i++) {
        wall+=16; ride.frame(wall); rig.update();
        await null;
        assert.equal(ride.following,'a',speed+'x at '+wall);
        if(wall>1300) assert.ok(Math.abs(rig.target.x-at())<72*speed*.05+2,speed+'x off by '+(rig.target.x-at()));
      }
    }
  } finally { globalThis.window=saved; performance.now=now; }
});

test('what is presented as the timetable shows the published time',()=>{
  const m={direction:'departure',time:21300,scheduledMinute:350,minute:350,flight_number:'QA1',other_city:'Riga',end:{designator:'19'},trip:null};
  const source={date:dates[0],block:{schedule:week},service:{plan:{movements:[]},nextMovements:()=>[{at:86400+m.time,movement:m}]}};
  const [r]=boardRows(source,20*H), words=boardRow(r,null,20*H);
  assert.deepEqual([words.time,words.tomorrow,r.at],['05:50',true,86400+21300]);
  assert.equal(nextEventText(flightEvent({m,at:86400+m.time}),20*H),'Next: 05:50 tomorrow, departure to Riga');
  assert.equal(nextEventText(flightEvent({m,at:m.time}),2*H),'Next: 05:50 departure to Riga');
  // Announced for 23:50 today, expected at 00:20 tomorrow: it stays among today's rows with its own time.
  const late={...m,time:1200,scheduledMinute:20,minute:20,boardInfo:{scheduled:dates[0]+'T23:50',event:dates[1]+'T00:20',kind:'estimated',delayMinutes:30}};
  const [l]=boardRows({...source,service:{...source.service,nextMovements:()=>[{at:87600,movement:late}]}},23*H);
  assert.deepEqual([boardRow(l,null,23*H).time,boardRow(l,null,23*H).tomorrow],['23:50',false]);
  // The same flight seen after midnight, on the plan of its new day.
  const [n]=boardRows({...source,date:dates[1],service:{plan:{movements:[late]},nextMovements:()=>[]}},600);
  assert.equal(boardRow(n,null,600).time,'23:50');
});

test('the board marks where tomorrow begins, once',()=>onPage(page=>{
  const a=airportOf(page,{seconds:22*H});
  a.frame();
  a.layer.ui.open();
  const list=page.body.find('flight-rows'), marks=list.children.filter(c=>c.className==='flight-day');
  assert.deepEqual(marks.map(c=>c.textContent),['Tomorrow']);
  const i=list.children.indexOf(marks[0]);
  assert.ok(i>0 && i<list.children.length-1);
  assert.ok(list.children[i-1].textContent.slice(0,5)>list.children[i+1].textContent.slice(0,5));
  a.go(dates[1],10*H);
  a.layer.dispose();
}));

test('airlines are written as people write them',()=>{
  const said={'NORWEGIAN AIR SHUTTLE AOC':'Norwegian Air Shuttle','AIRBALTIC':'Airbaltic','LOT POLISH AIRLINES':'LOT Polish Airlines','WIZZ AIR':'Wizz Air',
    'KLM ROYAL DUTCH AIRLINES':'KLM Royal Dutch Airlines','Norwegian Air Shuttle AOC A/S':'Norwegian Air Shuttle','easyJet':'easyJet','AIR ÅLAND LTD.':'Air Åland','AOC':'AOC'};
  for(const [from,to] of Object.entries(said)) assert.equal(airlineLabel(from),to);
  const livery=code=>({code,name:'airBaltic',tail:'#336600'});
  assert.equal(airlineOf({airline:'BTI',airline_name:'AIRBALTIC'},livery).name,'airBaltic');
  assert.equal(airlineOf({airline:'BTI',airline_name:'airBaltic Regional'},livery).name,'airBaltic Regional');
});

test('names with invisible or direction characters are refused',()=>{
  const table=city=>({columns:['iata','icao','city','country','name','label'],rows:[['ZQA',null,city,'GB',null,null]]});
  for(const bad of ['ab\u202Ecd','a\u2028b','\u0085x','a\u2066b','a\u200Bb','a\u00ADb','a\nb','a'.repeat(121)]) assert.throws(()=>cleanPlaces(table(bad)),/city/,JSON.stringify(bad));
  for(const good of ['Kraków','Sharm El Sheikh','Ağrı','東京',"Côte d'Azur",'Baden‑Baden']) assert.equal(cleanPlaces(table(good)).rows[0][2],good);
});

test('a late answer about reachable cities opens nothing',async()=>{
  let answer, asked=0, changed=0, time=0;
  const reach=createReach(()=>{ asked++; return new Promise(resolve=>{ answer=resolve; }); },{changed:()=>changed++,now:()=>time});
  assert.equal(reach('A'),false);
  assert.equal(reach('A'),false);
  await null;
  answer(3);
  for(let i=0;i<5;i++) await null;
  assert.deepEqual([asked,changed,reach('A')],[1,1,true]);
  time=600001; reach('A'); await null; assert.equal(asked,2);
});

test('a skip follows the aircraft itself, also into the next day, and a touch of the camera ends the wait',()=>onPage(page=>{
  for(const [direction,seconds,date] of [['arrival',9*H,dates[1]],['departure',9*H,dates[1]],['arrival',23.99*H,dates[1]]]) {
    const ride=fakeRide(), a=airportOf(page,{seconds,date,follow:ride});
    a.frame();
    const e=a.layer.service.nextMovements(seconds,60).find(e=>e.direction===direction && (seconds<23*H || e.at>86400));
    a.layer.ui.place.skip({at:e.at,m:e.movement});
    a.frame();
    assert.ok(ride.subject,direction+' is followed');
    assert.equal(ride.subject.quiet,true);
    // From behind: the runway lies ahead of the aircraft.
    const off=ride.subject.azimuth-behind(e.movement.end.heading_deg);
    assert.ok(Math.abs(Math.atan2(Math.sin(off),Math.cos(off)))<.2,direction+' is seen from behind');
    assert.ok(a.card().textContent.includes(e.movement.flight_number));
    assert.equal(a.at.date,e.at>86400 ? dates[2] : dates[1]);
    a.layer.dispose();
  }
}));

test('the line shows the aircraft that is here, and the runway when it is still far',()=>onPage(page=>{
  const ride=fakeRide(), a=airportOf(page,{seconds:9*H,follow:ride});
  a.frame();
  const far=a.layer.service.nextMovements(9*H,60).find(e=>e.direction==='arrival' && e.at>9*H+1800);
  a.layer.ui.place.show({at:far.at,m:far.movement});
  assert.equal(ride.subject,null);
  a.at.seconds=far.at-20; a.frame();
  a.layer.ui.place.show({at:far.at,m:far.movement});
  assert.ok(ride.subject);
  a.layer.dispose();
}));
