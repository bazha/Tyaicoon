import test from 'node:test';
import assert from 'node:assert/strict';
import {liveTransit,project,scheduledAt} from '../src/transit-live.js';

// Fictional line "7": a straight 1000 m street running east at latitude 0, stops at 0, 500 and 1000 m.
// Metres to degrees at the equator: 1 m = 1/111320 degree of longitude.
const lon=m=>m/111320;
const shape=[[0,0,0],[lon(500),0,500],[lon(1000),0,1000]];
const pattern={shape:'s7',stops:['A','B','C'],matches:[[0,1],[500,1],[1000,1]]};
// Times: arrive/depart at each call, seconds from midnight. 8:00 departs A, 8:02 at B, 8:04 at C.
const trip=(id,start,mode='tram')=>[id,'7',mode,'C',0,[start,start,start+120,start+130,start+250,start+250]];
const trips=[trip('2026-12-21:7:1#0',28800),trip('2026-12-21:7:2#0',29400),trip('2026-12-21:9:1',28800,'bus')];
trips[2][1]='9';
const data={shapes:{s7:shape},patterns:[pattern],trips,stops:{}};
const index={data,byId:new Map(trips.map(t=>[t[0],t]))};
const clock={live:true,seconds:()=>28800+180};  // 08:03
const now=()=>Date.UTC(2026,11,21,7,3,0);

test('projects a point onto the shape and reads the schedule at that metre', () => {
  const p=project(shape,lon(250),0.0001);
  assert.ok(Math.abs(p.meter-250)<.5);
  assert.ok(Math.abs(p.distance-11.1)<.2);
  assert.equal(scheduledAt(pattern,trips[0][5],250),28800+60);
  assert.equal(scheduledAt(pattern,trips[0][5],750),28930+60);
});

test('a vehicle reported by trip id, under another service date, gets the delay of its trip', () => {
  const live=liveTransit({url:'x',index,clock,now});
  // At 08:03 the first trip should be at 690 m (8:03 - 8:02:10 = 50 s into the second leg); it is reported at 250 m.
  const m=live.match([{id:'v1',trip:'2026-12-20:7:1',route:'7',lat:0,lon:lon(250),time:now()/1000}],clock.seconds());
  const c=m.get('2026-12-21:7:1#0');
  assert.ok(c,'matched by the undated trip id');
  assert.equal(Math.round(c.delay),180-60);
});

test('without a trip id the route match takes the trip nearest its schedule and leaves other modes alone', () => {
  const live=liveTransit({url:'x',index,clock,now});
  const m=live.match([{id:'v2',route:'7',lat:0,lon:lon(900),time:now()/1000}],clock.seconds());
  assert.deepEqual([...m.keys()],['2026-12-21:7:1#0']);
  assert.ok(Math.abs(m.get('2026-12-21:7:1#0').delay-(180-226))<1);
  // Too far from the shape, or a stale report: no match.
  assert.equal(live.match([{route:'7',lat:.001,lon:lon(900),time:now()/1000}],clock.seconds()).size,0);
  assert.equal(live.match([{route:'7',lat:0,lon:lon(900),time:now()/1000-600}],clock.seconds()).size,0);
});

test('with hideUnreported the roster draws reported trams at their delay, hides unreported trams and keeps buses', async () => {
  const feed={version:1,time:now()/1000,vehicles:[{id:'v1',trip:'2026-12-21:7:1',lat:0,lon:lon(250),time:now()/1000}]};
  const live=liveTransit({url:'x',index,clock,now,hideUnreported:true,fetchImpl:async()=>({ok:true,json:async()=>feed})});
  await live.poll();
  assert.ok(live.active);
  const rows=live.roster(trips,clock.seconds());
  assert.deepEqual(rows.map(r=>r.trip[0]).sort(),['2026-12-21:7:1#0','2026-12-21:9:1']);
  const tram=rows.find(r=>r.live);
  assert.equal(Math.round(clock.seconds()-tram.time),120);
  assert.match(live.describe(tram.trip[0]).text,/2 min late/);
  // A live clock is required: a clock moved to another hour shows the timetable.
  const paused=liveTransit({url:'x',index,clock:{...clock,live:false},now,fetchImpl:async()=>({ok:true,json:async()=>feed})});
  await paused.poll();
  assert.equal(paused.roster(trips,clock.seconds()),null);
});

