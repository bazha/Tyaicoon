// SPDX-License-Identifier: GPL-3.0-or-later
// The shared calendar of a city (scene `calendar`, harness/calendar.py): which installations stand, how they are lit,
// whether they are open and which shows run at an instant of the city clock. Pure: no three.js, no DOM, no timers.
//
// Everything is worked out from the instant alone, in the clock's own time zone, so playing, seeking, rewinding and
// opening a link at the same instant give the same state. The gates hold from one boundary to the next: the rules are
// evaluated once when an instant leaves the span worked out last, and read back until then.
//
// Order of precedence:
// 1. An entry that does not stand is dark, performs nothing and has no opening state: it is not there, which is not the same as
//    closed. That reaches no other entry.
// 2. `dates` replace the whole local day, an empty list being a day off: a full date (YYYY-MM-DD) wins over one of every year
//    (MM-DD). Then comes the first of the `periods` that contains the day, whose table replaces `weekly` as a whole.
// 3. A weekday that the table of the day does not list has unknown hours. An empty list is a confirmed closure.
// 4. An interval that runs past midnight belongs to the day it starts on, so the rule of that day decides it, and the
//    rule of the next day cannot cut it short.
//
// Daylight saving. A wall time means the first instant at which the clock of the city has reached it, in every zone:
// - a time skipped in spring is the instant of the change itself. What ends in the gap ends there, what starts in it starts
//   there, and an interval that lies wholly in the gap does not happen that day.
// - a time repeated in autumn is its first occurrence, so nothing opens or starts twice. An interval across the change is longer.
// - a local day begins by the same rule, also where the change skips midnight.
// Setting the clock by hand is another matter (civilInstant, start-time.js): it lands on a time the clock can show.
import {civilParts, validDate} from './start-time.js';

const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
// The keys of an entry that name the water of the scene which follows it: "all" or a list of ids (calendar-gates.js).
export const FOLLOWERS = ['fountains', 'boats'];
const FIELDS = ['stands', 'lit', 'open', 'performs'];   // of an entry, each naming a rule of the same kind
const MINUTE = 60000, DAY = 86400000, NOON = '12:00';

// `day` is YYYY-MM-DD. Both `from` and `to` belong to the window: MM-DD comes back every year and may cross New Year, a full
// date is one edition. A window from or to 02-29 begins on March 1 or ends on February 28 in a year without that day.
export function standsOn(day, {from, to}) {
  if (!day) return false;
  const shown = from.length === 5 ? day.slice(5) : day;
  return from <= to ? shown >= from && shown <= to : shown >= from || shown <= to;
}

const addDays = (day, n) => new Date(Date.parse(day) + n * DAY).toISOString().slice(0, 10);

// The intervals of a local day, or null when nobody knows them.
function hoursOn({weekly, dates, periods}, day) {
  const table = periods?.find(period => standsOn(day, period))?.weekly ?? weekly;
  return dates?.[day] ?? dates?.[day.slice(5)] ?? table?.[WEEKDAYS[new Date(day).getUTCDay()]] ?? null;
}

// The first instant at which the clock has reached a local time; 24:00 is the midnight that ends the day.
function wallInstant(day, time, formatter) {
  const wall = Date.parse(day) + (Number(time.slice(0, 2)) * 60 + Number(time.slice(3))) * MINUTE;
  const shown = t => {
    const local = civilParts(t, formatter);
    return Date.parse(local.date + 'T' + local.time + 'Z');
  };
  // No zone is a whole day from UTC, so these are the offsets on either side of a change nearby.
  const offset = t => shown(t) - t, before = wall - offset(wall - DAY), after = wall - offset(wall + DAY);
  // A repeated time fits both offsets, and the one before the change comes first.
  if (before === after || shown(before) === wall) return before;
  if (shown(after) === wall) return after;
  // Skipped: the change lies after `after` and not after `before`.
  let low = after / MINUTE, high = before / MINUTE;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (shown(middle * MINUTE) >= wall) high = middle; else low = middle;
  }
  return high * MINUTE;
}

