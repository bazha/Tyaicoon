// SPDX-License-Identifier: GPL-3.0-or-later
// Keep the object stable. Materials already in the scene share it with newly streamed tiles.
// `sunward` is where the noon sun stands: 1 for the south (z up), -1 for the north.
export const weather = {snow: 0, ice: 0, sunward: 1};
let requestRender;
// Whether the snow shown was reported by a host (setWeather) or comes from the calendar (setDefaultWeather).
let reported = false;
// The calendar's latest amount, shown again when a report ends (clearWeather), and the report's own details.
let calendar = 0, details = null, reportedSnow = 0;
// A setting made in the weather panel: {snow, season}, each null when not set. While either is set the map shows it
// (a chosen season shows the calendar's snow for that season), and live reports wait underneath until it ends.
let manual = {snow: null, season: null};
const manualOn = () => manual.snow !== null || manual.season !== null;
const listeners = new Set();
// Call `listener` after any change of what the weather shows or reports (the weather panel). Returns the unsubscriber.
export function onWeatherState(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
function changed() {
  for (const listener of listeners) listener();
}

// Shallow cover leaves open water. Derive ice once per change, including manual overrides.
export function iceCover(snow) {
  const t = Math.max(0, Math.min(1, (snow - 0.3) / 0.7));
  return t * t * (3 - 2 * t);
}

export function onWeatherChange(render) {
  requestRender = render;
}

function apply(snow) {
  if (!Number.isFinite(snow)) throw new TypeError('snow must be a finite number');
  const amount = Math.max(0, Math.min(1, snow));
  if (weather.snow === amount) return;
  weather.snow = amount;
  weather.ice = iceCover(amount);
  requestRender?.();
}

// What the map shows: a manual setting, else the report standing, else the calendar.
function show() {
  apply(manual.snow ?? (manualOn() || !reported ? calendar : reportedSnow));
  changed();
}

// A host's report. It stays until the next report, clearWeather or a season change, also when it equals the
// calendar's amount. `report` describes it, e.g. a live reading's station, time and source (snow-report.js).
export function setWeather({snow}, report = null) {
  if (!Number.isFinite(snow)) throw new TypeError('snow must be a finite number');
  reported = true;
  details = report;
  reportedSnow = snow;
  show();
}

// End a report and return to the calendar's amount for the day.
export function clearWeather() {
  reported = false;
  details = null;
  show();
}

// A manual setting from the weather panel: `snow` (0–1) pins the cover, `season` notes the season chosen (season.js
// shows it). Null clears either; setManualWeather(null) clears both and lets the live report or the calendar show.
export function setManualWeather(setting) {
  const snow = setting?.snow, season = setting?.season;
  if (snow != null && !Number.isFinite(snow)) throw new TypeError('snow must be a finite number');
  manual = {snow: snow == null ? null : Math.max(0, Math.min(1, snow)), season: season ?? null};
  show();
}
export const manualWeather = () => manualOn() ? {...manual} : null;

// What the map's snow comes from: 'manual', 'live' (a live report), 'report' (another host's report) or 'calendar'.
export function weatherMode() {
  if (manualOn()) return 'manual';
  if (!reported) return 'calendar';
  return details?.live === true ? 'live' : 'report';
}

// The live weather report's fields still valid (weather-report.js). Only its snow is drawn for now; the rest is there
// for the weather button and panel.
let live = null;
export function setLiveWeather(report) {
  live = report ?? null;
  changed();
}

// The live report as shown, or null without any live field. Its snow is always the snow on the map: the live reading
// standing (from the snow provider or the report, with its own source), and none while the calendar or a manual
// setting shows, so the map and the panel cannot disagree.
export function liveWeather() {
  const shown = !manualOn() && reported && details?.live === true && Number.isFinite(details.cover) ? details : null;
  const out = {version: live?.version ?? 1, sources: {...live?.sources}};
  for (const [name, field] of Object.entries(live ?? {})) {
    if (name !== 'version' && name !== 'sources' && name !== 'snow') out[name] = field;
  }
  // Sources left without a field (the report's own snow source) drop out.
  for (const key of Object.keys(out.sources)) {
    if (!Object.entries(out).some(([name, field]) => name !== 'sources' && field?.from === key)) delete out.sources[key];
  }
  if (shown) {
    let key = 'snow', n = 1;
    while (key in out.sources) key = `snow${n++}`;
    const source = {provider: shown.provider ?? 'unknown', modelled: shown.modelled === true, fields: ['snow']};
    for (const name of ['station', 'source', 'attribution']) if (typeof shown[name] === 'string') source[name] = shown[name];
    if (Number.isFinite(shown.lat) && Number.isFinite(shown.lon)) Object.assign(source, {lat: shown.lat, lon: shown.lon});
    out.sources[key] = source;
    out.snow = {depth: shown.depth ?? null, cover: shown.cover, state: shown.state ?? (shown.cover > 0 ? 'snow' : 'clear'),
      time: shown.time, from: key};
  }
  return Object.keys(out).length > 2 ? out : null;
}

// What the snow shown comes from: the details given with the report standing ({} without any), null for the calendar
// and for a manual setting.
export const weatherReport = () => reported && !manualOn() ? details ?? {} : null;

// The calendar's amount for the day, used while no report stands. `replaceReport` ends one: a new season does.
export function setDefaultWeather({snow}, {replaceReport = false} = {}) {
  calendar = snow;
  if (replaceReport) {
    reported = false;
    details = null;
  }
  show();
}
