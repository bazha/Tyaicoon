// SPDX-License-Identifier: GPL-3.0-or-later
// Aircraft that live at the airfield and are on no timetable: business jets and light aircraft on the small stands and
// one freighter on a remote stand. They are Synthetic, chosen once when the flight data is built (scripts/flight-day.mjs)
// from the stands no covered day uses, and they stay parked. The count depends on the airfield's stands and nothing else.
import {lookupAircraft} from './aircraft.js';
import {standConflict, standHolds} from './flight-plan.js';

const DAY = 86400, classes = 'ABCDEF';
export const RESIDENT_SHARE = 5, RESIDENT_MAX = 8;            // one for every five stands, never more than eight
export const residentCap = stands => Math.min(RESIDENT_MAX, Math.ceil(stands / RESIDENT_SHARE));
export const residentRoles = {business: ['C25C'], light: ['C172'], freighter: ['B738']};
const titles = {business: 'Business jet', light: 'Light aircraft', freighter: 'Freighter'};

function hash(text) {
  let h = 2166136261;
  for (const ch of text) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  return h;
}

// The stands a set of day plans books, one entry per stand and type: {stand, type}.
export function usedStands(plans, used = new Map()) {
  for (const plan of plans) for (const m of plan.movements)
    if (m.stand) used.set(m.stand.id + '/' + m.type, {stand: m.stand, type: m.type});
  return used;
}

export function chooseResidents(field, used) {
  const booked = [...used.values()].map(b => ({...b, start: 0, end: DAY}));
  const cap = residentCap(field.stands.length), chosen = [];
  const spare = field.stands.filter(s => Array.isArray(s.stop) && s.stop.every(Number.isFinite) && Number.isFinite(s.heading_deg)
    && s.heading_ok !== false && !s.bridge && /^[A-F]$/.test(s.size_class ?? ''))
    .sort((a, b) => classes.indexOf(a.size_class) - classes.indexOf(b.size_class)
      || hash(field.id + '/' + a.id) - hash(field.id + '/' + b.id) || String(a.id).localeCompare(String(b.id), 'en'));
  function park(role, stand) {
    const type = residentRoles[role][0], own = {type, start: 0, end: DAY};
    if (chosen.length >= cap || !standHolds(stand, type)
        || [...booked, ...chosen.map(c => ({stand: c.at, type: c.type, start: 0, end: DAY}))].some(b => standConflict(own, stand, b))) return false;
    chosen.push({role, type, at: stand});
    return true;
  }
  // The freighter first, where it does not cost the only place: it needs one of the few large stands.
  if (cap > 1) for (const stand of spare) if (park('freighter', stand)) break;
  // Business jets take up to half of the places, on the smallest stands that fit one. Light aircraft fill the light apron,
  // and jets whatever is left, so an airfield with only large stands still has residents.
  const jets = Math.ceil(cap / 2), count = role => chosen.filter(c => c.role === role).length;
  for (const stand of spare) if (count('business') < jets) park('business', stand);
  for (const stand of spare) if (stand.size_class === 'A') park('light', stand);
  for (const stand of spare) park('business', stand);
  return chosen.map(c => ({stand: c.at.id, role: c.role, type: c.type, status: 'Synthetic'}));
}

export function cleanResidents(rows, field) {
  if (rows == null) return [];
  if (!Array.isArray(rows) || rows.length > residentCap(field.stands.length)) throw Error('Invalid resident aircraft');
  const seen = new Set();
  return rows.map(row => {
    if (!Object.hasOwn(residentRoles, row?.role) || !residentRoles[row.role].includes(row.type) || row.status !== 'Synthetic'
        || seen.has(row.stand) || !field.stands.some(s => s.id === row.stand)) throw Error('Invalid resident aircraft');
    seen.add(row.stand);
    return {stand: row.stand, role: row.role, type: row.type, status: 'Synthetic'};
  });
}

// An aircraft that only stands, nose wheel at the stop.
export function parkedTrip(m, stand, field, start, end) {
  const {airframe} = m.aircraftDescriptor, heading = stand.heading_deg * Math.PI / 180, nose = (.5 - airframe.noseGear) * airframe.length;
  const x = stand.stop[0] - nose * Math.sin(heading), z = stand.stop[1] + nose * Math.cos(heading);
  const y = stand.elevation_m ?? field.terrainHeight?.(x, z) ?? field.elevation_m ?? 0;
  return {m, resident: true, start, end, parked: [start, end], sample(t, out) {
    Object.assign(out, {x, y, z, heading, ground: y, grade: 0, pitch: 0, bank: 0, speed: 0, gear: 1, phase: 'parked',
      beacon: false, nav: false, landing: false, strobe: false});
    return m;
  }};
}

// One parked trip per resident whose stand nothing books between midnight and midnight. `plans` are [plan, offset] pairs:
// a changed board can need the stand, and then the resident is away for that day.
export function residentTrips(rows, field, plans) {
  const booked = plans.flatMap(([plan, offset]) => plan.movements.filter(m => m.stand && m.occupancy)
    .map(m => ({stand: m.stand, type: m.type, start: Math.min(m.occupancy.start, m.stay?.start ?? Infinity) + offset, end: Math.max(m.occupancy.end, m.stay?.end ?? 0) + offset})));
  const trips = [];
  for (const row of cleanResidents(rows, field)) {
    const stand = field.stands.find(s => s.id === row.stand);
    if (booked.some(b => standConflict({type: row.type, start: 0, end: DAY}, stand, b))) continue;
    const aircraftDescriptor = lookupAircraft(row.type, null);
    // `stand` stays null: the turnaround equipment serves scheduled aircraft only. `residentStand` says where it is.
    const m = {resident: true, role: row.role, title: titles[row.role], type: row.type, typeStatus: 'Synthetic', status: {type: 'Synthetic'},
      direction: null, airline: null, airline_name: null, flight_number: null, pair: null, stand: null, residentStand: stand, aircraftDescriptor};
    trips.push(parkedTrip(m, stand, field, 0, DAY));
  }
  return trips;
}
