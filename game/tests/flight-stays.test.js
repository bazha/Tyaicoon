// SPDX-License-Identifier: GPL-3.0-or-later
// Long daytime stays, assumed types that follow a partner, and aircraft without a partner, on the fictional practice field.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import * as T from 'three';
import {compileService, surveyDays} from '../src/flight-service.js';
import {checkFlightDay, planFlightDay, standConflict, standHolds, standsCrowd} from '../src/flight-plan.js';
import {outlineGap, parkedOutline} from '../src/flight-outline.js';
import {giveWay, joinDay, movementKey, GROUND_S, LONE_MAX_S, STAY_MAX_S, READY_S} from '../src/flight-stays.js';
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
  assert.match(flightDetails(a).at(-1), /Same aircraft as QA2 after a long stay: assumed/);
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
  assert.match(flightDetails(d).join(' '), /Aircraft type: the same as on its other flight/);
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
  assert.equal(a.end, a.m.time + STAY_MAX_S);
  assert.ok(a.leaves - a.m.time >= GROUND_S[0] && a.leaves - a.m.time <= GROUND_S[1]);
  // It may come while nobody looks from half a day ahead, and is due up to an hour ahead.
  assert.ok(d.m.time - d.due >= READY_S[0] && d.m.time - d.due <= READY_S[1]);
  assert.equal(d.start, d.m.time - LONE_MAX_S);
  assert.equal(on(s, 12 * H).length, 2);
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

test('a lone departure comes only while nobody looks, and a page just opened has it', () => {
  const scene = new T.Scene(), camera = new T.PerspectiveCamera(54, 1, .5, 20000), clock = {localSeconds: () => 0, serviceDate: () => dates[1]};
  const make = () => createFlightLayer({scene, clock, block: {schedule: {...week, flights: [flight(1, 900, 'departure', 'QA1', 'RYR')]}, options}, airfields, network, date: dates[1], profile: {name: 'low'}, atlas: () => new T.Texture()});
  const look = (layer, at, t) => { camera.position.set(200, 850, 0); camera.up.set(0, 0, -1); camera.lookAt(...at); layer.frame(camera, t, false, dates[1]); return layer.stats().visible; };
  const apron = [200, 0, 0], sky = [200, 5000, 0], layer = make(), {trip} = layer.service.aircraft.find(a => a.offset === 0);
  assert.equal(look(layer, apron, trip.start - 60), 0);
  for (let t = trip.start; t < trip.due; t += 300) assert.equal(look(layer, apron, t), 0, 'not in front of the camera');
  look(layer, sky, trip.due - 200);
  assert.equal(look(layer, apron, trip.due - 100), 1);
  layer.dispose();
  const opened = make();
  assert.equal(look(opened, apron, trip.start + 600), 1);
  opened.dispose();
});

test('a watched aircraft keeps its stand and the flight that wanted it goes elsewhere', () => {
  // The timetable asks for the stand on which the lone QA1 waits.
  const stand = airport.stands[0].id;
  const flights = [{...flight(1, 600, 'arrival', 'QA1', 'RYR'), stand}, {...flight(1, 900, 'arrival', 'QB1', 'BTI', 'B738'), stand}, flight(1, 950, 'departure', 'QB2', 'BTI', 'B738')];
  const camera = new T.PerspectiveCamera(54, 1, .5, 20000);
  let now = 0;
  const layer = createFlightLayer({scene: new T.Scene(), clock: {localSeconds: () => now, serviceDate: () => dates[1]}, block: {schedule: {...week, flights}, options}, airfields, network, date: dates[1], profile: {name: 'low'}, atlas: () => new T.Texture()});
  const lone = () => layer.service.aircraft.find(r => r.trip.m?.flight_number === 'QA1' && r.offset === 0), other = () => by(layer.service, 'QB1');
  const {plan} = layer.service;
  assert.equal(lone().trip.end, other().time, 'QB1 is planned for the same stand');
  camera.position.set(200, 850, 0); camera.up.set(0, 0, -1); camera.lookAt(200, 0, 0);
  for (now = 11 * H; now < 18 * H; now += 60) {
    layer.frame(camera, now, false, dates[1]);
    assert.ok(layer.service.aircraftOf(by(layer.service, 'QA1'), now), String(now / H));
  }
  assert.notEqual(layer.service.plan, plan, 'planned anew');
  assert.notEqual(other().stand.id, lone().trip.m.stand.id);
  assert.deepEqual(layer.service.plan.movements.map(m => m.time), plan.movements.map(m => m.time), 'no runway time changes');
  layer.dispose();
});

