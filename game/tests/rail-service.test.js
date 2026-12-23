// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import {stationState,stationTrack,timetable} from '../src/rail-service.js';
const calls = timetable({calls:[{number:'7',arrival:'10:00:00',departure:'10:01:00',direction:-1}]});
test('seek across a return call preserves dwell and closes doors before motion', () => {
  const at = dt => stationState(calls, 36000+dt);
  const middle = at(30);
  assert.equal(middle.doorOpen, 1);
  assert.equal(at(-91), null);
  assert.ok(at(-4).offset>0 && at(65).offset<0);
  assert.equal(at(58).doorOpen, 0);
  assert.equal(at(100), null);
  assert.equal(stationState(calls,36030,false), null);
  for (let i=0;i<60;i++) assert.ok(Math.abs(at(i).offset)===0);
  assert.deepEqual(at(30), middle);
});
test('track projects stop, ignores repeated vertices and preserves local heading and height', () => {
  const track = stationTrack({track:[[0,0],[0,0],[0,100],[100,100]],stop:[1,60]}, {project:p=>p,elevation:(x,z)=>z});
  assert.equal(track.start,-60);
  assert.deepEqual(track.pose(-10),{x:0,z:50,yaw:0,y:50.34});
  assert.equal(track.pose(60).yaw,Math.PI/2);
  assert.throws(()=>stationTrack({track:[[0,0],[0,80]],stop:[0,40]}, {project:p=>p}));
});

test('daily repetition is explicit and includes weekends without changing source dates', async () => {
  const {serviceMatches} = await import('../src/rail-service.js');
  const source = '2026-03-03';
  assert.equal(serviceMatches('2026-03-07', source), false);
  assert.equal(serviceMatches(source, source), true);
  assert.equal(serviceMatches('2026-03-07', source, true), true);
  assert.equal(serviceMatches('2026-03-08', source, true), true);
  assert.equal(serviceMatches('', source, true), false);
});
