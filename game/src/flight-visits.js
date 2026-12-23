// SPDX-License-Identifier: GPL-3.0-or-later
// Aircraft that stay longer than a day's plan or a night can tell: the arrivals and departures of a weekly timetable that are
// still without a partner once turnarounds, long stays and nights are joined. An aircraft that flew in has to fly out again,
// so over the repeating week each is joined to a later departure of its carrier, up to a week on. Chosen once when the
// flight data is built (surveyDays), as the residents are, because the viewer compiles three days at a time:
//   visits: [{id, arrival: {weekday, sourceIndex, minute, flight_number}, departure: {…}, nights, stand, type, airline, airline_name}]
// All of it is Estimated. No runway time changes.
import {lookupAircraft} from './aircraft.js';
import {fitsRoute, standConflict, standHolds, standOrder, turnBounds} from './flight-plan.js';
import {asOneType, bookings, couldBeOne, free, leg, settle, towards} from './flight-stays.js';
import {parkedTrip, residentCap} from './flight-residents.js';

const DAY = 86400, WEEK = 7;
export const VISIT_NIGHTS = 7;
const weekdayOf = date => (new Date(date + 'T00:00Z').getUTCDay() + 6) % 7;
const brief = (m, weekday) => ({weekday, sourceIndex: m.sourceIndex, minute: m.scheduledMinute, flight_number: m.flight_number ?? null});
const nightsOf = (from, to) => (to - from + WEEK) % WEEK;

// `plans`: seven consecutive days of a weekly table, their nights joined.
export function chooseVisits(plans, field, cfg) {
  if (plans.length !== WEEK) return [];
  const arrivals = [], departures = [];
  plans.forEach((plan, day) => {
    for (const m of plan.movements) if (free(m) && m.stand && !m.overflow) (m.direction === 'arrival' ? arrivals : departures).push({m, day, plan});
  });
  // As many pairs as there can be, each arrival asking for its nearest partner of the same type first.
  const options = arrivals.map(a => departures.map((d, i) => {
    let nights = nightsOf(a.day, d.day);
    if (!nights && d.m.time < a.m.time) nights = WEEK;
    const stay = nights * DAY + d.m.time - a.m.time;
    return {i, stay, nights, same: a.m.type === d.m.type};
  }).filter(o => couldBeOne(a.m, departures[o.i].m) && o.stay >= turnBounds(a.m, cfg).min
    && asOneType(a.m, departures[o.i].m, a.plan, departures[o.i].plan, field, cfg))
    .sort((p, q) => q.same - p.same || p.stay - q.stay));
  const taken = new Map();
  const place = (k, seen) => options[k].some(o => {
    if (seen.has(o.i)) return false;
    seen.add(o.i);
    if (taken.has(o.i) && !place(taken.get(o.i).k, seen)) return false;
    taken.set(o.i, {k, o});
    return true;
  });
  arrivals.forEach((_, k) => place(k, new Set()));
  // Two of one carrier that swap their departures stay as long together and shorter each: the first in is the first out.
  const pairs = [...taken.entries()].map(([i, {k, o}]) => ({a: arrivals[k], d: departures[i], nights: o.nights}))
    .sort((p, q) => p.a.day - q.a.day || p.a.m.time - q.a.m.time);
  const visits = [], own = new Set(pairs.flatMap(p => [p.a.m, p.d.m]));
  // Everything on the stands through the week, on the clock of its first day, and once more a week either side.
  const booked = plans.flatMap((plan, day) => bookings(plan, plan.movements.filter(m => own.has(m)))
    .flatMap(b => [-WEEK, 0, WEEK].map(by => ({...b, start: b.start + (day + by) * DAY, end: b.end + (day + by) * DAY}))));
  for (const {a, d, nights} of pairs) {
    const [fa, fd] = asOneType(a.m, d.m, a.plan, d.plan, field, cfg), one = {...a.m, ...fa}, other = {...d.m, ...fd};
    const span = {type: one.type, start: a.day * DAY + a.m.time, end: (a.day + nights) * DAY + d.m.time};
    const reach = {...cfg, unpairedSeconds: Infinity, fieldNodes: field.nodes};
    const clear = (s, w) => standHolds(s, one.type) && !booked.some(b => standConflict({...span, ...w}, s, b));
    const order = standOrder(field.stands, {...one, standPreference: 'remote'}, other, cfg)
      .filter(s => fitsRoute(s, leg(one), null, reach) && fitsRoute(s, leg(other), null, reach));
    // A stand that nothing uses all week also holds in a week with another runway or a changed board. A small airfield keeps its
    // last ones for the residents.
    const empty = order.filter(s => clear(s, {start: -Infinity, end: Infinity}));
    const stand = (empty.length > residentCap(field.stands.length) ? empty[0] : null) ?? order.find(s => !empty.includes(s) && clear(s, {})) ?? empty[0];
    if (!stand) continue;
    for (const by of [-WEEK, 0, WEEK]) booked.push({stand, ...span, start: span.start + by * DAY, end: span.end + by * DAY});
    visits.push({id: `${a.day}/${a.m.sourceIndex}`, arrival: brief(a.m, weekdayOf(a.plan.date)), departure: brief(d.m, weekdayOf(d.plan.date)),
      nights, stand: stand.id, type: one.type, airline: a.m.airline ?? null, airline_name: a.m.airline_name ?? null, status: 'Estimated'});
  }
  return visits;
}