// What the evaluator relies on in a rule. The build checks far more (harness/calendar.py); this keeps a malformed scene from
// failing later, in the middle of a paint.
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const isTime = value => typeof value === 'string' && TIME.test(value);
const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value);
const isInterval = row => Array.isArray(row) && row.length === 2 && isTime(row[0]) && (row[1] === '24:00' || isTime(row[1]));
const isMoment = value => typeof value === 'string' && validDate(value.slice(0, 10)) && value[10] === 'T' && isTime(value.slice(11));
const isEdge = value => validDate(value) || typeof value === 'string' && validDate('2028-' + value);   // a leap year: 02-29 is a day

const isStatus = value => value === undefined || typeof value === 'string';

function checkRule(rule, where) {
  const need = (valid, field) => { if (!valid) throw new Error(`City calendar: ${where} has no valid ${field}`); };
  // `of` names the show that the hours belong to.
  const needHours = (hours, of = '') => {
    need(isObject(hours), 'hours' + of);
    const needDays = (days, name) => {
      need(isObject(days), name + of);
      for (const [day, rows] of Object.entries(days)) need(Array.isArray(rows) && rows.every(isInterval), `${name}.${day}${of}`);
    };
    const {weekly, dates, periods} = hours;
    if (weekly !== undefined) needDays(weekly, 'hours.weekly');
    if (dates !== undefined) {
      needDays(dates, 'hours.dates');
      for (const day of Object.keys(dates)) need(isEdge(day), `hours.dates.${day}${of}`);
    }
    if (periods === undefined) return;
    need(Array.isArray(periods), 'hours.periods' + of);
    periods.forEach((period, i) => {
      const name = `hours.periods.${i}`;
      need(isObject(period), name + of);
      const {from, to} = period;
      need(isEdge(from), `${name}.from${of}`);
      // Only days of every year may cross New Year.
      need(isEdge(to) && to.length === from.length && (to.length === 5 || from <= to), `${name}.to${of}`);
      needDays(period.weekly, name + '.weekly');
    });
  };
  need(isStatus(rule.status), 'status');
  switch (rule.kind) {
    case 'stands':
      need(isEdge(rule.from), 'from');
      need(isEdge(rule.to) && rule.to.length === rule.from.length, 'to');
      break;
    case 'lit':
      need(rule.level === undefined || typeof rule.level === 'number' && rule.level >= 0 && rule.level <= 1, 'level');
      if (rule.hours !== undefined) needHours(rule.hours);
      else need(rule.follows === 'lamps', 'follows or hours');
      need(rule.until === undefined || rule.hours === undefined && isTime(rule.until), 'until');
      break;
    case 'open': needHours(rule.hours); break;
    default:
      need(Array.isArray(rule.shows), 'shows');
      for (const show of rule.shows) {
        need(isObject(show), 'shows');
        if (show.hours !== undefined) {
          need(show.start === undefined && show.end === undefined, `start and end or hours of show ${show.id}`);
          needHours(show.hours, ` of show ${show.id}`);
        } else for (const edge of ['start', 'end']) need(isMoment(show[edge]), `${edge} of show ${show.id}`);
      }
  }
}

// The light of an entry (`lighting` of its state) while the street lamps burn at `lamps`.
export const lightPower = (lighting, lamps) => lighting ? lighting.level * (lighting.followsLamps ? lamps : 1) : 0;

