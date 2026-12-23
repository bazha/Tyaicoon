import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {PerspectiveCamera,Vector3} from 'three';
import {createNextEventLine,nearestPlace,SKIP_FROM_S} from '../src/next-event.js';
import {nextTrain} from '../src/next-event-rail.js';
import {airportInView,behind,eventView,ofField,onField,VIEW_M} from '../src/airport-field.js';
import {skipTarget} from '../src/flight-ui.js';
import {createRide} from '../src/hud/ride.js';

const fixture=name=>JSON.parse(readFileSync(new URL('./fixtures/'+name+'.json',import.meta.url)));
const field=fixture('flight-network').airfields[0];

// Counts DOM writes; enough of an element for this component.
function fakeDocument() {
  const count={writes:0};
  const make=()=>{
    let text='',hidden=false; const attrs={},children=[];
    return {children,attrs,append(...c) { children.push(...c); },remove() {},focus() {},
      setAttribute(k,v) { count.writes++; attrs[k]=v; },getAttribute:k=>attrs[k]??null,
      get textContent() { return text; },set textContent(v) { count.writes++; text=v; },
      get hidden() { return hidden; },set hidden(v) { count.writes++; hidden=v; }};
  };
  return {count,make};
}

test('the line looks once a second and writes only what changed',()=>{
  const doc=fakeDocument(), saved=globalThis.document;
  globalThis.document={createElement:doc.make};
  try {
    const parent=doc.make(); let seconds=1000,near=5,looks=0; const did=[];
    const event={id:1,at:1000+SKIP_FROM_S+60,lead:'Landing',later:'arrival',tail:null};
    const line=createNextEventLine({clock:{localSeconds:()=>seconds,serviceDate:()=>'2030-01-02'},camera:{},controls:{target:{}},parent});
    line.add({id:'a',distance:()=>near,next() { looks++; return event; },show:()=>did.push('show'),skip:()=>did.push('skip'),
      list:{label:'Flights',open:()=>did.push('list'),isOpen:()=>false}});
    const [box]=parent.children,[text,skip,list]=box.children;
    line.frame(0);
    assert.deepEqual([box.hidden,text.textContent,skip.hidden,list.hidden],[false,'Landing in 11 min',false,false]);
    const writes=doc.count.writes;
    for(let t=1;t<1000;t+=16) line.frame(t);
    assert.equal(looks,1);
    line.frame(1000); assert.equal(looks,2);
    assert.equal(doc.count.writes,writes);
    seconds+=120; line.frame(2000);
    assert.deepEqual([text.textContent,skip.hidden],['Landing in 9 min',true]);
    text.onclick(); list.onclick(); assert.deepEqual(did,['show','list']);
    near=null; line.frame(4000); assert.equal(box.hidden,true);
  } finally { globalThis.document=saved; }
});

test('the nearest place in view gets the line',()=>{
  const p=(id,d)=>({id,distance:()=>d});
  assert.equal(nearestPlace([p('a',900),p('b',null),p('c',40)]).id,'c');
  assert.equal(nearestPlace([p('b',null)]),null);
});

test('the next train: direction, last of the day, no replay of tomorrow',()=>{
  const calls=[{number:'10',t:36000,origin:'Westport',arr:true},{number:'11',t:40000,destination:'East Quay'}];
  const o={timeOf:c=>c.t,arrives:c=>Boolean(c.arr),runs:true};
  assert.equal(nextTrain(calls,30000,o).lead,'Train from Westport');
  assert.equal(nextTrain(calls,36100,o).later,'train to East Quay');
  assert.equal(nextTrain(calls,50000,o),null);
  const next=nextTrain(calls,50000,{...o,repeatDaily:true});
  assert.deepEqual([next.at,next.fixed],[86400+36000,true]);
  assert.equal(nextTrain(calls,30000,{...o,runs:false}),null);
});

