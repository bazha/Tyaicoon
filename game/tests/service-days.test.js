import test from 'node:test';
import assert from 'node:assert/strict';
import {dayFor, serviceDay} from '../src/service-days.js';

// Fictional: 7 December 2026 is a Monday, and the 8th has the Sunday timetable.
const entry = (name, date) => ({liveTransit: {file: `transit-${name}.json`, sha256: name, date, models: [name]},
  transitJunctions: {file: `lanes-${name}.json`}, transitSetbacks: {file: `setbacks-${name}.json`}});
const base = entry('week', '2026-12-07');
const scene = {clock: {date: '2026-12-07', timeZone: 'Europe/Vilnius'}, title: 'Town', ...base,
  liveTransit: {...base.liveTransit, realtime: {url: 'live'}, crossings: {of: 'week'}},
  serviceDays: [{weekdays: ['mon', 'tue', 'wed', 'thu', 'fri'], dates: ['2026-12-12']},
    {weekdays: ['sat'], dates: [], ...entry('sat', '2026-12-05')},
    {weekdays: ['sun'], dates: ['2026-12-08'], ...entry('sun', '2026-12-06')}]};
const at = (iso, search = '') => serviceDay(scene, {now: Date.parse(iso), search}).liveTransit.sha256;

test('the timetable is that of the day in the city', () => {
  assert.equal(at('2026-12-09T10:00Z'), 'week');
  assert.equal(at('2026-12-19T10:00Z'), 'sat');
  assert.equal(at('2026-12-20T10:00Z'), 'sun');
  assert.equal(at('2026-12-18T21:59Z'), 'week', 'still Friday there');
  assert.equal(at('2026-12-18T22:01Z'), 'sat', 'Saturday has begun there');
});

test('a date that is named goes before its weekday', () => {
  assert.equal(at('2026-12-08T10:00Z'), 'sun', 'a holiday on a Tuesday');
  assert.equal(at('2026-12-12T10:00Z'), 'week', 'a Saturday on which the weekday timetable runs');
  assert.equal(dayFor([{weekdays: ['mon']}], '2026-12-08'), null);
});

test('the address can choose the date, and a fixed time keeps the date of the scene', () => {
  assert.equal(at('2026-12-09T10:00Z', '?date=2026-12-20'), 'sun');
  assert.equal(at('2026-12-20T10:00Z', '?date=2026-12-09'), 'week');
  assert.equal(at('2026-12-09T10:00Z', '?date=2026-12-20&time=08:00'), 'sun');
  for (const search of ['?time=08:00', '?shots=1', '?bench=1']) assert.equal(at('2026-12-20T10:00Z', search), 'week', search);
});

test('everything made for the timetable changes with it, and the rest stays', () => {
  const sunday = serviceDay(scene, {now: Date.parse('2026-12-20T10:00Z'), search: ''});
  assert.equal(sunday.clock.date, sunday.liveTransit.date);
  assert.equal(sunday.clock.timeZone, 'Europe/Vilnius');
  assert.equal(sunday.transitJunctions.file, 'lanes-sun.json');
  assert.equal(sunday.transitSetbacks.file, 'setbacks-sun.json');
  assert.deepEqual(sunday.liveTransit.models, ['sun']);
  assert.deepEqual(sunday.liveTransit.realtime, {url: 'live'});
  assert.equal(sunday.liveTransit.crossings, undefined, 'the rules of another timetable do not fit');
  assert.equal(sunday.title, 'Town');
  assert.equal(scene.clock.date, '2026-12-07', 'the scene itself is not touched');
  const bare = {...scene, serviceDays: [{weekdays: ['sun'], liveTransit: {file: 'x', date: '2026-12-06'}}]};
  assert.equal(serviceDay(bare, {now: Date.parse('2026-12-20T10:00Z'), search: ''}).transitJunctions, undefined);
});

test('a scene with one timetable stays as it is', () => {
  const {serviceDays, ...one} = scene, now = Date.parse('2026-12-20T10:00Z');
  assert.equal(serviceDay(one, {now, search: ''}), one);
  const noClock = {...scene, clock: undefined};
  assert.equal(serviceDay(noClock, {now, search: ''}), noClock);
  assert.equal(serviceDay(scene, {now: Date.parse('2026-12-09T10:00Z'), search: ''}), scene);
});