// `calendar`: the scene's block, may be absent. `decorations`: the manifest's groups {id, from, to}; one without an entry
// stands in its own days and follows the street lamps, and an entry without `stands` takes the days of its group. Throws when the
// calendar cannot be evaluated, so that nothing does later. `formatter`: the clock's (clockFormatter), which carries the time zone.
export function createCityCalendar({calendar = null, decorations = [], formatter}) {
  if (calendar && calendar.version !== 1) throw new Error('Unknown version of the city calendar');
  const entries = new Map(), byDecoration = new Map(), byFollower = new Map(), bySite = new Map(), dated = new Map();
  const windows = new Map(), groups = new Map(decorations.map(group => [group.id, group])), checked = new Set();
  const windowOf = ({from, to}) => {
    const key = from + '/' + to;
    if (!windows.has(key)) windows.set(key, {kind: 'stands', from, to});
    return windows.get(key);
  };

  for (const row of calendar?.entries ?? []) {
    const rules = {}, statuses = {};
    if (!isStatus(row.status)) throw new Error(`City calendar: ${row.id} has no valid status`);
    for (const field of FIELDS) {
      if (row[field] === undefined) continue;
      const rule = calendar.rules[row[field]];
      if (rule?.kind !== field) throw new Error(`City calendar: ${row.id}.${field} names no such rule: ${row[field]}`);
      if (!checked.has(rule)) checkRule(rule, `${row.id}.${field} (rule ${row[field]})`);
      checked.add(rule);
      rules[field] = rule;
      if (rule.status !== undefined) statuses[field] = rule.status;
    }
    if (!rules.stands && groups.has(row.decoration)) rules.stands = windowOf(groups.get(row.decoration));
    const entry = {id: row.id, site: row.site ?? null, decoration: row.decoration ?? null, status: row.status ?? null, statuses, rules};
    entries.set(entry.id, entry);
    if (entry.decoration !== null) byDecoration.set(entry.decoration, entry);
    for (const kind of FOLLOWERS) {
      const named = row[kind];
      if (named === undefined) continue;
      if (named !== 'all' && !(Array.isArray(named) && named.every(id => typeof id === 'string')))
        throw new Error(`City calendar: ${row.id} has no valid ${kind}`);
      if (!byFollower.has(kind)) byFollower.set(kind, new Map());
      for (const id of named === 'all' ? [null] : named) byFollower.get(kind).set(id, entry.id);
    }
  }
  for (const group of decorations) {
    if (byDecoration.has(group.id)) continue;
    const entry = {id: group.id, site: null, decoration: group.id, status: null, statuses: {}, rules: {stands: windowOf(group)}};
    byDecoration.set(group.id, entry);
    if (!entries.has(entry.id)) entries.set(entry.id, entry);
  }
  for (const entry of entries.values()) {
    if (entry.site === null) continue;
    if (!bySite.has(entry.site)) bySite.set(entry.site, []);
    bySite.get(entry.site).push(entry);
  }

  const instantOf = (day, time) => wallInstant(day, time, formatter);

  // Dated shows are few and fixed: their instants are worked out once.
  for (const {rules: {performs}} of entries.values()) for (const show of performs?.shows ?? []) {
    if (show.hours || dated.has(show)) continue;
    dated.set(show, [[show.start, show.end].map(wall => instantOf(wall.slice(0, 10), wall.slice(11)))]);
  }

  // When a rule or a recurring show is on, as [start, end) instants, for the local day shown and the day before, which may run past
  // midnight. Nothing of the day after begins before that day does, and the rules are worked out anew then.
  function spansOf(rule, today) {
    const days = [addDays(today, -1), today];
    if (rule.hours) return days.flatMap(day => (hoursOn(rule.hours, day) ?? []).map(([start, end]) =>
      [instantOf(day, start), instantOf(end > start ? day : addDays(day, 1), end)]));
    // An evening begins at noon; a cutoff before noon is after its midnight.
    if (rule.until) return days.map(day => [instantOf(day, NOON), instantOf(rule.until > NOON ? day : addDays(day, 1), rule.until)]);
    return [];
  }

  // The shows that run, each with the start of its interval. After a night that runs into the hours of a day with hours of its
  // own, both intervals hold: the later one counts, so that a show is listed once.
  const running = (shows, instant) => shows.flatMap(({id, spans}) => {
    const starts = spans.filter(([start, end]) => instant >= start && instant < end).map(([start]) => start);
    return starts.length ? [{id, start: Math.max(...starts)}] : [];
  });

  function stateOf(rule, today, instant, spans) {
    const on = spans.some(([start, end]) => instant >= start && instant < end);
    switch (rule.kind) {
      case 'stands': return standsOn(today, rule);
      case 'lit': return {level: on || !(rule.hours || rule.until) ? rule.level ?? 1 : 0, followsLamps: rule.follows === 'lamps'};
      default: return on ? 'open' : hoursOn(rule.hours, today) ? 'closed' : 'unknown';
    }
  }

  // The rules' states and the span [from, until) of instants they hold for.
  let from = Infinity, until = -Infinity;
  const states = new Map();
  function settle(instant) {
    if (instant >= from && instant < until) return;
    let today = civilParts(instant, formatter).date;
    until = instantOf(addDays(today, 1), '00:00');
    // The clock went back over midnight: the new day has begun all the same.
    if (until <= instant) until = instantOf(addDays(today = addDays(today, 1), 1), '00:00');
    states.clear();
    from = instant;
    const evaluate = rule => {
      if (states.has(rule)) return states.get(rule);
      const shows = rule.shows?.map(show => ({id: show.id, spans: dated.get(show) ?? spansOf(show, today)}));
      const spans = shows ? shows.flatMap(show => show.spans) : spansOf(rule, today);
      const state = shows ? running(shows, instant) : stateOf(rule, today, instant, spans);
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
      opening: present && rules.open ? states.get(rules.open) : null,
      performances: present && rules.performs
        ? states.get(rules.performs).map(show => ({id: show.id, elapsed: (instant - show.start) / 1000})) : [],
    };
  }

  return {
    // How many entries there are.
    size: entries.size,
    // The state of an entry at an instant: {id, present, lighting: {level, followsLamps} | null,
    // opening: 'open' | 'closed' | 'unknown' | null, performances: [{id, elapsed}]}, elapsed in seconds. Opening is null without a
    // rule for it and while the entry is away. Null for an unknown id.
    at: (id, instant) => entries.has(id) ? read(entries.get(id), instant) : null,
    // The states of all entries at a site, in the order of the calendar. Empty for an unknown site.
    atSite: (site, instant) => (bySite.get(site) ?? []).map(entry => read(entry, instant)),
    // The names of the sites.
    sites: () => [...bySite.keys()],
    // As `at`, for a group of decorations by the group's id.
    ofDecoration: (id, instant) => byDecoration.has(id) ? read(byDecoration.get(id), instant) : null,
    // The id of the entry that a thing of the scene follows (`kind` is one of FOLLOWERS), or null. An entry that names the thing
    // comes before one for "all".
    follows: (kind, id) => byFollower.get(kind)?.get(id) ?? byFollower.get(kind)?.get(null) ?? null,
    // The ids of the entries that things of this kind follow.
    followed: kind => [...new Set(byFollower.get(kind)?.values())],
    // Whether an entry has a rule for its shows, running or not.
    hasShows: id => Boolean(entries.get(id)?.rules.performs),
    // The lighting rule of a group, the same object for all groups that share it. Null when its light is just that of the street lamps.
    ownLight(id) {
      const lit = byDecoration.get(id)?.rules.lit;
      return !lit || lit.follows === 'lamps' && !lit.until && (lit.level ?? 1) === 1 ? null : lit;
    },
    // The first later instant at which anything but the elapsed time of a show may change; the next local day at the latest.
    nextChange(instant) {
      settle(instant);
      return until;
    },
    // Every entry at an instant, for the diagnostics. `status` and `statuses` tell how well the entry and each of its rules are
    // known, where the calendar says so; nothing here depends on them. `light` is its power while the street lamps burn at `lamps`.
    snapshot: (instant, lamps = 0) => [...entries.values()].map(entry => {
      const state = read(entry, instant);
      return {...state, site: entry.site, decoration: entry.decoration, status: entry.status, statuses: entry.statuses,
        light: lightPower(state.lighting, lamps)};
    }),
  };
}
