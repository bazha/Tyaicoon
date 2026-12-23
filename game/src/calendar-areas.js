// SPDX-License-Identifier: GPL-3.0-or-later
// The calendars and decorations of a city joined from many districts (manifest `calendar_areas`: a small index with the
// box and the file of each district). A district's file is asked for only when the camera comes near its box, and only the
// districts in reach are evaluated, so a view costs the same however many districts the city has. What still grows with the city
// is the index and one distance per district each time the camera has moved MOVED_M.
//
// It reads like one city calendar (city-calendar.js). The ids of entries, shows and groups are `<area>/<local id>`, so two
// districts may use the same ones; the names of sites stay as they are. A scene of a single district carries its calendar and
// decorations inline: these are always in reach, keep their bare ids and give the results of createCityCalendar unchanged.
// No three.js and no DOM.
import {createCityCalendar} from './city-calendar.js';
import {WAITS_S, fetchNamed, pause, readWanted} from './named-fetch.js';

export const MOVED_M = 50;    // the camera has to move this far before the distances are worked out again
export const LEAVE = 1.25;    // what is in reach stays so up to this many times the reach
export const START_WAIT_S = 3;    // the scene does not wait longer than this for its first districts
// The file of a district in reach that has failed every time is asked for once more when the camera moves this long after.
export const ASK_AGAIN_S = WAITS_S.at(-1);

// A box in degrees as [x0, z0, x1, z1] of the scene.
export function groundBox([west, south, east, north], project) {
  const [xa, za] = project([west, south]), [xb, zb] = project([east, north]);
  return [Math.min(xa, xb), Math.min(za, zb), Math.max(xa, xb), Math.max(za, zb)];
}

// Metres from the eye to the nearest point of the box on the ground, the height of the camera included.
export function boxDistance([x0, z0, x1, z1], {x, y, z}) {
  return Math.hypot(Math.max(x0 - x, 0, x - x1), y, Math.max(z0 - z, 0, z - z1));
}

// Whether the camera has moved far enough since the last time this said so.
export function moveGate() {
  let last = null;
  return ({x, y, z}) => {
    if (last && Math.hypot(x - last.x, y - last.y, z - last.z) < MOVED_M) return false;
    last = {x, y, z};
    return true;
  };
}

