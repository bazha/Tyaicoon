// SPDX-License-Identifier: GPL-3.0-or-later
// Overnight stays, resident aircraft, place names and the activity of an aircraft, on the fictional practice week.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import * as T from 'three';
import {compileService, surveyDays} from '../src/flight-service.js';
import {createFlightLayer} from '../src/flight-layer.js';
import {planFlightDay} from '../src/flight-plan.js';
import {flightActivity, timelineOf} from '../src/flight-activity.js';
import {residentCap, chooseResidents, cleanResidents} from '../src/flight-residents.js';
import {cleanVisits} from '../src/flight-visits.js';
import {brandNames, cleanPlaces, placeLookup, plainText} from '../src/flight-places.js';
import {applyBoard} from '../src/flight-board.js';
import {occupanciesOf} from '../src/turnaround-layer.js';
import {practiceRouter} from '../src/flight-apron.js';

const fixture = name => JSON.parse(readFileSync(new URL('./fixtures/' + name + '.json', import.meta.url)));
const week = fixture('flights-week'), airfields = fixture('flight-network'), airport = airfields.airfields[0];
const network = practiceRouter(airport), options = {runway: '18'};
const dates = Array.from({length: 7}, (_, i) => `2026-06-${15 + i}`);
const survey = surveyDays(week, {...airport, ...network}, options, dates);
const block = {schedule: week, options, residents: survey.residents, visits: survey.visits};
const service = (date, b = block) => compileService(b, airfields, network, date);
const ground = new Set(['parked', 'taxi', 'hold', 'pushback', 'lineup', 'rollout', 'exit', 'takeoff-roll']);

function present(s, seconds) {
  const rows = [];
  for (const b of s.buckets[Math.floor(seconds / 60)]) {
    if (seconds < b.start || seconds >= b.end) continue;
    const pose = {}, m = b.target.trip.sample(seconds - b.target.offset, pose);
    rows.push({m, pose, target: b.target});
  }
  return rows;
}
const where = rows => rows.filter(r => r.pose.phase === 'parked')
  .map(({m, pose}) => [m.airline, m.type, m.role ?? '', Math.round(pose.x * 100), Math.round(pose.z * 100)].join('/')).sort();

test('the apron is the same on both sides of midnight and the sleeper is the aircraft that leaves', () => {
  for (let i = 0; i < 6; i++) {
    const evening = service(dates[i]), morning = service(dates[i + 1]);
    const before = where(present(evening, 86399.9)), after = where(present(morning, 0));
    assert.ok(before.length >= 6);
    assert.deepEqual(before, after);
  }
  const s = service('2026-06-16'), nights = s.aircraft.filter(a => a.trip.overnight);
  assert.equal(nights.length, 12);
  for (const {trip} of nights) {
    const [a, d] = trip.legs, p = {}, q = {};
    assert.deepEqual([a.type, a.airline, a.stand.id], [d.type, d.airline, d.stand.id]);
    assert.equal(a.aircraftDescriptor, d.aircraftDescriptor);
    const change = (trip.parked[0] + trip.parked[1]) / 2;
    assert.equal(trip.sample(change - .01, p), a);
    assert.equal(trip.sample(change + .01, q), d);
    for (const k of ['x', 'y', 'z', 'heading']) assert.ok(Math.abs(p[k] - q[k]) < 1e-6);
  }
});

test('a seek gives the pose of continuous play and a second compile the same service', () => {
  const a = service('2026-06-16'), b = service('2026-06-16');
  for (const t of [82800, 60, 21000, 1800, 86399, 0]) assert.deepEqual(present(a, t).map(r => r.pose), present(b, t).map(r => r.pose));
});

