// SPDX-License-Identifier: GPL-3.0-or-later
// Aircraft that stay longer than a turnaround within one day, and those the timetable gives no partner. The day's plan
// (flight-plan.js) joins an arrival to a departure of the same carrier and type within a turnaround and gives every other
// movement a stand for a quarter of an hour. Here, on top of that plan and without moving any runway time or earlier pair:
//   - joinDay joins what is left: a turnaround whose types differ only because one of them is assumed, then stays of hours,
//     those of one type before those where an assumed type has to follow the other;
//   - spreadLone and parkLone keep an aircraft without a partner on its stand for as long as nothing else needs the stand.
// Everything here is Estimated. An Observed type never changes.
import {LONG_STAY_S, carrierOf, fitsRoute, retyped, sizeClass, standConflict, standHolds, standOrder, turnBounds} from './flight-plan.js';

const DAY = 86400, MINUTE = 60;
export const free = m => m.pair === null && carrierOf(m) && !m.unassigned_service && !m.overnight && !m.visit;
// A type that nobody reported: from the carrier's fleet, or a reported guess. A reported type drawn as another model is not one.
const assumed = m => !m.typeFallback && (m.typeStatus === 'Estimated' || m.typeStatus === 'missing');
const sameType = (a, d) => a.type === d.type && !(a.sourceType && d.sourceType && a.sourceType !== d.sourceType);
// A movement whose type says nothing: not reported, and its carrier has no known fleet. It can become any size. A guess from
// the fleet or in the source can only become another type of the same size.
const blank = m => assumed(m) && !m.sourceType && m.typeReason === 'default A320';
const follows = (m, from) => assumed(m) && (sizeClass(m.type) === sizeClass(from.type) || blank(m));
export const couldBeOne = (a, d) => carrierOf(a) === carrierOf(d)
  && (sameType(a, d) || !a.typeFallback && !d.typeFallback && (follows(a, d) || follows(d, a)));

// How two movements become one aircraft: [fields for the arrival, fields for the departure], empty where nothing changes;
// null when neither assumed type can give way. The departure gives way first, unless only the arrival's type is a pure guess.
export function asOneType(a, d, planA, planD, field, cfg) {
  if (sameType(a, d)) return [{}, {}];
  const take = (m, plan, from) => {
    if (!follows(m, from)) return null;
    const fields = retyped(plan, plan.movements.indexOf(m), from.type, field, cfg);
    return fields && {...fields, typeStatus: 'Estimated', status: {...m.status, type: 'Estimated'}, sourceType: null,
      typeReason: `Same aircraft as ${from.flight_number ?? 'its partner'}`, typeAdopted: {from: m.type, sourceIndex: from.sourceIndex}};
  };
  const departure = () => { const f = take(d, planD, a); return f && [{}, f]; }, arrival = () => { const f = take(a, planA, d); return f && [f, {}]; };
  return d.sourceType && !a.sourceType ? arrival() ?? departure() : departure() ?? arrival();
}

// The fields that give a movement a type settled elsewhere (flight-visits.js): {} when it has it, null when it cannot take it.
export function towards(m, plan, type, field, cfg) {
  if (m.type === type) return {};
  if (!follows(m, {type})) return null;
  const fields = retyped(plan, plan.movements.indexOf(m), type, field, cfg);
  return fields && {...fields, typeStatus: 'Estimated', status: {...m.status, type: 'Estimated'}, sourceType: null,
    typeReason: 'Same aircraft as its partner', typeAdopted: {from: m.type, sourceIndex: null}};
}

export const bookings = (plan, except) => plan.movements.filter(m => m.stand && m.occupancy && !except.includes(m))
  .map(m => ({stand: m.stand, type: m.type, ...m.occupancy}));
export const leg = m => ({...m, timing: {exitNode: m.exitNode}});

// Give a joined movement its stand and drop the issues that only its short, lone booking had.
export function settle(plan, m, fields, stand, occupancy) {
  Object.assign(m, fields, {stand, occupancy, standReason: null, turnaroundReason: undefined});
  plan.issues = plan.issues.filter(issue => issue.sourceIndex !== m.sourceIndex
    || !(['stand overflow', 'turnaround unpaired'].includes(issue.kind) || issue.kind === 'reduced-weight takeoff' && !m.takeoffSpeeds));
}

