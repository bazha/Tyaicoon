// SPDX-License-Identifier: GPL-3.0-or-later
// Long daytime stays, assumed types that follow a partner, and aircraft without a partner, on the fictional practice field.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import * as T from 'three';
import {compileService, surveyDays} from '../src/flight-service.js';
import {checkFlightDay, planFlightDay, standConflict} from '../src/flight-plan.js';
import {GROUND_S, LONE_MAX_S, READY_S} from '../src/flight-stays.js';
import {createFlightLayer, flightDetails} from '../src/flight-layer.js';
import {practiceRouter} from '../src/flight-apron.js';

const fixture = name => JSON.parse(readFileSync(new URL('./fixtures/' + name + '.json', import.meta.url)));
const week = fixture('flights-week'), airfields = fixture('flight-network'), airport = airfields.airfields[0];
const network = practiceRouter(airport), H = 3600, DAY = 86400;
const dates = Array.from({length: 7}, (_, i) => `2026-06-${15 + i}`);
const fleets = {RYR: ['B738', 'B38M'], BTI: ['BCS3'], WZZ: ['A321S', 'A320'], LOT: ['E195', 'B738'], FIN: ['AT76', 'A320']};
const options = {runway: '18', fleets};
const flight = (weekday, minute, direction, flight_number, airline = 'RYR', type = null, status = type ? 'Observed' : 'missing') =>
  ({weekday, minute, direction, flight_number, airline, type, status: {type: status}});
const compile = (flights, date = dates[1], extra = {}) => compileService({schedule: {...week, flights}, options, ...extra}, airfields, network, date);
const by = (service, number) => service.plan.movements.find(m => m.flight_number === number);
const on = (service, t) => service.buckets[Math.min(1439, Math.floor(t / 60))].filter(b => t >= b.start && t < b.end)
  .map(b => { const pose = {}, m = b.target.trip.sample(t - b.target.offset, pose); return {m, pose, trip: b.target.trip, offset: b.target.offset}; });

// A week of carriers whose types nobody reports, with every kind of gap between an arrival and a departure.
const busy = [];
let seed = 7;
const random = () => (seed = seed * 1103515245 + 12345 & 0x7fffffff) / 0x7fffffff;
for (let weekday = 0; weekday < 7; weekday++) {
  const used = new Set();
  for (let i = 0; i < 44; i++) {
    let minute;
    do minute = Math.floor(random() * 1435); while (used.has(Math.floor(minute / 5)));
    used.add(Math.floor(minute / 5));
    const airline = Object.keys(fleets)[Math.floor(random() * 5)], direction = random() < .5 ? 'arrival' : 'departure';
    const known = random() < .3 ? fleets[airline][Math.floor(random() * fleets[airline].length)] : null;
    busy.push(flight(weekday, minute, direction, `Q${'ABCDEFG'[weekday]}${100 + i}`, random() < .1 ? null : airline, known));
  }
}

test('an arrival waits hours for the next departure of its carrier, away from the bridges', () => {
  const s = compile([flight(1, 600, 'arrival', 'QA1', 'RYR', 'B738'), flight(1, 840, 'departure', 'QA2', 'RYR', 'B738')]);
  const [a, d] = [by(s, 'QA1'), by(s, 'QA2')];
  assert.equal(s.plan.movements[a.pair], d);
  assert.ok(a.longStay && !a.stand.bridge);
  assert.equal(a.stand.id, d.stand.id);
  assert.equal(on(s, 12 * H).filter(r => r.pose.phase === 'parked').length, 1);
  assert.match(flightDetails(a).at(-1), /same aircraft as QA2 \(long stay\)/);
  // Nine hours is not one stay, and an ordinary turnaround is preferred to a long one.
  assert.equal(by(compile([flight(1, 400, 'arrival', 'QA1', 'RYR', 'B738'), flight(1, 960, 'departure', 'QA2', 'RYR', 'B738')]), 'QA1').pair, null);
  const two = compile([flight(1, 600, 'arrival', 'QA1', 'RYR', 'B738'), flight(1, 780, 'arrival', 'QA3', 'RYR', 'B738'), flight(1, 840, 'departure', 'QA2', 'RYR', 'B738')]);
  assert.equal(two.plan.movements[by(two, 'QA2').pair].flight_number, 'QA3');
});

