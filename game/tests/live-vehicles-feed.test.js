import test from 'node:test';
import assert from 'node:assert/strict';
import worker,{decode} from '../../deploy/live-vehicles.js';

// A tiny GTFS-Realtime encoder for fictional feeds: field numbers from gtfs-realtime.proto.
const varint=n=>{const out=[];do{let b=n%128;n=Math.floor(n/128);if(n)b|=128;out.push(b);}while(n);return out;};
const key=(f,t)=>varint(f*8+t);
const str=(f,s)=>{const b=[...new TextEncoder().encode(s)];return [...key(f,2),...varint(b.length),...b];};
const msg=(f,body)=>[...key(f,2),...varint(body.length),...body];
const flt=(f,v)=>{const b=new Uint8Array(4);new DataView(b.buffer).setFloat32(0,v,true);return [...key(f,5),...b];};
const int=(f,v)=>[...key(f,0),...varint(v)];
const entity=(id,{trip,route,lat,lon,bearing,time,vehicle,start})=>msg(2,[...str(1,id),...msg(4,[
  ...msg(1,[...str(1,trip),...(start?str(2,start):[]),...str(5,route)]),...msg(2,[...flt(1,lat),...flt(2,lon),...flt(3,bearing),...flt(5,4.5)]),
  ...int(5,time),...msg(8,[...str(1,vehicle),...str(2,'7/2')])])]);
const feed=new Uint8Array([...msg(1,[...str(1,'2.0'),...int(3,1766212345)]),
  ...entity('a',{trip:'2026-12-20:7:1',route:'7',lat:10.0005,lon:20.0005,bearing:90,time:1766212340,vehicle:'V/7',start:'24:05:00'}),
  ...entity('b',{trip:'x',route:'8',lat:11,lon:20,bearing:0,time:1766212340,vehicle:'V/8'})]);

test('decodes VehiclePositions and keeps the vehicles inside the box', () => {
  const {time,vehicles}=decode(feed,[20,10,20.001,10.001]);
  assert.equal(time,1766212345);
  assert.equal(vehicles.length,1);
  assert.deepEqual(vehicles[0],{id:'V/7',label:'7/2',trip:'2026-12-20:7:1',start:86700,route:'7',lat:10.0005,lon:20.0005,bearing:90,speed:4.5,time:1766212340});
});

test('serves the cut feed as JSON with CORS and a short cache', async () => {
  const store=new Map();
  globalThis.caches={default:{match:async k=>store.get(k.url)?.clone(),put:async(k,r)=>{store.set(k.url,r);}}};
  let upstream=0;
  const original=globalThis.fetch;
  globalThis.fetch=async()=>{upstream++;return new Response(feed);};
  try{
    const env={FEED:'https://example.test/vehicles.pb',BBOX:'20,10,20.001,10.001',CACHE:'15',ORIGINS:'https://city.example',ATTRIBUTION:'Fictional'};
    const waits=[],ctx={waitUntil:p=>waits.push(p)};
    const ask=()=>worker.fetch(new Request('https://w.example/api/vehicles',{headers:{Origin:'https://city.example'}}),env,ctx);
    const first=await ask();await Promise.all(waits);
    const body=await first.json();
    assert.equal(first.headers.get('Access-Control-Allow-Origin'),'https://city.example');
    assert.equal(body.version,1);assert.equal(body.vehicles.length,1);assert.equal(body.attribution,'Fictional');
    assert.equal((await (await ask()).json()).vehicles.length,1);
    assert.equal(upstream,1,'the second request is served from the cache');
  }finally{globalThis.fetch=original;delete globalThis.caches;}
});

test('takes the route from the trip id when the feed leaves route_id empty', () => {
  const bare=new Uint8Array([...msg(2,[...str(1,'c'),...msg(4,[...msg(1,[...str(1,'2026-12-20:166:NdS:4:1007')]),
    ...msg(2,[...flt(1,10.0005),...flt(2,20.0005)])])])]);
  assert.equal(decode(bare,[20,10,20.001,10.001]).vehicles[0].route,undefined);
  assert.equal(decode(bare,[20,10,20.001,10.001],/^[^:]+:([^:]+):/).vehicles[0].route,'166');
});

test('configuration and feed errors answer 502 with CORS, and a requested box is cut to the configured one', async () => {
  const {requestedBox}=await import('../../deploy/live-vehicles.js');
  assert.deepEqual(requestedBox('https://w.example/api?bbox=19,9,20.0006,10.0004',[20,10,20.001,10.001]),[20,10,20.001,10.001]);
  assert.deepEqual(requestedBox('https://w.example/api?bbox=20.013,10.021,20.024,10.039',[20,10,21,11]),[20.01,10.02,20.03,10.04]);
  assert.deepEqual(requestedBox('https://w.example/api?bbox=30,30,31,31',[20,10,20.01,10.01]),[20,10,20.01,10.01],'outside: the whole box');
  assert.deepEqual(requestedBox('https://w.example/api?bbox=nonsense',[20,10,21,11]),[20,10,21,11]);
  const store=new Map();
  globalThis.caches={default:{match:async k=>store.get(k.url)?.clone(),put:async(k,r)=>{store.set(k.url,r);}}};
  const original=globalThis.fetch;
  try{
    const ctx={waitUntil(){}},ask=env=>worker.fetch(new Request('https://w.example/api/vehicles',{headers:{Origin:'https://a.example'}}),env,ctx);
    const base={FEED:'https://example.test/vehicles.pb',BBOX:'20,10,20.001,10.001'};
    for(const env of [{...base,BBOX:undefined},{...base,BBOX:'1,2,3'},{...base,ROUTE_PATTERN:'('}]){
      const r=await ask(env);
      assert.equal(r.status,502);
      assert.equal(r.headers.get('Access-Control-Allow-Origin'),'*');
      assert.match((await r.json()).error,/configuration/);
    }
    globalThis.fetch=async()=>{throw TypeError('network down');};
    const r=await ask({...base,CACHE:'7'});
    assert.equal(r.status,502);
    assert.equal(r.headers.get('Access-Control-Allow-Origin'),'*');
    assert.match((await r.json()).error,/network down/);
  }finally{globalThis.fetch=original;delete globalThis.caches;}
});