test('a new report eases the drawn delay instead of moving the vehicle', async () => {
  let feed={version:1,time:now()/1000,vehicles:[{trip:'2026-12-21:7:1',lat:0,lon:lon(250),time:now()/1000}]};
  let t=clock.seconds();
  const c={live:true,seconds:()=>t};
  const live=liveTransit({url:'x',index,clock:c,now,fetchImpl:async()=>({ok:true,json:async()=>feed})});
  await live.poll();
  assert.equal(Math.round(t-live.roster(trips,t).find(r=>r.live).time),120);
  feed={...feed,vehicles:[{trip:'2026-12-21:7:1',lat:0,lon:lon(220),time:now()/1000}]};  // 30 m further back
  await live.poll();
  t+=10;
  const shown=t-live.roster(trips,t).find(r=>r.live).time;
  assert.ok(shown>120 && shown<=125.5,'at most half a second of delay per second: '+shown);
});

test('an unreachable feed leaves the timetable', async () => {
  const live=liveTransit({url:'x',index,clock,now,fetchImpl:async()=>{throw Error('offline');}});
  await live.poll();
  assert.equal(live.active,false);
  assert.equal(live.roster(trips,clock.seconds()),null);
  assert.match(String(live.error),/offline/);
});

test('a reported heading keeps a vehicle off the other direction of the street', () => {
  // Line 7 back west on the same street: shape s7b from 1000 m to 0, one trip at 8:00.
  const back={shape:'s7b',stops:['C','B','A'],matches:[[0,1],[500,1],[1000,1]]};
  const d={...data,shapes:{...data.shapes,s7b:[[lon(1000),0,0],[lon(500),0,500],[0,0,1000]]},patterns:[pattern,back],
    trips:[trip('east',28800),[...trip('west',28800+40)].map((x,i)=>i===4?1:x)]};
  const ix={data:d,byId:new Map(d.trips.map(t=>[t[0],t]))};
  const live=liveTransit({url:'x',index:ix,clock,now});
  // At 08:03 'west' is scheduled at 450 m from its start, that is at 550 m east: a vehicle there heading east is late
  // on 'east' rather than on time on 'west'.
  const at=lon(550),v={id:'v',route:'7',lat:0,lon:at,time:now()/1000};
  assert.deepEqual([...live.match([v],clock.seconds()).keys()],['west']);
  assert.deepEqual([...live.match([{...v,bearing:90,speed:6}],clock.seconds()).keys()],['east']);
});

test('by default an unreported trip stays on the timetable and a reported one is drawn once, at its delay', async () => {
  const feed={version:1,time:now()/1000,vehicles:[{id:'v1',trip:'2026-12-21:7:1',lat:0,lon:lon(250),time:now()/1000}]};
  const live=liveTransit({url:'x',index,clock,now,fetchImpl:async()=>({ok:true,json:async()=>feed})});
  await live.poll();
  const rows=live.roster(trips,clock.seconds());
  assert.deepEqual(rows.map(r=>r.trip[0]).sort(),['2026-12-21:7:1#0','2026-12-21:7:2#0','2026-12-21:9:1']);
  assert.equal(rows.filter(r=>r.live).length,1);
  assert.equal(Math.round(clock.seconds()-rows.find(r=>r.live).time),120);
});

test('route ids find their line through the timetable routes, and a name shared by two modes matches neither', () => {
  // Line "7" is a tram and a bus here: the bus 7 has its own shape running north.
  const north={shape:'n7',stops:['X','Y'],matches:[[0,1],[1000,1]]};
  const t=[trip('tram7',28800),[...trip('bus7',28800,'bus')].map((x,i)=>i===4?1:x)];
  const d={shapes:{s7:shape,n7:[[lon(300),0,0],[lon(300),1000/111132,1000]]},patterns:[pattern,north],trips:t,stops:{},
    routes:{'city_tram_7':['7','tram'],'city_bus_7':['7','bus']}};
  const ix={data:d,byId:new Map(t.map(x=>[x[0],x]))};
  const live=liveTransit({url:'x',index:ix,clock,now});
  const at={lat:0,lon:lon(300),time:now()/1000};  // where both shapes pass
  assert.deepEqual([...live.match([{...at,route:'city_tram_7'}],clock.seconds()).keys()],['tram7']);
  assert.deepEqual([...live.match([{...at,route:'city_bus_7'}],clock.seconds()).keys()],['bus7']);
  assert.equal(live.match([{...at,route:'7'}],clock.seconds()).size,0,'the name 7 is ambiguous');
  // A name with one mode still works without route ids (the fictional line 9 is a bus only).
  assert.deepEqual([...liveTransit({url:'x',index,clock,now}).match([{route:'7',lat:0,lon:lon(900),time:now()/1000}],clock.seconds()).keys()],
    ['2026-12-21:7:1#0']);
});

