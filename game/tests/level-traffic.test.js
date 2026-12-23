import test from 'node:test';
import assert from 'node:assert/strict';
import {crossingApproaches,crossingLimit,levelTrafficRoutes} from '../src/level-traffic.js';

const lane={parts:[{x:0,z:0,dx:1,dz:0,len:200,start:0,offset:2}]};
const crossing={id:'rail',x:100,z:0,dx:1,dz:0,stop:8,closed:true};

test('only aligned paths crossing the road are bound',()=>{
  assert.deepEqual(crossingApproaches(lane,[crossing]),[{id:'rail',stop:92,exit:108}]);
  assert.deepEqual(crossingApproaches(lane,[{...crossing,dx:0,dz:1}]),[]);
  assert.deepEqual(crossingApproaches(lane,[{...crossing,z:30}]),[]);
});

test('front bumper stops before the line and occupants can leave',()=>{
  const gates=crossingApproaches(lane,[crossing]),closed=new Set(['rail']);
  const stopped=crossingLimit(gates,closed,99,10,5,88);
  assert.equal(stopped.m,89.5);
  assert.equal(stopped.speed,0);
  assert.equal(crossingLimit(gates,closed,103,10,5,98).m,103);
  assert.equal(crossingLimit(gates,new Set(),99,10,5,88).m,99);
});

test('a fresh sample queues vehicles in the crossing and releases on opening',()=>{
  const bind=levelTrafficRoutes(p=>p),paths=[lane],closed=bind(paths,[crossing]).closed;
  assert.equal(crossingLimit(lane.levelGates,closed,103,12,4,null).m,90);
  assert.equal(crossingLimit(lane.levelGates,closed,130,12,4,null).m,130);
  const open=bind(paths,[{...crossing,closed:false}]).closed;
  assert.equal(crossingLimit(lane.levelGates,open,91,2,4,89).m,91);
});

import {localTraffic} from '../src/road-flow.js';

test('ordered traffic waits at a closed crossing and accelerates after release',()=>{
  const road={...lane,key:'street',length:200,x0:0,z0:0,x1:200,z1:0,speed:12,load:1,
    demand:1,phase:0,levelGates:crossingApproaches(lane,[crossing])};
  const history={},closed=new Set(['rail']);
  const sample=(seconds,gates)=>localTraffic([road],{seconds,level:1,delay:0,area:0},100,0,500,Infinity,
    {history,closedCrossings:gates});
  for(let t=0;t<=20;t+=.25)sample(t,closed);
  const stopped=sample(20,closed).filter(c=>c.m<92 && c.speed<.25);
  assert.ok(stopped.length>0);
  assert.ok(stopped.every(c=>c.m+c.length/2<=92+1e-8));
  const lead=stopped.reduce((a,b)=>a.m>b.m?a:b);
  const after=sample(20.25,new Set()).find(c=>c.id===lead.id);
  assert.ok(after && after.m>lead.m && after.speed<1);
});



test('missing approaches use two directed mapped-road paths without duplicating native cars',()=>{
  const route=levelTrafficRoutes(p=>p);
  const c={...crossing,road:[[-20,0],[100,0],[220,0]],width:7};
  const result=route([lane],[c]);
  assert.equal(result.paths.length,3);
  assert.equal(result.nativeVisible(100,2),false);
  assert.equal(result.nativeVisible(100,30),true);
  for(const path of result.paths.slice(1)){
    assert.equal(path.levelGates.length,1);
    assert.equal(path.length,200);
  }
  assert.equal(route([lane],[{...c,closed:false}]).closed.size,0);
});

test('complete native approaches do not add fallback routes',()=>{
  const reverse={...lane,key:'reverse',length:200,
    parts:[{x:200,z:0,dx:-1,dz:0,len:200,start:0,offset:2}]};
  const paths=[{...lane,key:'forward',length:200},reverse];
  const result=levelTrafficRoutes(p=>p)(paths,[{...crossing,road:[[0,0],[200,0]]}]);
  assert.equal(result.paths.length,2);
  assert.equal(result.nativeVisible,null);
});

test('curved roads bind both directions at the mapped point and clip long corridors',()=>{
  const c={...crossing,point:[100,0],road:[[-500,20],[100,0],[150,10],[700,30]]};
  const result=levelTrafficRoutes(p=>p)([],[c]);
  assert.equal(result.paths.length,2);
  for(const path of result.paths){
    assert.ok(Math.abs(path.length-200)<1e-8);
    assert.ok(Math.abs((path.levelGates[0].stop+path.levelGates[0].exit)/2-100)<1e-8);
  }
  assert.equal(result.nativeVisible(-300,10),true);
  assert.equal(result.nativeVisible(100,0),false);
});

test('grade-separated native roads do not bind',()=>{
  assert.deepEqual(crossingApproaches({...lane,parts:lane.parts.map(p=>({...p,levelEligible:false}))},[crossing]),[]);
});

test('cold starts in dense traffic keep followers outside the closed crossing',()=>{
  const road={...lane,key:'street',length:200,x0:0,z0:0,x1:200,z1:0,speed:12,load:1,
    demand:1,phase:0,levelGates:crossingApproaches(lane,[crossing]),density:{spacing:12,hourly:Array(24).fill(85)}};
  const closedCrossings=new Set(['rail']);
  for(let seconds=0;seconds<240;seconds++){
    const cars=localTraffic([road],{seconds,level:1,delay:0,area:0},100,0,500,Infinity,{closedCrossings});
    for(const c of cars)assert.ok(c.m<=92-c.length/2 || c.m>=108+c.length/2);
  }
});