function dayStand(a, d, plan, field, cfg, long) {
  const taken = bookings(plan, [a, d]), own = {type: a.type, start: a.time, end: d.time};
  const wish = [a, d].map(m => m.standPreference ?? m.stand_preference).find(Boolean) ?? (long ? 'remote' : undefined);
  const order = standOrder(field.stands, {...a, standPreference: wish}, d, cfg);
  // The stands the two had are for the types they had: the final type decides again whether they are large enough.
  return (long ? order : [a.stand, d.stand, ...order]).find(s => s && standHolds(s, a.type) && !taken.some(b => standConflict(own, s, b))
    && fitsRoute(s, leg(a), leg(d), {...cfg, fieldNodes: field.nodes})) ?? null;
}

// Join the free movements of one day's plan: first an ordinary turnaround, then a stay of up to LONG_STAY_S.
export function joinDay(plan, field, cfg) {
  const rows = plan.movements;
  if (!rows.some(m => m.direction === 'arrival' && free(m))) return plan;
  const join = (a, d, long) => {
    const types = asOneType(a, d, plan, plan, field, cfg);
    if (!types) return false;
    const one = {...a, ...types[0]}, other = {...d, ...types[1]}, turn = d.time - a.time, {min, max} = turnBounds(one, cfg);
    if (turn < min || (long ? turn <= max : turn > max)) return false;
    // The two short bookings of the pair do not count against it, so the stand search leaves the original rows out.
    const rest = {...plan, movements: rows.filter(m => m !== a && m !== d)};
    const stand = dayStand(one, other, rest, field, cfg, long);
    if (!stand) return false;
    const occupancy = {start: a.time, end: d.time};
    settle(plan, a, {...types[0], pair: rows.indexOf(d), longStay: long}, stand, occupancy);
    settle(plan, d, {...types[1], pair: rows.indexOf(a), longStay: long}, stand, occupancy);
    return true;
  };
  for (const [long, exact] of [[false, false], [true, true], [true, false]]) {
    // A joined pair releases two short bookings, which can make room for one that did not fit before.
    for (let progress = true; progress;) {
      progress = false;
      for (const a of rows) {
        if (a.direction !== 'arrival' || !free(a)) continue;
        for (const d of rows) {
          if (d.direction !== 'departure' || !free(d) || d.time <= a.time || !couldBeOne(a, d) || exact && a.type !== d.type) continue;
          if (d.time - a.time > LONG_STAY_S) break;
          if (join(a, d, long)) { progress = true; break; }
        }
      }
    }
  }
  return plan;
}

// ---------------------------------------------------------------------------------------------- without a partner
export const READY_S = [45 * MINUTE, 60 * MINUTE];      // how long before its take-off a lone departure is on its stand
export const GROUND_S = [90 * MINUTE, 210 * MINUTE];    // the plausible ground time of a lone arrival
export const LONE_MAX_S = 12 * 3600, STAY_MAX_S = 48 * 3600;
function draw(m, [lo, hi]) {
  let h = 2166136261;
  for (const ch of `${m.flight_number ?? m.sourceIndex}/${m.scheduledMinute}/${m.direction}`) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  return lo + Math.round((hi - lo) * h / 4294967296);
}