// `areas`: the manifest's `calendar_areas`. `inline`: {calendar, decorations} of a scene of one district. `formatter`: the clock's.
// `project`: longitude and latitude to the scene's x and z, needed with `areas` only. `reach`: metres. `keep`: how many
// districts stay parsed, those in reach first. `onChange` hears that the districts in reach and loaded are others than before.
// `now`: milliseconds.
export function createCalendarAreas({areas = [], inline = null, baseUrl, formatter, project, reach = Infinity, keep = Infinity,
  load = fetchNamed, onChange = () => {}, wait = pause, now = () => performance.now()}) {
  // One district: its evaluator, the rows of its decorations and the way from its ids to those of the city and back.
  function contentOf({calendar = null, decorations = []}, area = null) {
    const make = block => createCityCalendar({calendar: block, decorations, formatter});
    let evaluator;
    try { evaluator = make(calendar); }
    catch (error) {
      console.warn(area === null ? 'City calendar unavailable' : `City calendar of ${area} unavailable`, error);
      evaluator = make(null);   // the decorations stand in their own days
    }
    if (area === null) return {evaluator, rows: decorations, state: state => state};
    const full = id => id === null ? null : area + '/' + id;
    return {evaluator, rows: decorations.map(row => ({...row, id: full(row.id), area})),
      state: state => state && {...state, id: full(state.id), ...('decoration' in state && {decoration: full(state.decoration), area}),
        performances: state.performances.map(show => ({...show, id: full(show.id)}))}};
  }

  const fixed = inline ? contentOf({calendar: inline.calendar ?? null, decorations: inline.decorations ?? []}) : null;
  const index = new Map(areas.map(area => [area.id, {id: area.id, file: area.file, box: groundBox(area.bbox, project), near: false, loading: false,
    askAt: 0}]));
  const parsed = new Map();    // area id -> content, the one used last at the end
  const pending = new Set();   // the first attempts under way: a file that is retried holds nobody up
  const moved = moveGate();
  let fetches = 0, disposed = false;
  // The districts that answer: the inline one, then those in reach and loaded in the order of the index.
  let active = fixed ? [[null, fixed]] : [];
  function refresh() {
    active = fixed ? [[null, fixed]] : [];
    for (const {id, near} of index.values()) if (near && parsed.has(id)) active.push([id, parsed.get(id)]);
  }

  function touch(id, content) {
    parsed.delete(id);
    parsed.set(id, content);
  }

  function evict() {
    for (const old of [...parsed.keys()]) {
      if (parsed.size <= keep) break;
      if (!index.get(old).near) parsed.delete(old);
    }
  }

  async function fetchArea(area) {
    area.loading = true;
    const again = area.askAt > 0;   // it has failed every time since it came into reach: one more try, not all of them
    let tried;
    const first = new Promise(resolve => { tried = resolve; });
    pending.add(first);
    first.then(() => pending.delete(first));
    let content = null;
    try {
      const file = await readWanted(new URL(area.file, new URL(baseUrl, globalThis.location?.href)), {wait, tried, waits: again ? [] : WAITS_S,
        load: (...request) => { fetches++; return load(...request); }, wanted: () => area.near});
      // Left while its file was on the way: it is asked for again if the camera comes back.
      if (file && area.near) {
        if (file.version !== 1) throw new Error('Unknown version of the calendar area');
        content = {...contentOf({calendar: file.calendar, decorations: file.decorations}, area.id), sources: file.sources ?? []};
      }
    } catch (error) {
      area.askAt = now() + 1000 * ASK_AGAIN_S;
      if (!again) console.warn(`Calendar area ${area.id} unavailable`, error);
    } finally {
      area.loading = false;
    }
    try {
      if (!content) return;
      touch(area.id, content);
      evict();
      refresh();
      onChange();
    } finally {
      tried();
    }
  }

  // The district of a city id and the id within it. A local id has no slash.
  function locate(id) {
    const cut = String(id).lastIndexOf('/');
    const own = fixed ? [fixed, id] : null;
    if (cut < 0) return own;
    const area = id.slice(0, cut), content = index.get(area)?.near ? parsed.get(area) : null;
    return content ? [content, id.slice(cut + 1)] : own;
  }
  const ask = (id, read) => {
    const found = locate(id);
    return found ? read(found[0], found[1]) : null;
  };

  return {
    // The camera's place in scene metres, on every frame.
    update(eye) {
      if (disposed || !index.size || !moved(eye)) return;
      let changed = false;
      for (const area of index.values()) {
        const near = boxDistance(area.box, eye) <= reach * (area.near ? LEAVE : 1);
        const turned = near !== area.near, known = parsed.has(area.id);
        area.near = near;
        if (turned) area.askAt = 0;
        if (turned && known) changed = true;
        if (near && !known && !area.loading && now() >= area.askAt) fetchArea(area);
      }
      if (!changed) return;
      // After all have come and gone, so that a district in reach is never put out for one that has just left.
      for (const [id, content] of [...parsed]) if (index.get(id).near) touch(id, content);
      evict();
      refresh();
      onChange();
    },
    // Resolves when every district in reach has been loaded, or has failed once and is being asked for again, and after `seconds` at
    // the latest: a request may never be answered. What comes later is heard of by `onChange` as ever.
    async settled(seconds = Infinity) {
      const all = async () => { while (pending.size) await Promise.all(pending); };
      await (seconds === Infinity || !pending.size ? all() : Promise.race([all(), wait(seconds)]));
    },
    // The decorations of the districts that answer: the manifest's rows with the ids of the city.
    groups: () => active.flatMap(([, {rows}]) => rows),
    // The sources that the files of these districts name, for the credits (map-credits.js). Those of the manifest are not among them.
    sources: () => active.flatMap(([, {sources = []}]) => sources),
    // Of the index: how many are in reach, loaded (in reach and read), kept (read, but out of reach) and loading; the files
    // asked for so far, and each loaded district with the number of its entries and groups.
    stats() {
      const loaded = active.filter(([id]) => id !== null), all = [...index.values()];
      return {index: index.size, inReach: all.filter(area => area.near).length, loaded: loaded.length, kept: parsed.size - loaded.length,
        loading: all.filter(area => area.loading).length, fetches,
        areas: loaded.map(([id, {evaluator, rows}]) => ({id, entries: evaluator.size, groups: rows.length}))};
    },
    dispose() {
      disposed = true;
      for (const area of index.values()) area.near = false;
      parsed.clear();
      refresh();
    },

    // The reading side of createCityCalendar. A district that is not loaded or not in reach has no entries: null, or an empty list.
    at: (id, instant) => ask(id, ({evaluator, state}, local) => state(evaluator.at(local, instant))),
    ofDecoration: (id, instant) => ask(id, ({evaluator, state}, local) => state(evaluator.ofDecoration(local, instant))),
    // What follows an entry (calendar-gates.js) is looked up in the inline calendar only: the water of a joined city does not follow
    // the calendars of its districts yet.
    follows: (kind, id) => fixed?.evaluator.follows(kind, id) ?? null,
    followed: kind => fixed?.evaluator.followed(kind) ?? [],
    hasShows: id => Boolean(fixed?.evaluator.hasShows(id)),
    ownLight: id => ask(id, ({evaluator}, local) => evaluator.ownLight(local)),
    // `area` names one district; without it the site is looked up in all that are loaded.
    atSite: (site, instant, area) => active.filter(([id]) => area === undefined || id === area)
      .flatMap(([, {evaluator, state}]) => evaluator.atSite(site, instant).map(state)),
    sites: () => [...new Set(active.flatMap(([, {evaluator}]) => evaluator.sites()))],
    // Infinity while no district is loaded.
    nextChange: instant => Math.min(...active.map(([, {evaluator}]) => evaluator.nextChange(instant))),
    // An entry of a district also has `area`.
    snapshot: (instant, lamps = 0) => active.flatMap(([, {evaluator, state}]) => evaluator.snapshot(instant, lamps).map(state)),
  };
}