test('an assumed type follows its partner and an observed one never changes', () => {
  const pair = (a, d) => { const s = compile([flight(1, 600, 'arrival', 'QA1', 'RYR', ...a), flight(1, 650, 'departure', 'QA2', 'RYR', ...d)]); return [by(s, 'QA1'), by(s, 'QA2')]; };
  let [a, d] = pair(['A320'], [null]);
  assert.deepEqual([a.type, d.type, a.typeStatus, d.typeStatus, d.typeAdopted.sourceIndex], ['A320', 'A320', 'Observed', 'Estimated', 0]);
  assert.ok(a.pair !== null && a.stand === d.stand && !a.longStay);
  assert.match(flightDetails(d).at(-1), /type taken from its partner flight/);
  [a, d] = pair([null], ['A320']);
  assert.deepEqual([a.type, d.type, a.typeAdopted.sourceIndex, d.typeAdopted], ['A320', 'A320', 1, undefined]);
  [a, d] = pair(['A320'], ['B738']);
  assert.deepEqual([a.type, d.type, a.pair, d.pair], ['A320', 'B738', null, null]);
  // A reported type that is only drawn as another model is a fact about the aircraft.
  [a, d] = pair(['A320'], ['ZZ99']);
  assert.equal(a.pair, null);
  const night = compile([flight(1, 1300, 'arrival', 'QA1', 'RYR', 'A320'), flight(2, 400, 'departure', 'QA2')]), sleeper = by(night, 'QA1');
  const {trip} = night.aircraftOf(sleeper, 86000);
  assert.deepEqual(trip.legs.map(m => m.type), ['A320', 'A320']);
});

test('on a busy week no runway time changes, no stand is shared and no reported type is touched', () => {
  const kinds = {long: 0, adopted: 0, lone: 0};
  const residents = surveyDays({...week, flights: busy}, {...airport, ...network}, options, dates).residents;
  for (const date of dates) {
    const s = compile(busy, date, {residents}), plain = planFlightDay({...week, flights: busy}, airport, {...options, date, network});
    assert.deepEqual(s.plan.movements.map(m => [m.sourceIndex, m.time, m.direction]), plain.movements.map(m => [m.sourceIndex, m.time, m.direction]));
    assert.ok(checkFlightDay({...week, flights: busy}, s.plan, {...options, date, network}));
    plain.movements.forEach((m, i) => {
      const now = s.plan.movements[i];
      if (m.pair !== null) assert.deepEqual([now.pair, now.stand?.id], [m.pair, m.stand?.id]);
      if (m.sourceType) assert.equal(now.type, m.type);
      kinds.long += now.longStay ? 1 : 0; kinds.adopted += now.typeAdopted ? 1 : 0; kinds.lone += now.stay ? 1 : 0;
      if (now.stay) assert.equal(now.stay.status, 'Estimated');
    });
    for (let t = 30; t < DAY; t += 60) {
      const parked = on(s, t).filter(r => r.pose.phase === 'parked' && !r.m.overflow).map(r => ({type: r.m.type, stand: r.m.stand ?? r.m.residentStand, start: 0, end: 1}));
      parked.forEach((p, i) => { for (const q of parked.slice(0, i)) assert.ok(!standConflict(p, p.stand, q), `${date} ${t} ${p.stand.id} ${q.stand.id}`); });
    }
  }
  assert.ok(kinds.long > 20 && kinds.adopted > 20 && kinds.lone > 20, JSON.stringify(kinds));
});