test('an airport is in view only near and on the screen',()=>{
  const [ax,az]=field.runways[0].ends[0].threshold, point=new Vector3(), target=new Vector3(ax,0,az);
  const camera=new PerspectiveCamera(45,1,1,20000);
  const look=(dx,y,at=target)=>{ camera.position.set(ax+dx,y,az+1); camera.lookAt(at); camera.updateMatrixWorld(); return airportInView(field,camera,target,point); };
  assert.notEqual(look(400,300),null);
  assert.equal(look(400,300,new Vector3(ax+4000,300,az)),null);
  assert.equal(look(400,4100),null);
  assert.equal(look(VIEW_M+3000,300),null);
  assert.equal(onField(field,ax,az),true);
  assert.equal(onField(field,ax+3000,az+3000),false);
});

test('an event is framed at its own end of the runway',()=>{
  const end=field.runways[0].ends[0], view=d=>eventView({direction:d,end},field);
  for(const d of ['arrival','departure']) {
    const v=view(d);
    assert.ok(Math.hypot(v.target.x-end.threshold[0],v.target.z-end.threshold[1])<400);
    assert.ok(v.polar<Math.PI/2);
  }
  assert.ok(Math.cos(view('arrival').azimuth-view('departure').azimuth)<-.8);
});

test('a skip crosses midnight both ways',()=>{
  assert.deepEqual(skipTarget(86400+20400,40,'2030-12-31'),{date:'2031-01-01',seconds:20360,days:1});
  assert.deepEqual(skipTarget(20,40,'2031-01-01'),{date:'2030-12-31',seconds:86380,days:-1});
});

test('the ride follows an aircraft and lets go when it cannot',async()=>{
  const saved=globalThis.window; globalThis.window={addEventListener() {}};
  try {
    const button={hidden:true,setAttribute() {},addEventListener() {}};
    const controls={target:new Vector3(),addEventListener() {},busy:()=>false,cancelMotion() {},getDistance:()=>90,
      async flyTo(to) { this.last=to; this.target.copy(to.target); return true; }};
    const ride=createRide({button,controls,camera:{position:new Vector3(0,50,50)},getTransit:()=>null,reducedMotion:true,onStart() {}});
    const id={}; let x=0;
    let ended=0;
    await ride.follow({id,ended:()=>ended++,label:'Test Air',distance:125,polar:1.1,anchor:out=>x==null?null:out.set(x,0,0)});
    assert.equal(ride.following,id);
    assert.deepEqual([button.hidden,button.textContent,controls.last.distance],[false,'Stop following · Test Air',125]);
    x=10; ride.frame(16); assert.equal(controls.target.x,10);
    x=null; ride.frame(32);
    assert.equal(ride.following,null); assert.equal(ended,1); assert.equal(button.hidden,true);
    // A subject with its own control for the way out leaves no second one, and may ask for a side to be seen from.
    x=0; await ride.follow({id,quiet:true,azimuth:1,label:'Test Air',anchor:out=>out.set(x,0,0)});
    assert.deepEqual([ride.following===id,button.hidden,controls.last.azimuth],[true,true,1]);
  } finally { globalThis.window=saved; }
});

test('a terminal is known by where it stands, not by its name or a setting',()=>{
  const field={runways:[],stands:[{stop:[0,0]}]};
  assert.equal(ofField(field,300,0),false);
  assert.equal(ofField(field,300,0,{terminal:true}),true);
  assert.equal(ofField(field,300,0,{outline:[[380,0],[90,0]]}),true,'its other side stands at the apron');
  assert.equal(ofField(field,300,0,{outline:[[380,0],[200,0]]}),false);
  assert.equal(ofField(field,900,0,{terminal:true}),false,'a bus terminal in the town');
  // Behind an aircraft heading north is south of it, a little to the side.
  assert.ok(Math.abs(behind(0))<.5); assert.ok(Math.abs(Math.abs(behind(180))-Math.PI)<.5);
});