// The day's plan puts movements that follow each other on the same good stand. Those without a partner get stands apart, so
// that one is not taken away for the next while others are empty. Their bookings stay short: a night may still have the stand.
export function spreadLone(plan, field, cfg) {
  const lone = plan.movements.filter(m => m.pair === null && m.stand && m.occupancy && !m.requestedStand), taken = bookings(plan, lone);
  const reach = {...cfg, unpairedSeconds: cfg.unpairedSeconds ?? 900, fieldNodes: field.nodes};
  for (const m of lone) {
    // An arrival would like the stand for as long as it may stay, else for its ground time.
    const wishes = m.direction === 'arrival' ? [LONE_MAX_S, draw(m, GROUND_S)].map(stay => ({start: m.time, end: m.time + stay}))
      : [{start: m.time - draw(m, READY_S), end: m.time}];
    const later = lone.slice(lone.indexOf(m) + 1).map(o => ({type: o.type, stand: o.stand, ...o.occupancy}));
    const clear = (s, span, list) => !list.some(b => standConflict({type: m.type, ...span}, s, b));
    const order = [m.stand, ...standOrder(field.stands, m, null, cfg)];
    let stand = null, wish = wishes.at(-1);
    for (const w of wishes) {
      stand = order.find(s => clear(s, w, taken) && clear(s, m.occupancy, later)
        && (s === m.stand || !cfg.residentStands?.includes(s.id) && fitsRoute(s, leg(m), null, reach)));
      if (stand) { wish = w; break; }
    }
    m.stand = stand ??= m.stand;
    // What this one would like to have counts for the next, and what it must have counts for all.
    taken.push({type: m.type, stand, ...wish}, {type: m.type, stand, ...m.occupancy});
  }
  return plan;
}

// `days` are consecutive {plan, trips}; `loops` when the one day follows itself. A lone departure can be on its stand from when
// the stand is free, at most LONE_MAX_S ahead: `trip.start`. The viewer brings it while nobody looks (flight-layer.js); until
// `trip.due`, up to an hour ahead, nothing is late. A lone arrival stays until its stand is needed: `trip.end`. From
// `trip.leaves` on, when its ground time is over, the viewer may take it away while nobody looks.
// Nights come first: this only takes time on a stand that no turnaround, night or other landing has. What a day shows does
// not depend on which days were compiled with it.
export function parkLone(days, loops = false) {
  const lone = days.map(({trips}) => trips.filter(t => t.m?.stand && t.m.occupancy && !t.m.overflow && t.parked && t.m.pair === null && !t.m.visit));
  // What holds a stand, on the clock of day i, as far as an arrival may stay. `soft` adds the longer times of the departures, once they are known.
  const around = (i, soft) => [-2, -1, 0, 1, 2].flatMap(by => {
    const j = loops ? i : i + by;
    return (days[j]?.plan.movements ?? []).filter(m => m.stand && m.occupancy).map(m => {
      const span = soft && m.stay ? m.stay : m.occupancy;
      return {m, by, stand: m.stand, type: m.type, start: span.start + by * DAY, end: span.end + by * DAY};
    });
  });
  const others = (list, m) => list.filter(b => !(b.m === m && b.by === 0) && standConflict({type: m.type, start: -Infinity, end: Infinity}, m.stand, b));
  lone.forEach((trips, i) => {
    const booked = around(i, false);
    for (const t of trips) {
      const {m} = t;
      if (m.direction !== 'departure') continue;
      const before = Math.max(-Infinity, ...others(booked, m).filter(b => b.start < m.occupancy.start).map(b => b.end));
      const start = Math.min(t.start, Math.max(before, m.time - LONE_MAX_S));
      t.due = Math.min(t.parked[1], Math.max(start, m.time - draw(m, READY_S)));
      t.start = start; t.parked = [start, t.parked[1]];
      m.stay = {start, end: m.occupancy.end, status: 'Estimated'};
    }
  });
  lone.forEach((trips, i) => {
    const booked = around(i, true);
    for (const t of trips) {
      const {m} = t;
      if (m.direction !== 'arrival') continue;
      const need = Math.min(m.time + STAY_MAX_S, ...others(booked, m).filter(b => b.end > m.occupancy.start && b.start > m.time).map(b => b.start));
      const end = Math.max(t.end, need);
      t.end = end; t.parked = [t.parked[0], end];
      t.leaves = Math.max(t.parked[0], Math.min(end, m.time + draw(m, GROUND_S)));
      m.stay = {start: m.occupancy.start, end, leaves: t.leaves, status: 'Estimated'};
    }
  });
}