test('giving way moves both flights of an aircraft that has not come yet and nothing that is here', () => {
  const cfg = {...options, date: dates[1], network: null}, S = (id, x) => ({...airport.stands[0], id, stop: [x, 0]}), field = {...airport, stands: [S('A', 0), S('B', 80), S('C', 160)]};
  const plan = joinDay(planFlightDay({...week, flights: [flight(1, 600, 'arrival', 'QA1', 'RYR'), flight(1, 900, 'arrival', 'QB1', 'BTI'), flight(1, 950, 'departure', 'QB2', 'BTI')]}, field, cfg), field, cfg);
  const row = n => plan.movements.find(m => m.flight_number === n);
  for (const m of plan.movements) m.stand = field.stands[0];
  const keep = (present = []) => ({watched: [{date: dates[1], sourceIndex: 0, flight_number: 'QA1', type: row('QA1').type, stand: 'A'}], moves: new Map(), present: new Map(present)});
  giveWay([plan], keep([[movementKey(dates[1], row('QB1')), 'A'], [movementKey(dates[1], row('QB2')), 'A']]), field, cfg);
  assert.deepEqual(plan.movements.map(m => m.stand.id), ['A', 'A', 'A']);
  const k = keep();
  giveWay([plan], k, field, cfg);
  assert.equal(row('QA1').stand.id, 'A');
  assert.ok(row('QB1').stand.id !== 'A' && row('QB1').stand === row('QB2').stand);
  // A later plan of the same day puts them on the same stand.
  const to = row('QB1').stand.id;
  row('QB1').stand = row('QB2').stand = field.stands[0];
  giveWay([plan], {...k, watched: []}, field, cfg);
  assert.deepEqual([row('QB1').stand.id, row('QB2').stand.id], [to, to]);
});

test('an arrival leaves before a departure of two days later takes its stand early', () => {
  const stand = airport.stands[0].id;
  const flights = [{...flight(0, 1000, 'arrival', 'QA1', 'RYR'), stand}, {...flight(2, 600, 'departure', 'QB1', 'BTI', 'BCS3'), stand}];
  const s = compile(flights, dates[1]), arrival = s.aircraft.find(a => a.offset === -DAY).trip, departure = s.aircraft.find(a => a.offset === DAY).trip;
  assert.ok(departure.start < 0, 'it may come on the evening before');
  assert.ok(arrival.end - DAY <= departure.start + DAY);
});

// Every pair of aircraft that stands at the same time, by the drawn outlines and not by the planner's own rule.
const touching = s => {
  const bad = [];
  for (let t = 30; t < DAY; t += 300) {
    const parked = on(s, t).filter(r => r.pose.phase === 'parked' && !r.m.overflow).map(r => ({m: r.m, outline: parkedOutline(r.m.type, r.m.stand ?? r.m.residentStand)}));
    parked.forEach((p, i) => { for (const q of parked.slice(0, i)) if (outlineGap(p.outline, q.outline) < .5) bad.push([t, p.m.flight_number, q.m.flight_number]); });
  }
  return bad;
};