test('no movement, runway time or same-day pair changes and no two aircraft share a stand', () => {
  for (const date of dates) {
    const s = service(date), plain = planFlightDay(week, airport, {...options, date, network});
    const facts = m => [m.sourceIndex, m.time, m.direction];
    assert.deepEqual(s.plan.movements.map(facts), plain.movements.map(facts));
    // The turnarounds of the plan stay; longer stays only join what it left alone.
    plain.movements.forEach((m, i) => { if (m.pair !== null) assert.deepEqual([s.plan.movements[i].pair, s.plan.movements[i].type], [m.pair, m.type]); });
    assert.deepEqual(s.plan.issues, []);
    for (let t = 0; t < 86400; t += 300) {
      const parked = present(s, t).filter(r => r.pose.phase === 'parked');
      const stands = parked.map(r => (r.m.stand ?? r.m.residentStand).id);
      assert.equal(new Set(stands).size, stands.length, `${date} ${t}`);
    }
  }
});

test('a turn across midnight is one aircraft with an ordinary turnaround', () => {
  const s = service('2026-06-19');
  const {trip} = s.aircraft.find(a => a.trip.overnight && a.trip.legs[0].flight_number === 'QV500');
  assert.equal(trip.legs[1].flight_number, 'QV501');
  assert.ok(!timelineOf(trip).some(p => p.phase === 'overnight'));
});

test('a longer stay within the day is no night, and a full apron leaves the pair apart', () => {
  const row = (minute, direction, flight_number) => ({...week.flights[0], weekday: 0, minute, direction, flight_number});
  const flights = [row(400, 'departure', 'QA1'), row(1080, 'arrival', 'QA2'), row(1320, 'departure', 'QA3')];
  const run = (flights, field = airfields) => compileService({schedule: {...week, flights}, options}, field, network, dates[1]);
  assert.ok(!run([...flights, ...flights.map(f => ({...f, weekday: 1}))]).aircraft.some(a => a.trip.overnight));
  const two = [row(1080, 'arrival', 'QA2'), row(1090, 'arrival', 'QA4'), {...row(400, 'departure', 'QA1'), weekday: 1}, {...row(410, 'departure', 'QA5'), weekday: 1}];
  assert.equal(run(two).aircraft.filter(a => a.trip.overnight).length, 2);
  const tight = structuredClone(airfields);
  tight.airfields[0].stands = tight.airfields[0].stands.slice(0, 1);
  const s = run(two, tight);
  assert.equal(s.aircraft.filter(a => a.trip.overnight).length, 1);
  const eve = run(two.map(f => ({...f, weekday: (f.weekday + 1) % 7})), tight);
  assert.equal(eve.plan.issues.filter(i => i.kind === 'overnight unpaired').length, 1);
});

test('residents are few, Synthetic, stable, off the board and yield their stand', () => {
  assert.ok(survey.residents.length > 0 && survey.residents.length <= residentCap(airport.stands.length));
  assert.deepEqual([1, 10, 40, 400].map(residentCap), [1, 2, 8, 8]);
  assert.deepEqual(surveyDays(week, {...airport, ...network}, options, dates).residents, survey.residents);
  assert.ok(survey.residents.every(r => r.status === 'Synthetic'));
  const s = service(dates[2]);
  assert.equal(s.residents.length, survey.residents.length);
  assert.ok(!s.plan.movements.some(m => m.resident));
  assert.ok(!s.nextMovements(-86400, 1000).some(e => e.movement.resident));
  for (const r of survey.residents) assert.deepEqual(occupanciesOf(s, r.stand), []);
  // A changed timetable asks for a resident's stand: the resident is away, the flight has the stand.
  const taken = survey.residents[0].stand;
  const flights = [{...week.flights[0], weekday: 2, minute: 600, direction: 'arrival', stand: taken}];
  const busy = service(dates[2], {...block, schedule: {...week, flights}});
  assert.equal(busy.plan.movements[0].stand.id, taken);
  assert.ok(!busy.residents.some(t => t.m.residentStand.id === taken));
  // Without a request the planner prefers any other stand.
  const calm = service(dates[2], {...block, schedule: {...week, flights: [{...flights[0], stand: undefined}]}});
  assert.equal(calm.residents.length, survey.residents.length);
  assert.throws(() => cleanResidents([{...survey.residents[0], status: 'Observed'}], airport), /resident/);
  assert.throws(() => cleanResidents([{...survey.residents[0], stand: 'none'}], airport), /resident/);
  const mixed = {id: 'ZZ', stands: Array.from({length: 20}, (_, i) => ({id: 'P' + i, stop: [i * 80, 0], heading_deg: 0, size_class: 'ABC'[i % 3]}))};
  assert.deepEqual(new Set(chooseResidents(mixed, new Map()).map(r => r.role)), new Set(['freighter', 'business', 'light']));
});