test('a trip continued from the previous service day matches its report after midnight', () => {
  const late=[...trip('2026-12-20:N7:1',86400-60)];  // 23:59, so 00:01 to 00:03 runs on the next day's clock
  const previous=[...late];previous[0]='previous-day:'+late[0];previous[5]=late[5].map(x=>x-86400);
  const d={...data,trips:[late,previous]};
  const ix={data:d,byId:new Map(d.trips.map(x=>[x[0],x]))};
  const night={live:true,seconds:()=>120};  // 00:02
  const live=liveTransit({url:'x',index:ix,clock:night,now});
  const m=live.match([{trip:'2026-12-20:N7:1',lat:0,lon:lon(708),time:now()/1000}],120);  // on time: 50 s into the B-C leg
  assert.deepEqual([...m.keys()],['previous-day:2026-12-20:N7:1']);
  assert.ok(Math.abs(m.get('previous-day:2026-12-20:N7:1').delay)<30);
});

test('the request asks only for the area the viewer draws, rounded outward to 0.01 degree', () => {
  const live=liveTransit({url:'/api/vehicles',index,clock,now,area:()=>[21.0012,52.2311,21.0287,52.2489]});
  assert.equal(live.request(),'/api/vehicles?bbox=21.00,52.23,21.03,52.25');
  assert.equal(liveTransit({url:'/api/vehicles',index,clock,now}).request(),'/api/vehicles');
});

test('a vehicle waiting before the first stop matches its next trip, on time until the departure', () => {
  const live=liveTransit({url:'x',index,clock,now});
  // Trip 2 departs A (0 m) at 08:10; at 08:03 a vehicle stands 40 m before A, west of it.
  const m=live.match([{trip:'2026-12-21:7:2',lat:0,lon:lon(-40),time:now()/1000}],clock.seconds());
  const c=m.get('2026-12-21:7:2#0');
  assert.ok(c,'matched although before the first call');
  assert.equal(c.delay,0);
  assert.equal(live.match([{trip:'2026-12-21:7:2',lat:0,lon:lon(-400),time:now()/1000}],clock.seconds()).size,0,'not 400 m away');
});

test('a loop passing the same place twice is matched on the pass nearest its schedule', () => {
  // Out east 500 m and back on the same street: the point at 200 m is passed at 200 m and at 800 m along the shape.
  const loop={shape:'loop',stops:['A','T','A'],matches:[[0,1],[500,1],[1000,1]]};
  const t=['loop1','L','bus','A',0,[28800,28800,28920,28980,29100,29100]];
  const d={shapes:{loop:[[0,0,0],[lon(500),0,500],[lon(500),.00001,500.1],[0,.00001,1000]]},patterns:[loop],trips:[t],stops:{}};
  const live=liveTransit({url:'x',index:{data:d,byId:new Map([[t[0],t]])},clock,now});
  // 08:03 = 28980 + 0: just leaving T on the way back, so at 200 m from A it is 300 m into the way back (800 m).
  const c=live.match([{trip:'loop1',lat:0,lon:lon(200),time:now()/1000}],28980+72).get('loop1');
  assert.ok(Math.abs(c.meter-800)<1,'the way back: '+c.meter);
  assert.ok(Math.abs(c.delay)<1);
});

test('a feed naming the next trip of a vehicle still on its current one matches the current trip of the block', () => {
  const a=[...trip('run1',28800)],b=[...trip('run2',29400)];a.push(5);b.push(5);  // one vehicle, block 5
  const d={...data,trips:[a,b]};
  const live=liveTransit({url:'x',index:{data:d,byId:new Map(d.trips.map(x=>[x[0],x]))},clock,now});
  // At 08:03 the vehicle is at 708 m on run1, but the feed already names run2 (08:10).
  const m=live.match([{trip:'run2',lat:0,lon:lon(708),time:now()/1000}],clock.seconds());
  assert.deepEqual([...m.keys()],['run1']);
  assert.ok(Math.abs(m.get('run1').delay)<2);
});
