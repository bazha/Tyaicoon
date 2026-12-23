// SPDX-License-Identifier: GPL-3.0-or-later
// The shared calendar of a city (scene `calendar`, harness/calendar.py): which installations stand, how they are lit,
// whether they are open and which shows run at an instant of the city clock. Pure: no three.js, no DOM, no timers.
//
// Everything is worked out from the instant alone, in the clock's own time zone, so playing, seeking, rewinding and
// opening a link at the same instant give the same state. The gates hold from one boundary to the next: the rules are
// evaluated once when an instant leaves the span worked out last, and read back until then.
//
// Order of precedence:
// 1. An entry that does not stand is dark, closed and performs nothing. That reaches no other entry.
// 2. `dates` replace the whole local day, an empty list being a day off. They win over `weekly`.
// 3. A weekday that is not listed has unknown hours. An empty list is a confirmed closure.
// 4. An interval that runs past midnight belongs to the day it starts on, so the rule of that day decides it, and the
//    rule of the next day cannot cut it short.
//
// Daylight saving. A wall time becomes an instant by civilInstant (start-time.js), exactly as when the clock is set to it:
// - a time that occurs twice in autumn is one instant, the later one east of Greenwich and in Europe/London, the earlier
//   one west of it. An interval across the change is an hour longer, and nothing opens or starts twice.
// - a time skipped in spring is moved by an hour: to the hour before the gap east of Greenwich and in Europe/London, to
//   the hour after it to the west. 03:30 in Vilnius is then the instant when the clock shows 02:30. An interval whose end
//   comes out at or before its start does not happen that day.
// - the days of `stands` turn when the date of the clock turns, also where the change skips midnight.
import {civilInstant, civilParts} from './start-time.js';

const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const FIELDS = ['stands', 'lit', 'open', 'performs'];   // of an entry, each naming a rule of the same kind
const MINUTE = 60000, NOON = '12:00';

// `day` is YYYY-MM-DD. Both `from` and `to` belong to the window: MM-DD comes back every year and may cross New Year, a full
// date is one edition. A window from or to 02-29 begins on March 1 or ends on February 28 in a year without that day.
export function standsOn(day, {from, to}) {
  if (!day) return false;
  const shown = from.length === 5 ? day.slice(5) : day;
  return from <= to ? shown >= from && shown <= to : shown >= from || shown <= to;
}

const addDays = (day, n) => new Date(Date.parse(day) + n * 86400000).toISOString().slice(0, 10);

// The intervals of a local day, or null when nobody knows them.
const hoursOn = ({weekly, dates}, day) => dates?.[day] ?? weekly?.[WEEKDAYS[new Date(day).getUTCDay()]] ?? null;

// The light of an entry (`lighting` of its state) while the street lamps burn at `lamps`.
export const lightPower = (lighting, lamps) => lighting ? lighting.level * (lighting.followsLamps ? lamps : 1) : 0;

