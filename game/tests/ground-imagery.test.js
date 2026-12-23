import test from 'node:test';
import assert from 'node:assert/strict';
import {imageryWindow} from '../src/ground-imagery.js';

test('load the overview on failure only, close it on recovery and release sheets on exit',async t=>{
  const closed=[],requests=[];
  const old=Object.getOwnPropertyDescriptor(globalThis,'createImageBitmap');
  t.after(()=>{if(old)Object.defineProperty(globalThis,'createImageBitmap',old);else delete globalThis.createImageBitmap;});
  let fail=true;
  t.mock.method(console,'warn',()=>{});
  t.mock.method(globalThis,'fetch',async url=>{
    requests.push(url.pathname);
    if(fail && url.pathname==='/b')return new Response('',{status:404});
    return new Response(url.pathname);
  });
  globalThis.createImageBitmap=async blob=>{
    const name=await blob.text();
    return {close:()=>closed.push(name)};
  };
  const rect=[0,0,10,10];
  const get=imageryWindow({overview:{file:'city',rect},tiles:[{file:'a',rect},{file:'b',rect:[10,0,20,10]}]},'https://example.test/');
  assert.equal((await get(rect))[0].file,'a');
  assert.deepEqual(requests,['/a']);
  for(let i=0;i<2;i++)assert.equal((await get([10,0,20,10]))[0].file,'city');
  // A 404 is asked about once more, past the browser's cache (named-fetch.js).
  assert.deepEqual(requests,['/a','/b','/b','/city','/b','/b']);
  fail=false;
  assert.equal((await get([10,0,20,10]))[0].file,'b');
  assert.deepEqual(closed,['/a','/city']);
  await get([50,0,60,10]);
  assert.deepEqual(closed,['/a','/city','/b']);
});

test('idle imagery expiry releases sheets after paint and never during the next request',async t=>{
  const old=Object.getOwnPropertyDescriptor(globalThis,'createImageBitmap');
  t.after(()=>{if(old)Object.defineProperty(globalThis,'createImageBitmap',old);else delete globalThis.createImageBitmap;});
  let release, timer, requests=0, closed=0;
  t.mock.method(globalThis,'setTimeout',fn=>{timer=fn;return fn;});
  t.mock.method(globalThis,'clearTimeout',fn=>{if(timer===fn)timer=null;});
  globalThis.createImageBitmap=async()=>({close:()=>closed++});
  t.mock.method(globalThis,'fetch',async url=>{
    requests++;
    if(url.pathname==='/b')await new Promise(resolve=>{release=resolve;});
    return new Response(url.pathname);
  });
  const a=[0,0,10,10];
  const get=imageryWindow({tiles:[{file:'a',rect:a},{file:'b',rect:[10,0,20,10]}]},'https://example.test/',8000);
  await get(a);
  assert.equal(typeof timer,'function');
  const next=get([0,0,20,10]);
  assert.equal(timer,null);
  release();
  await next;
  assert.equal(closed,0);
  timer();
  assert.equal(closed,2);
  assert.equal((await get(a))[0].file,'a');
  assert.equal(requests,3);
  timer();
  assert.equal(closed,3);
});