// The viewer keeps a lone arrival that somebody watches (flight-layer.js): whatever was going to use its stand gets another one.
// `keep`: {watched: [{date, sourceIndex, flight_number, type, stand}], moves: Map, present}. `moves` remembers what was moved, so that
// a later plan of the same flights puts them on the same stands; `present` has the keys of the movements whose aircraft is
// in the scene now. An aircraft moves with both its flights, and only when it has not come
// yet: its booking starts after the kept aircraft landed and the next free stand is one it can use for all of its time.
export const movementKey = (date, m) => `${date}/${m.direction}/${m.flight_number ?? m.sourceIndex}/${m.scheduledMinute}`;
export function giveWay(plans, keep, field, cfg, loops = false) {
  if (!keep) return;
  const keyOf = (plan, r) => movementKey(plan.date, r);
  for (const plan of plans) for (const r of plan.movements) {
    const to = r.stand && keep.moves.get(keyOf(plan, r)), stand = to && field.stands.find(s => s.id === to);
    if (stand && standHolds(stand, r.type)) r.stand = stand;
  }
  for (const k of keep.watched) {
    // One that landed before these days is in no plan: only its stand is kept clear (compileService `carried`).
    const earlier = !loops && k.date < plans[0].date, day = earlier ? 0 : plans.findIndex(p => p.date === k.date);
    const m = earlier ? {type: k.type, time: -DAY, stand: null} : plans[day]?.movements.find(m => m.direction === 'arrival' && free(m)
      && (k.flight_number ? m.flight_number === k.flight_number : m.sourceIndex === k.sourceIndex));
    const stand = field.stands.find(s => s.id === k.stand);
    if (!m || !stand || m.type !== k.type) continue;
    if (m.stand?.id !== stand.id) m.stand = stand;
    const own = {type: m.type, start: m.time, end: earlier ? plans.length * DAY : m.time + STAY_MAX_S};
    const all = () => plans.flatMap((plan, i) => (loops ? [-1, 0, 1] : [i - day]).flatMap(by => plan.movements.filter(r => r.stand && r.occupancy)
      .map(r => ({r, plan, stand: r.stand, type: r.type, start: r.occupancy.start + by * DAY, end: r.occupancy.end + by * DAY}))));
    for (const b of all()) {
      if (b.r === m || keep.present.has(keyOf(b.plan, b.r)) || b.r.stand !== b.stand || b.start <= m.time || !standConflict(own, stand, b)) continue;
      const {r, plan} = b, night = r.overnight ?? r.visit;
      // The evening of the last day: whether it stays the night is only known with the day after, and then it is its turn.
      if (!loops && free(r) && r.direction === 'arrival' && plan === plans.at(-1)) continue;
      const other = r.pair !== null ? plan.movements[r.pair] : night && plans.flatMap(p => p.movements).find(o => o !== r && o.type === r.type && o.stand === r.stand
        && (o.overnight ?? o.visit)?.partner.sourceIndex === r.sourceIndex && night.partner.sourceIndex === o.sourceIndex);
      if (night && !other) continue;                 // its other flight is on a day that is not here
      const legs = other ? [r, other] : [r], rest = all().filter(o => !legs.includes(o.r) && o.r !== m);
      const reach = {...cfg, unpairedSeconds: Infinity, fieldNodes: field.nodes};
      // Not where another lone aircraft may be standing in view either, if there is a choice.
      const others = rest.filter(o => o.r.direction === 'arrival' && free(o.r)).map(o => ({...o, end: o.start + STAY_MAX_S}));
      const fits = standOrder(field.stands, r, other || null, cfg).filter(s => standHolds(s, r.type) && !cfg.residentStands?.includes(s.id)
        && !rest.some(o => standConflict({type: r.type, start: b.start, end: b.end}, s, o)) && !standConflict({type: r.type, start: b.start, end: b.end}, s, {...own, stand})
        && legs.every(l => fitsRoute(s, leg(l), null, reach)));
      const to = fits.find(s => !others.some(o => standConflict({type: r.type, start: b.start, end: b.end}, s, o))) ?? fits[0];
      if (to) for (const l of legs) {
        l.stand = to;
        keep.moves.set(keyOf(plans.find(p => p.movements.includes(l)), l), to.id);
      }
    }
  }
}