export function cleanVisits(rows, field) {
  if (rows == null) return [];
  if (!Array.isArray(rows) || rows.length > 500) throw Error('Invalid visiting aircraft');
  const end = e => Number.isInteger(e?.weekday) && e.weekday >= 0 && e.weekday < WEEK && Number.isInteger(e.sourceIndex) && Number.isInteger(e.minute)
    && (e.flight_number === null || typeof e.flight_number === 'string');
  for (const v of rows) if (!end(v?.arrival) || !end(v.departure) || !Number.isInteger(v.nights) || v.nights < 0 || v.nights > VISIT_NIGHTS
    || nightsOf(v.arrival.weekday, v.departure.weekday) !== v.nights % WEEK || typeof v.id !== 'string' || typeof v.type !== 'string'
    || v.airline !== null && !/^[A-Z]{3}$/.test(v.airline) || !field.stands.some(s => s.id === v.stand)) throw Error('Invalid visiting aircraft');
  return rows;
}

// A changed board brings its own rows: a flight is known by its number, near its time where it flies twice, else by its row.
function movementOf(plan, direction, end) {
  const rows = plan.movements.filter(m => m.direction === direction && free(m) && (end.flight_number ? m.flight_number === end.flight_number
    : m.sourceIndex === end.sourceIndex && !m.boardInfo));
  const off = m => Math.abs((m.scheduledMinute ?? 0) - end.minute);
  return rows.sort((p, q) => off(p) - off(q)).find(m => off(m) < 360) ?? null;
}