test('activity follows one aircraft from the approach through the night to the climb', () => {
  const s = service('2026-06-16'), landing = s.plan.movements.find(m => m.overnight?.role === 'arrival');
  const aircraft = s.aircraftOf(landing, landing.time), {trip, offset} = aircraft;
  const phases = timelineOf(trip).map(p => p.phase);
  assert.deepEqual(phases.filter((p, i) => p !== 'pushback'), ['approaching', 'landing', 'taxi-in', 'stand', 'overnight', 'stand', 'taxi-out', 'takeoff', 'climb']);
  let last = trip.start;
  for (const p of timelineOf(trip)) { assert.equal(p.from, last); assert.ok(p.to > p.from); last = p.to; }
  assert.equal(last, trip.end);
  const early = flightActivity(aircraft, landing.time - 200);
  assert.equal(early.phase, 'approaching');
  assert.deepEqual(early.next, {kind: 'landing', at: landing.time});
  const night = flightActivity(aircraft, 86399, {step: 'ignored'});
  assert.equal(night.phase, 'overnight');
  assert.equal(night.step, null);
  assert.deepEqual(night.next, {kind: 'takeoff', at: 86400 + trip.legs[1].time});
  assert.equal(night.change.phase, 'stand');
  assert.equal(flightActivity(aircraft, trip.parked[0] + 60, {step: 'Deplaning'}).step, 'Deplaning');
  assert.equal(flightActivity(aircraft, trip.end + 1), null);
  assert.equal(flightActivity(aircraft, trip.end - 1).next, null);
  // The same aircraft on the next day's clock.
  const tomorrow = service('2026-06-17'), leaving = tomorrow.plan.movements.find(m => m.sourceIndex === trip.legs[1].sourceIndex);
  const same = flightActivity(tomorrow.aircraftOf(leaving, 0), 0);
  assert.deepEqual([same.phase, same.next], ['overnight', {kind: 'takeoff', at: leaving.time}]);
  assert.equal(offset, 0);
  assert.deepEqual(flightActivity({trip: s.residents[0], offset: 0}, 500), {phase: 'resident', step: null, since: null, change: null, next: null});
});

test('the next movements continue into tomorrow and back into yesterday', () => {
  const s = service('2026-06-16'), all = s.nextMovements(-86401, 1000);
  assert.ok(all.every((e, i) => !i || e.at >= all[i - 1].at));
  const [last] = s.nextMovements(86000, 1);
  assert.ok(last.at > 86400);
  assert.equal(last.kind, 'takeoff');
  assert.equal(last.movement.time, last.at - 86400);
  const first = s.plan.movements[0];
  assert.deepEqual(s.nextMovements(first.time - 1, 1)[0], {at: first.time, kind: 'takeoff', direction: 'departure', movement: first});
  assert.notEqual(s.nextMovements(first.time, 1)[0].movement, first);
  assert.ok(s.nextMovements(-3600, 1)[0].at < 0);
});