// `calendar`: the scene's block, may be absent. `decorations`: the manifest's groups {id, from, to}; one without an entry
// stands in its own days and follows the street lamps. `formatter`: the clock's (clockFormatter), which carries the time zone.
export function createCityCalendar({calendar = null, decorations = [], formatter}) {
  if (calendar && calendar.version !== 1) throw new Error('Unknown version of the city calendar');
  const entries = new Map(), byDecoration = new Map(), shows = new Map();
  const windows = new Map();
  const windowOf = ({from, to}) => {
    const key = from + '/' + to;
    if (!windows.has(key)) windows.set(key, {kind: 'stands', from, to});
    return windows.get(key);
  };

  for (const row of calendar?.entries ?? []) {
    const rules = {};
    for (const field of FIELDS) {
      if (row[field] === undefined) continue;
      const rule = calendar.rules[row[field]];
      if (rule?.kind !== field) throw new Error(`City calendar: ${row.id}.${field} names no such rule: ${row[field]}`);
      rules[field] = rule;
    }
    const entry = {id: row.id, site: row.site ?? null, decoration: row.decoration ?? null, rules};
    entries.set(entry.id, entry);
    if (entry.decoration !== null) byDecoration.set(entry.decoration, entry);
  }
  for (const group of decorations) {
    if (byDecoration.has(group.id)) continue;
    const entry = {id: group.id, site: null, decoration: group.id, rules: {stands: windowOf(group)}};
    byDecoration.set(group.id, entry);
    if (!entries.has(entry.id)) entries.set(entry.id, entry);
  }
  // Dated shows are few and fixed: their instants are worked out once.
  for (const {rules: {performs}} of entries.values()) {
    if (!performs || shows.has(performs)) continue;
    const at = wall => civilInstant(wall.slice(0, 10), wall.slice(11), formatter);
    shows.set(performs, performs.shows.map(show => ({id: show.id, span: [at(show.start), at(show.end)]})));
  }

  // 24:00 is the midnight that ends the day.
  const wallInstant = (day, time) => time === '24:00' ? civilInstant(addDays(day, 1), '00:00', formatter) : civilInstant(day, time, formatter);

  // The first instant of a local date. Midnight itself can be skipped or repeated by the change of the clocks.
  function dayStart(day) {
    const midnight = civilInstant(day, '00:00', formatter), begun = t => civilParts(t, formatter).date >= day;
    if (begun(midnight) && !begun(midnight - MINUTE)) return midnight;
    let before = midnight / MINUTE - 180, after = midnight / MINUTE + 180;
    while (after - before > 1) {
      const middle = Math.floor((before + after) / 2);
      if (begun(middle * MINUTE)) after = middle; else before = middle;
    }
    return after * MINUTE;
  }

  // When a rule is on, as [start, end) instants around the local day shown: the day before for what runs past midnight,
  // the day after because the change of the clocks can bring its first minutes forward.
  function spansOf(rule, today) {
    if (rule.shows) return shows.get(rule).map(show => show.span);
    const days = [-1, 0, 1].map(n => addDays(today, n));
    if (rule.hours) return days.flatMap(day => (hoursOn(rule.hours, day) ?? []).map(([start, end]) =>
      [wallInstant(day, start), wallInstant(end > start ? day : addDays(day, 1), end)]));
    // An evening begins at noon; a cutoff before noon is after its midnight.
    if (rule.until) return days.map(day => [wallInstant(day, NOON), wallInstant(rule.until > NOON ? day : addDays(day, 1), rule.until)]);
    return [];
  }

  function stateOf(rule, today, instant, spans) {
    const on = spans.some(([start, end]) => instant >= start && instant < end);
    switch (rule.kind) {
      case 'stands': return standsOn(today, rule);
      case 'lit': return {level: on || !(rule.hours || rule.until) ? rule.level ?? 1 : 0, followsLamps: rule.follows === 'lamps'};
      case 'open': return on ? 'open' : hoursOn(rule.hours, today) ? 'closed' : 'unknown';
      default: return shows.get(rule).filter(({span: [start, end]}) => instant >= start && instant < end);
    }
  }

  // The rules' states and the span [from, until) of instants they hold for.
  let from = Infinity, until = -Infinity;
  const states = new Map();
  function settle(instant) {
    if (instant >= from && instant < until) return;
    const today = civilParts(instant, formatter).date;
    states.clear();
    from = instant;
    until = dayStart(addDays(today, 1));
    const evaluate = rule => {
      if (states.has(rule)) return states.get(rule);
      const spans = spansOf(rule, today), state = stateOf(rule, today, instant, spans);
      states.set(rule, state);
      for (const span of spans) for (const edge of span) if (edge > instant && edge < until) until = edge;
      return state;
    };
    for (const {rules} of entries.values()) {
      // Nothing about an absent entry can change before the next local day.
      if (rules.stands && !evaluate(rules.stands)) continue;
      for (const rule of Object.values(rules)) evaluate(rule);
    }
    // A group whose id is also the id of another entry is not among the entries.
    for (const {rules} of byDecoration.values()) if (rules.stands) evaluate(rules.stands);
  }

  function read({id, decoration, rules}, instant) {
    settle(instant);
    const present = !rules.stands || states.get(rules.stands);
    const lit = present && rules.lit ? states.get(rules.lit) : null;
    return {
      id, present,
      // `level` is 0 when switched off; null for an entry that says nothing about its light.
      lighting: rules.lit || decoration !== null
        ? {level: !present ? 0 : lit ? lit.level : 1, followsLamps: rules.lit ? rules.lit.follows === 'lamps' : true} : null,
      opening: !rules.open ? null : present ? states.get(rules.open) : 'closed',
      performances: present && rules.performs
        ? states.get(rules.performs).map(show => ({id: show.id, elapsed: (instant - show.span[0]) / 1000})) : [],
    };
  }

  return {
    // The state of an entry at an instant: {id, present, lighting: {level, followsLamps} | null,
    // opening: 'open' | 'closed' | 'unknown' | null, performances: [{id, elapsed}]}, elapsed in seconds. Null for an unknown id.
    at: (id, instant) => entries.has(id) ? read(entries.get(id), instant) : null,
    // The same for a group of decorations, by the group's id.
    ofDecoration: (id, instant) => byDecoration.has(id) ? read(byDecoration.get(id), instant) : null,
    // Whether a group has a light of its own, not just that of the street lamps.
    ownLight(id) {
      const lit = byDecoration.get(id)?.rules.lit;
      return Boolean(lit) && !(lit.follows === 'lamps' && !lit.until && (lit.level ?? 1) === 1);
    },
    // The first later instant at which anything but the elapsed time of a show may change; the next local day at the latest.
    nextChange(instant) {
      settle(instant);
      return until;
    },
    // Every entry at an instant, for the diagnostics. `light` is its power while the street lamps burn at `lamps`.
    snapshot: (instant, lamps = 0) => [...entries.values()].map(entry => {
      const state = read(entry, instant);
      return {...state, site: entry.site, decoration: entry.decoration, light: lightPower(state.lighting, lamps)};
    }),
  };
}