// Give the legs of the visits that fall on the compiled days their stand. A visit whose flight is missing on a compiled day, or
// whose stand a changed day needs, is left out as a whole as far as these days show it.
export function applyVisits(plans, visits, field, cfg) {
  const last = plans.length - 1, days = plans.map(p => weekdayOf(p.date));
  for (const v of cleanVisits(visits, field)) {
    const stand = field.stands.find(s => s.id === v.stand);
    // The day of the arrival, counted from the first compiled day, for every turn of the week that touches these days.
    for (let from = -VISIT_NIGHTS; from <= last; from++) {
      const to = from + v.nights;
      if (((days[0] + from) % WEEK + WEEK) % WEEK !== v.arrival.weekday || to < 0) continue;
      const legs = [], span = {type: v.type, start: from * DAY + v.arrival.minute * 60, end: to * DAY + v.departure.minute * 60};
      let whole = true;
      for (const [day, direction, end] of [[from, 'arrival', v.arrival], [to, 'departure', v.departure]]) {
        if (day < 0 || day > last) continue;
        const m = movementOf(plans[day], direction, end), fields = m && towards(m, plans[day], v.type, field, cfg);
        if (!fields) { whole = false; break; }
        legs.push({m, day, fields});
        span[direction === 'arrival' ? 'start' : 'end'] = day * DAY + m.time;
      }
      const own = legs.map(l => l.m);
      if (!whole || plans.some((plan, i) => bookings(plan, own).some(b =>
        standConflict({...span, start: span.start - i * DAY, end: span.end - i * DAY}, stand, b)))) continue;
      const visit = {id: v.id + '@' + new Date(Date.parse(plans[0].date) + from * DAY * 1000).toISOString().slice(0, 10), nights: v.nights, from, to, row: v};
      for (const {m, day, fields} of legs) {
        const partner = m.direction === 'arrival' ? v.departure : v.arrival;
        settle(plans[day], m, fields, stand, {start: span.start - day * DAY, end: span.end - day * DAY});
        m.visit = {...visit, partner: {flight_number: partner.flight_number, sourceIndex: partner.sourceIndex}, status: 'Estimated'};
      }
      // It stands here with neither flight on these days.
      if (!legs.length) (plans.standing ??= []).push({...visit, stand, start: span.start, end: span.end});
    }
  }
  return plans;
}

// The trips of the visits. `days`: [{plan, trips, nights}], where nights holds the legs that wait for a partner.
export function joinVisits(days, plans, field, lone) {
  const legs = days.flatMap(({plan, nights}, day) => plan.movements.filter(m => m.visit && nights.has(m)).map(m => ({m, day, leg: nights.get(m)})));
  const edge = days.length * DAY;
  for (const {m, day, leg: l} of legs) {
    if (!days[day].nights.has(m)) continue;
    const {from, to, id, nights} = m.visit, other = legs.find(o => o.m !== m && o.m.visit?.id === id);
    const both = other && !m.overflow && !other.m.overflow, [a, b] = m.direction === 'arrival' ? [{day, leg: l}, other] : [other, {day, leg: l}];
    days[day].nights.delete(m);
    if (both && a.leg.ground.end < b.leg.ground.start + nights * DAY) {
      days[other.day].nights.delete(other.m);
      const shift = nights * DAY, change = (a.leg.ground.end + b.leg.ground.start + shift) / 2;
      days[a.day].trips.push({start: a.leg.start, end: b.leg.end + shift, overnight: nights > 0, nights, visit: id, legs: [a.leg.m, b.leg.m],
        parked: [a.leg.ground.end, b.leg.ground.start + shift], sample(t, p) { return t < change ? a.leg.sample(t, p) : b.leg.sample(t - shift, p); }});
      continue;
    }
    const outside = m.direction === 'arrival' ? to >= days.length : from < 0;
    if (!outside || m.overflow) { m.visit = null; lone(l, days[day]); continue; }
    // Its other flight is on a day nobody asked for: it is parked to the edge of the compiled days.
    if (l.arrival) l.end = edge - day * DAY; else l.start = -day * DAY;
    l.parked = l.arrival ? [l.ground.end, l.end] : [l.start, l.ground.start];
    days[day].trips.push(Object.assign(l, {overnight: true, visit: id}));
  }
  for (const s of plans.standing ?? []) {
    const {row} = s, aircraftDescriptor = lookupAircraft(row.type, row.airline);
    const m = {resident: true, role: 'visit', title: null, type: row.type, typeStatus: 'Estimated', status: {type: 'Estimated', airline: 'Estimated'}, direction: null,
      airline: row.airline, airline_name: row.airline_name, flight_number: null, pair: null, stand: null, residentStand: s.stand, aircraftDescriptor,
      visit: {...s, partner: {flight_number: row.departure.flight_number}}};
    days[0].trips.push({...parkedTrip(m, s.stand, field, 0, edge), visit: s.id});
  }
}