test('the same moment looks the same whichever day the clock started from', () => {
  // Without those that end their stay at midnight itself.
  const look = (s, t) => on(s, t).filter(r => r.pose.phase === 'parked' && r.trip.end + r.offset > (t ? DAY : 0)).map(({m, pose}) => [m.flight_number, m.type, pose.phase, Math.round(pose.x * 10), Math.round(pose.z * 10)].join('/')).sort();
  for (let i = 0; i < 6; i++) {
    const evening = compile(busy, dates[i]), morning = compile(busy, dates[i + 1]);
    assert.deepEqual(look(evening, 86399.99), look(morning, 0));
    assert.deepEqual(look(evening, 86399.99), look(compile(busy, dates[i]), 86399.99));
    // Each aircraft over midnight has the same times on both sides.
    const over = (s, offset) => s.aircraft.filter(a => a.offset === offset && a.trip.end > DAY).map(({trip}) => [(trip.legs?.[0] ?? trip.m).flight_number, trip.start, trip.end, trip.leaves ?? 0].join()).sort();
    assert.deepEqual(over(evening, 0), over(morning, -DAY));
  }
});

test('an aircraft without a partner stands for hours before it is taken away, and is ready an hour ahead', () => {
  const s = compile([flight(1, 600, 'arrival', 'QA1', 'RYR'), flight(1, 900, 'departure', 'QB1', 'BTI')]);
  const a = s.aircraftOf(by(s, 'QA1'), 11 * H).trip, d = s.aircraftOf(by(s, 'QB1'), 14.9 * H).trip;
  assert.equal(a.end, a.m.time + LONE_MAX_S);
  assert.ok(a.leaves - a.m.time >= GROUND_S[0] && a.leaves - a.m.time <= GROUND_S[1]);
  assert.ok(d.m.time - d.start >= READY_S[0] && d.m.time - d.start <= READY_S[1]);
  assert.equal(on(s, 12 * H).length, 1);
  // The only stand: the arrival is there until the next aircraft needs it, no minute longer.
  const tight = structuredClone(airfields);
  tight.airfields[0].stands = tight.airfields[0].stands.slice(0, 1);
  const one = compileService({schedule: {...week, flights: [flight(1, 600, 'arrival', 'QA1', 'RYR'), flight(1, 660, 'arrival', 'QB2', 'BTI')]}, options}, tight, network, dates[1]);
  assert.equal(one.trips.find(t => t.m?.flight_number === 'QA1').end, by(one, 'QB2').time);
});

test('the viewer takes a lone arrival away only while nobody looks', () => {
  const scene = new T.Scene(), camera = new T.PerspectiveCamera(54, 1, .5, 20000);
  const layer = createFlightLayer({scene, block: {schedule: {...week, flights: [flight(1, 600, 'arrival', 'QA1', 'RYR')]}, options}, airfields, network, date: dates[1], profile: {name: 'low'}, atlas: () => new T.Texture()});
  const look = (at, t, date = dates[1]) => { camera.position.set(200, 850, 0); camera.up.set(0, 0, -1); camera.lookAt(...at); layer.frame(camera, t, false, date); return layer.stats().visible; };
  const apron = [200, 0, 0], sky = [200, 5000, 0], {trip} = layer.service.aircraft.find(a => a.offset === 0);
  assert.equal(look(apron, trip.leaves - 60), 1);
  assert.equal(look(sky, trip.leaves - 30), 0);
  assert.equal(look(apron, trip.leaves + 60), 1, 'in view it stays');
  assert.equal(look(apron, trip.leaves + 3600), 1);
  assert.equal(look(sky, trip.leaves + 3700), 0);
  assert.equal(look(apron, trip.leaves + 3800), 0, 'gone when the camera returns');
  assert.equal(layer.service.aircraftOf(trip.m, trip.leaves + 3800), null);
  assert.equal(look(apron, trip.leaves - 60), 1, 'and back when the clock goes back');
  layer.dispose();
});