test('movements carry readable names and never a guess', () => {
  const s = service('2026-06-16'), by = iata => s.plan.movements.find(m => m.other_iata === iata);
  assert.deepEqual([by('ZQC').other_city, by('ZQC').other_country, by('ZQC').other_name, by('ZQC').other_label],
    ['Example City', 'United Kingdom', 'Example City North Airport', 'Example City North']);
  assert.equal(by('ZQA').other_label, 'Port Sample');
  assert.deepEqual([by('ZQG').other_city, by('ZQG').other_country, by('ZQG').other_name], [null, null, 'Placeholder Field']);
  const bare = compileService({schedule: {...week, places: undefined}, options}, airfields, network, dates[1]).plan.movements[0];
  assert.deepEqual([bare.other_city, bare.other_country, bare.other_name, bare.other_label], [null, null, null, null]);
  assert.equal(placeLookup(week.places)('XXX', 'ZZQA'), null);
  assert.deepEqual([...brandNames({'Sample Air': 'QZX', 'Sample Regional': 'QZX', Example: 'QYX'})], [['QZX', null], ['QYX', 'Example']]);
  const flights = [{...week.flights[0], weekday: 1, airline: 'QYX'}];
  const m = compileService({schedule: {...week, flights}, options: {...options, brands: {Example: 'QYX'}}}, airfields, network, dates[1]).plan.movements[0];
  assert.deepEqual([m.airline_name, m.status.airline_name], ['Example', 'Derived']);
});

test('a places table is validated and limited to the timetable', () => {
  assert.equal(cleanPlaces(week.places, new Set(['ZQA', 'ZZQB'])).rows.length, 2);
  const change = fn => { const t = structuredClone(week.places); fn(t); return () => cleanPlaces(t); };
  assert.throws(change(t => { t.rows[0][3] = 'Sweden'; }), /country/);
  assert.throws(change(t => { t.rows[0][2] = 'a\nb'; }), /city/);
  assert.throws(change(t => { t.rows[1][0] = t.rows[0][0]; }), /Duplicate/);
  assert.throws(change(t => { t.rows[0][0] = t.rows[0][1] = null; }), /code/);
  assert.throws(change(t => { t.columns.pop(); }), /table/);
  // Where the city comes from is an optional last column.
  const named = basis => change(t => { t.columns = [...t.columns.slice(0, 6), 'basis']; t.rows = t.rows.map(r => [...r.slice(0, 6), basis]); });
  assert.equal(named('Derived')().rows[0][6], 'Derived');
  assert.equal(placeLookup({columns: [...week.places.columns, 'basis'], rows: week.places.rows.map(r => [...r, null])})('ZQA').city, placeLookup(week.places)('ZQA').city);
  assert.throws(named('Rumour'), /basis/);
});

test('board rows and cancelled rows carry the names of the bundled table', () => {
  const now = Date.parse('2026-06-16T10:00:00Z');
  const row = (date, minute, direction, flight_number) => ({date, minute, direction, flight_number, other_iata: 'ZQC', airline_name: null});
  const flights = dates.flatMap(d => [row(d, 600, 'arrival', 'QA1'), row(d, 700, 'departure', 'QA2')]);
  const status = {date: dates[1], retrieved_at: '2026-06-16T09:55:00Z', expires_at: '2026-06-16T10:30:00Z',
    flights: flights.filter(f => f.date === dates[1]).map((f, i) => ({...f, status: {code: i ? 'CNL' : 'SCH', cancelled: !!i}}))};
  const result = applyBoard(block, {version: 1, airport: 'ZZZZ', timeZone: 'UTC', days: dates, retrieved_at: '2026-06-16T09:00:00Z', flights, status}, dates[1], now);
  assert.equal(result.rows.length, 2);
  assert.ok(result.rows.every(r => r.other_label === 'Example City North'));
  assert.equal(result.block.residents, block.residents);
});

test('a night on the apron stays within one body draw on the phone profile', () => {
  const scene = new T.Scene(), camera = new T.PerspectiveCamera(54, 1, .5, 20000);
  camera.position.set(200, 850, 0); camera.lookAt(200, 0, 0);
  const layer = createFlightLayer({scene, block, airfields, network, date: dates[1], profile: {name: 'low'}, atlas: () => new T.Texture()});
  layer.frame(camera, 1800, true, dates[1]);
  const stats = layer.stats();
  assert.equal(stats.visible, 6 + survey.residents.length);
  assert.equal(stats.drawCalls, 2);
  layer.dispose();
});

test('the text rule is that of the harness', () => {
  const rows = fixture('plain-text');
  assert.ok(rows.length > 42);
  for (const [text, shown] of rows) assert.equal(plainText(text), shown, JSON.stringify(text));
});

