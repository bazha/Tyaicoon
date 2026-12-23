// SPDX-License-Identifier: GPL-3.0-or-later
// Overnight stays. A day's plan pairs an arrival with a departure within a turnaround. An aircraft that lands in the
// evening and leaves next morning belongs to two service days, so its two movements are joined here, from the plans of
// both days. No runway time, movement or same-day pair changes. A night spans noon to noon: the stands of a day's
// morning depend only on the night before it and those of its evening only on the night after it, so every day looks
// the same whichever day the clock started from.
import {fitsRoute, standConflict, standHolds, standOrder, turnBounds} from './flight-plan.js';
import {asOneType, bookings, couldBeOne, free, leg, settle} from './flight-stays.js';

const DAY = 86400, NOON = 43200;
// An assumed type may follow its partner's. Close to noon it may not: there the nights before and after could touch.
const NOON_MARGIN_S = 1800;

// Movements that a longer stay within the same day explains are no evidence of a night: a departure takes the aircraft that
// has waited longest. What is left are the arrivals that stay and the departures that need an aircraft from the day before.
function leftovers(plan, cfg) {
  const waiting = [], needs = [];
  for (const m of plan.movements) {
    if (!free(m)) continue;
    if (m.direction === 'arrival') { waiting.push(m); continue; }
    const i = waiting.findIndex(a => couldBeOne(a, m) && m.time - a.time >= turnBounds(a, cfg).min);
    if (i >= 0) waiting.splice(i, 1);
    else needs.push(m);
  }
  return {stays: waiting.filter(m => m.time >= NOON), needs: needs.filter(m => m.time < NOON)};
}

function nightStand(a, d, evening, morning, field, cfg) {
  const start = a.time, end = DAY + d.time;
  const tonight = bookings(evening, [a, d]), tomorrow = bookings(morning, [a, d]);
  const reach = {...cfg, unpairedSeconds: Infinity, fieldNodes: field.nodes};
  const fits = s => standHolds(s, a.type) && !tonight.some(b => standConflict({type: a.type, start, end}, s, b))
    && !tomorrow.some(b => standConflict({type: a.type, start: start - DAY, end: end - DAY}, s, b))
    && fitsRoute(s, leg(a), null, reach) && fitsRoute(s, leg(d), null, reach);
  // Where the arrival or the departure would stand anyway, else the planner's own order.
  const order = [a.stand, d.stand, ...standOrder(field.stands, a, d, cfg)].filter(Boolean);
  return order.find((s, i) => order.findIndex(other => other.id === s.id) === i && fits(s)) ?? null;
}

// Join the evening of one plan to the morning of the next. A day that loops is passed twice. Returns the joined pairs
// and records those without a stand as an issue of the evening's plan.
export function linkNights(evening, morning, field, cfg = {}) {
  const {stays} = leftovers(evening, cfg), {needs} = leftovers(morning, cfg);
  let open = [];
  // Partners of the same type first, then those where an assumed type can follow the other.
  for (const same of [true, false]) for (const a of stays) {
    if (open.some(pair => pair[0] === a)) continue;
    const i = needs.findIndex(d => (!same || a.type === d.type) && couldBeOne(a, d) && DAY + d.time - a.time >= turnBounds(a, cfg).min);
    if (i >= 0) open.push([a, needs.splice(i, 1)[0]]);
  }
  open.sort((p, q) => p[0].time - q[0].time);
  const nights = [];
  const blocked = new Map();
  // A joined night releases its two short bookings, which can make room for one that did not fit before.
  for (let progress = true; progress && open.length;) {
    progress = false;
    open = open.filter(([a, d]) => {
      const types = a.type !== d.type && (Math.abs(a.time - NOON) < NOON_MARGIN_S || Math.abs(d.time - NOON) < NOON_MARGIN_S) ? null
        : asOneType(a, d, evening, morning, field, cfg);
      blocked.set(a, !types);
      if (!types) return true;
      const one = {...a, ...types[0]}, other = {...d, ...types[1]};
      const without = (plan, ...rows) => ({...plan, movements: plan.movements.filter(m => !rows.includes(m))});
      const stand = nightStand(one, other, without(evening, a, d), without(morning, a, d), field, cfg);
      if (!stand) return true;
      join(a, d, types, stand, evening, morning);
      nights.push([a, d]);
      progress = true;
      return false;
    });
  }
  for (const [a, d] of open) evening.issues.push({kind: 'overnight unpaired', sourceIndex: a.sourceIndex, flightNumber: a.flight_number ?? null,
    reason: blocked.get(a) ? `The runway sequence holds the types of this flight and ${d.flight_number ?? 'the morning departure'} apart`
      : `No stand is free through the night until ${d.flight_number ?? 'the morning departure'}`});
  return nights;
}

function join(a, d, types, stand, evening, morning) {
  const brief = (m, date) => ({date, time: m.time, sourceIndex: m.sourceIndex, flight_number: m.flight_number ?? null,
    other_airport: m.other_airport, other_iata: m.other_iata ?? null, other_city: m.other_city, status: 'Estimated'});
  a.overnight = {role: 'arrival', partner: brief(d, morning.date)};
  d.overnight = {role: 'departure', partner: brief(a, evening.date)};
  settle(evening, a, types[0], stand, {start: a.time, end: DAY + d.time});
  settle(morning, d, types[1], stand, {start: a.time - DAY, end: d.time});
}

// Undo a night whose aircraft cannot taxi to or from its stand. Both keep the short bookings of a lone movement.
export function unlinkNight(a, d, unpairedSeconds = 900) {
  a.overnight = d.overnight = null;
  a.occupancy = {start: a.time, end: Math.min(DAY, a.time + unpairedSeconds)};
  d.occupancy = {start: Math.max(0, d.time - unpairedSeconds), end: d.time};
}

export function checkNights(nights, evening, morning, cfg = {}) {
  for (const [a, d] of nights) {
    const stay = DAY + d.time - a.time;
    if (a.direction !== 'arrival' || d.direction !== 'departure' || a.pair !== null || d.pair !== null || !couldBeOne(a, d) || a.type !== d.type
        || !a.stand || a.stand.id !== d.stand?.id || a.time < NOON || d.time >= NOON || stay < turnBounds(a, cfg).min
        || a.overnight?.partner.sourceIndex !== d.sourceIndex || d.overnight?.partner.sourceIndex !== a.sourceIndex)
      throw Error('Invalid overnight stay');
    for (const [plan, shift] of [[evening, 0], [morning, DAY]]) {
      const own = {type: a.type, start: a.time - shift, end: DAY + d.time - shift};
      if (bookings(plan, [a, d]).some(b => standConflict(own, a.stand, b))) throw Error('Overnight stand double booked');
    }
  }
  return true;
}