test('two stands that converge are never used at the same time', () => {
  // The stops are 40 m apart, more than a span, but the aircraft are turned tail towards tail.
  const field = structuredClone(airfields), [stand] = field.airfields[0].stands;
  const pair = [{...stand, id: 'K1', stop: [200, 0], heading_deg: 40}, {...stand, id: 'K2', stop: [200, 40], heading_deg: 140}];
  field.airfields[0].stands = pair;
  assert.ok(!standsCrowd({...pair[0], heading_deg: 90}, 'A320', {...pair[1], heading_deg: 90}, 'A320'), 'side by side they fit');
  assert.ok(standsCrowd(pair[0], 'A320', pair[1], 'A320'));
  assert.ok(standsCrowd(pair[0], 'B738', pair[1], 'AT76') && standsCrowd(pair[1], 'AT76', pair[0], 'B738'), 'for every pair of types, in both orders');
  // Turned nose towards nose from afar the same distance of the stops is not enough either; away from each other it is.
  assert.equal(outlineGap(parkedOutline('A320', {stop: [0, 0], heading_deg: 90}), parkedOutline('A320', {stop: [10, 0], heading_deg: 90})), 0);
  const flights = [flight(1, 600, 'arrival', 'QA1', 'RYR', 'A320'), flight(1, 605, 'arrival', 'QB1', 'BTI', 'A320'),
    flight(1, 650, 'departure', 'QA2', 'RYR', 'A320'), flight(1, 655, 'departure', 'QB2', 'BTI', 'A320')];
  const s = compileService({schedule: {...week, flights}, options}, field, null, dates[1]);
  assert.deepEqual(touching(s), []);
  assert.equal(new Set(s.plan.movements.filter(m => m.stand && !m.overflow).map(m => m.stand.id)).size, 1);
  // The validation of a plan sees it as well.
  const plan = planFlightDay({...week, flights}, {...airport, stands: [pair[0], {...pair[1], stop: [200, 400]}]}, {...options, date: dates[1]});
  assert.equal(new Set(plan.movements.map(m => m.stand.id)).size, 2);
  for (const m of plan.movements) if (m.stand.id === 'K2') m.stand = pair[1];
  assert.throws(() => checkFlightDay({...week, flights}, plan, {...options, date: dates[1]}), /double booked/);
});

test('a joined pair stands where its final type fits', () => {
  // The practice field has stands for class C only: a wide-body has none, and its assumed partner must not bring it one.
  const s = compile([flight(1, 600, 'arrival', 'QA1', 'RYR', 'B77W'), flight(1, 680, 'departure', 'QA2')], dates[1], {options: {runway: '18'}});
  const small = s => s.plan.movements.filter(m => m.stand && !m.overflow && !standHolds(m.stand, m.type));
  assert.deepEqual(small(s), []);
  // With a large stand the pair is joined there, also over a night.
  const field = structuredClone(airfields);
  field.airfields[0].stands.find(s => s.id === 'S9').size_class = 'E';
  const on = flights => compileService({schedule: {...week, flights}, options: {runway: '18'}}, field, network, dates[1]);
  for (const flights of [[flight(1, 600, 'arrival', 'QA1', 'RYR', 'B77W'), flight(1, 680, 'departure', 'QA2')],
    [flight(1, 1300, 'arrival', 'QA1', 'RYR', 'B77W'), flight(2, 400, 'departure', 'QA2')]]) {
    const large = on(flights), a = by(large, 'QA1');
    assert.deepEqual([small(large), a.stand?.id, a.pair !== null || a.overnight !== undefined], [[], 'S9', true]);
  }
  // A carrier with a known fleet of small aircraft does not fly a wide-body because its other flight is one.
  const fleet = compile([flight(1, 600, 'arrival', 'QA1', 'RYR', 'B77W'), flight(1, 680, 'departure', 'QA2')]);
  assert.equal(by(fleet, 'QA2').typeAdopted, undefined);
});

test('no random week puts an aircraft on a stand too small for it or through its neighbour', () => {
  const types = ['A320', 'B738', 'AT76', 'E195', 'B77W', 'A332', 'C25C', 'A21N'], field = structuredClone(airfields);
  field.airfields[0].stands.find(s => s.id === 'S9').size_class = 'E';
  for (let run = 0; run < 12; run++) {
    const flights = Array.from({length: 7 * 34}, (_, i) => flight(i % 7, Math.floor(random() * 1440), random() < .5 ? 'arrival' : 'departure', 'Q' + (1000 + i),
      ['RYR', 'BTI', 'WZZ', 'AFR'][Math.floor(random() * 4)], random() < .5 ? types[Math.floor(random() * types.length)] : null, random() < .5 ? 'Observed' : 'Estimated'));
    let s;
    try { s = compileService({schedule: {...week, flights}, options}, field, network, dates[run % 7]); }
    catch (error) { assert.match(error.message, /Runway capacity/); continue; }
    assert.deepEqual(s.plan.movements.filter(m => m.stand && !m.overflow && !standHolds(m.stand, m.type)).map(m => m.flight_number), []);
    assert.deepEqual(touching(s), []);
  }
});