test('the practice week shows every kind of stay and a busy afternoon', () => {
  const tuesday = service(dates[1]), by = (s, n) => s.plan.movements.find(m => m.flight_number === n);
  assert.equal(by(tuesday, 'QD501').longStay, true);
  assert.equal(tuesday.plan.movements[by(tuesday, 'QD501').pair].flight_number, 'QD502');
  assert.deepEqual([by(tuesday, 'QW504').type, by(tuesday, 'QW504').typeAdopted.from], ['A321', 'A320']);
  for (const n of ['QX511', 'QY512']) assert.ok(by(tuesday, n).stay && by(tuesday, n).pair === null, n);
  const afternoon = present(tuesday, 14.5 * 3600).filter(r => ['parked', 'taxi', 'hold', 'pushback'].includes(r.pose.phase)).length;
  assert.ok(afternoon >= 8, String(afternoon));
  assert.deepEqual(survey.visits.map(v => [v.arrival.flight_number, v.departure.flight_number, v.nights]), [['QZ513', 'QZ514', 1]]);
});

// A week whose carrier flies in on one day and out days later.
const days = (from, nights, more = {}) => [{...week.flights[0], weekday: from, minute: 870, direction: 'arrival', flight_number: 'QA1', airline: 'TYC', type: 'E190', ...more},
  {...week.flights[0], weekday: (from + nights) % 7, minute: 700, direction: 'departure', flight_number: 'QA2', airline: 'TYC', type: 'E190'}];
test('an aircraft that stays for days is there on every one of them, on one stand', () => {
  for (const nights of [2, 3, 6]) {
    const schedule = {...week, flights: days(2, nights)}, {visits} = surveyDays(schedule, {...airport, ...network}, options, dates);
    assert.deepEqual(visits.map(v => [v.nights, v.type, v.status]), [[nights, 'E190', 'Estimated']]);
    for (let d = 0; d < 7; d++) for (const minute of [600, 1000]) {
      const s = service(dates[d], {schedule, options, visits}), after = (d * 1440 + minute - 2 * 1440 - 870 + 7 * 1440) % (7 * 1440);
      const here = present(s, minute * 60);
      assert.deepEqual(here.map(r => (r.m.stand ?? r.m.residentStand).id), after < nights * 1440 + 700 - 870 ? [visits[0].stand] : [], `${nights} nights, day ${d}, ${minute}`);
      assert.ok(s.plan.movements.every(m => !m.stay), 'no lone movement is left');
    }
  }
  // A type that is not its own, a stand that is not there and a day that does not match are refused.
  const {visits: [v]} = surveyDays({...week, flights: days(2, 2)}, {...airport, ...network}, options, dates);
  for (const wrong of [{nights: 3}, {nights: 8}, {stand: 'none'}, {airline: 'x'}, {arrival: {...v.arrival, weekday: 9}}])
    assert.throws(() => cleanVisits([{...v, ...wrong}], airport), /visiting/);
});

test('a visit is left out where a changed board lacks its flight or needs its stand', () => {
  const schedule = {...week, flights: days(2, 2)}, {visits} = surveyDays(schedule, {...airport, ...network}, options, dates);
  // The departure of the second day after is seen from the day before it: the arrival is a lone one then, still on its stand.
  const without = service(dates[3], {schedule: {...schedule, flights: schedule.flights.slice(0, 1)}, options, visits}), [{trip}] = without.aircraft;
  assert.ok(without.aircraft.length === 1 && trip.leaves && !trip.visit && !trip.m.visit);
  const other = {...week.flights[0], weekday: 2, minute: 900, direction: 'arrival', flight_number: 'QB7', airline: 'BTI', type: 'BCS3', stand: visits[0].stand};
  const needed = service(dates[2], {schedule: {...schedule, flights: [...schedule.flights, other]}, options, visits});
  assert.equal(needed.plan.movements.find(m => m.flight_number === 'QB7').stand.id, visits[0].stand);
  assert.ok(!needed.plan.movements.some(m => m.visit));
});
