// SPDX-License-Identifier: GPL-3.0-or-later
// What the weather button and panel show (weather-panel.js), worked out without a page: the icon, the temperature,
// the mode (live, calendar or manual), the rows a report gives and the sources with their age. Fields a report does
// not give are left out, never shown as zero.
import {modelled, weatherNow} from '../weather-report.js';
import {say} from './weather-text.js';

// Line icons in the HUD's style (24 × 24, stroked, see hud.css). Night swaps the sun for the moon.
const CLOUD = 'M7 17.5h10a3.6 3.6 0 0 0 .4-7.2A5.2 5.2 0 0 0 7.5 9.6 4 4 0 0 0 7 17.5z';
const SMALL_CLOUD = 'M8.5 19h8.5a3 3 0 0 0 .3-6 4.3 4.3 0 0 0-8.3-.6A3.3 3.3 0 0 0 8.5 19z';
const SUN = '<circle cx="12" cy="12" r="4"/><path d="M12 3v2.2M12 18.8V21M3 12h2.2M18.8 12H21M5.6 5.6l1.6 1.6M16.8 16.8l1.6 1.6M5.6 18.4l1.6-1.6M16.8 7.2l1.6-1.6"/>';
const MOON = '<path d="M19 14.5A7.5 7.5 0 0 1 9.5 5a7.5 7.5 0 1 0 9.5 9.5z"/>';
const UPPER = 'M7 14.5h10a3.6 3.6 0 0 0 .4-7.2A5.2 5.2 0 0 0 7.5 6.6 4 4 0 0 0 7 14.5z';
const ICONS = {
  clear: {day: SUN, night: MOON},
  'partly-cloudy': {
    day: '<circle cx="9" cy="9" r="3.2"/><path d="M9 3.2v1.4M3.2 9h1.4M4.9 4.9l1 1M13.1 4.9l-1 1"/>' + `<path d="${SMALL_CLOUD}"/>`,
    night: '<path d="M13.5 9.2A5 5 0 0 1 6.8 3.5a5 5 0 1 0 6.7 5.7z"/>' + `<path d="${SMALL_CLOUD}"/>`,
  },
  cloudy: `<path d="${CLOUD}"/>`,
  fog: '<path d="M4 8h16M6 12h12M4 16h16M8 20h8"/>',
  drizzle: `<path d="${UPPER}"/><path d="M8.5 18v.01M12 19.5v.01M15.5 18v.01"/>`,
  rain: `<path d="${UPPER}"/><path d="m9 17-1 3M13 17l-1 3M17 17l-1 3"/>`,
  sleet: `<path d="${UPPER}"/><path d="m9 17-1 3M16 18.5v.01M12.5 17.5l1.6 1.6m0-1.6-1.6 1.6"/>`,
  snow: `<path d="${UPPER}"/><path d="M8.2 17.5l1.6 1.6m0-1.6-1.6 1.6M14.2 17.5l1.6 1.6m0-1.6-1.6 1.6"/>`,
  hail: `<path d="${UPPER}"/><circle cx="9" cy="18.5" r="1"/><circle cx="15" cy="18.5" r="1"/>`,
  thunderstorm: `<path d="${UPPER}"/><path d="m12.5 15.5-2 3.5h3l-2 3.5"/>`,
  unknown: `<path d="${CLOUD}"/><path d="M10 13h4"/>`,
};

export function iconSvg(name, night = false) {
  const icon = ICONS[name] ?? ICONS.unknown;
  const body = typeof icon === 'string' ? icon : night ? icon.night : icon.day;
  return `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${body}</svg>`;
}

const MINUS = '\u2212';
const signed = text => text.replace(/^-/, MINUS);
const roundTemperature = value => signed(`${Math.round(value) === 0 ? 0 : Math.round(value)}°`);
const exactTemperature = value => signed(`${(Math.round(value * 10) / 10).toLocaleString('en-GB', {maximumFractionDigits: 1})} °C`);

export function age(seconds) {
  if (!(seconds >= 0) || seconds < 90) return say('justNow');
  if (seconds < 3600) return say('minutesAgo', {n: Math.round(seconds / 60)});
  if (seconds < 48 * 3600) return say('hoursAgo', {n: Math.round(seconds / 3600)});
  return say('daysAgo', {n: Math.round(seconds / 86400)});
}

// The icon for a report: its conditions word, else its cloud cover, else unknown.
export function iconOf(report) {
  return weatherNow(report)?.word ?? 'unknown';
}

// The conditions row: the word (the exact kind where it is freezing), its details and the field that decided.
function conditionsText(report) {
  const now = weatherNow(report);
  if (!now) return null;
  const name = now.falling && now.type?.startsWith('freezing') ? say(now.type) : say(now.word);
  const detail = [];
  if (now.falling && (now.intensity === 'light' || now.intensity === 'heavy')) detail.push(say(now.intensity));
  if (now.falling && now.shower) detail.push(say('showers'));
  return {name, detail: detail.join(', '), field: now.field};
}

function snowText(snow) {
  if (!snow) return null;
  if (snow.state === 'clear' || snow.cover === 0) return say('noSnow');
  if (Number.isFinite(snow.depth) && snow.depth > 0) {
    return say('snowDepth', {depth: (Math.round(snow.depth * 10) / 10).toLocaleString('en-GB')});
  }
  return say('snowCover', {percent: Math.round(snow.cover * 100)});
}

// What the button and the panel show, from the live report (weather.js liveWeather(): its snow is the map's), the
// map's mode (weatherMode()), the manual setting, whether the view is pinned to the calendar, the time (Unix seconds),
// whether it is night and the map's snow cover (0–1).
export function weatherView({live, mode, manual = null, pinned = false, now, night = false, snow = 0}) {
  const known = fieldsOf(live).length > 0;
  const conditions = conditionsText(live);
  const temperature = live?.temperature?.value;
  const icon = iconOf(live);
  const view = {
    icon, night,
    temperature: Number.isFinite(temperature) ? roundTemperature(temperature) : null,
    manual: mode === 'manual',
    rows: [], sources: [],
    backLabel: say(pinned ? 'useCalendar' : 'useLive'),
    snow: Math.round(snow * 100),
    season: manual?.season ?? null,
  };
  if (mode === 'manual') Object.assign(view, {mode: say('modeManual'), why: say('whyManual')});
  else if (known) Object.assign(view, {mode: say('modeLive'), why: mode === 'calendar' ? say('whySnowCalendar') : null});
  else if (mode === 'report') Object.assign(view, {mode: say('modeReport'), why: null});
  else Object.assign(view, {mode: say('modeCalendar'), why: say(pinned ? 'whyPinned' : 'whyNoReport')});

  // The label follows the panel's mode and the same word as the icon and the row.
  const word = conditions?.name ?? null;
  if (mode === 'manual') view.label = say('buttonManual');
  else if (!known) view.label = say(mode === 'report' ? 'buttonReport' : 'buttonCalendar');
  else if (word && view.temperature) view.label = say('buttonLive', {conditions: word, temperature: exactTemperature(temperature)});
  else if (word) view.label = say('buttonLiveNoTemperature', {conditions: word});
  else if (view.temperature) view.label = say('buttonTemperature', {temperature: exactTemperature(temperature)});
  else view.label = say('buttonLiveOnly');

  // Rows by source; sources that are the same station or provider (the map's snow reading and the report can be one
  // source under two keys) are listed once, with the age of their newest field. A row older than its source's newest
  // field says its own age (a daily snow reading beside hourly weather).
  const rowField = [];
  if (conditions) {
    view.rows.push({label: say('now'), value: conditions.name, detail: conditions.detail});
    rowField.push(conditions.field);
  }
  if (Number.isFinite(temperature)) {
    view.rows.push({label: say('temperature'), value: exactTemperature(temperature)});
    rowField.push('temperature');
  }
  if (Number.isFinite(live?.wind?.speed)) {
    const {speed, direction} = live.wind;
    const bearing = speed > 0 && Number.isFinite(direction)
      ? say('compass').split(' ')[Math.round(direction / 22.5) % 16] : null;
    view.rows.push({label: say('wind'), value: say(bearing ? 'windFrom' : 'windSpeed', {speed, bearing})});
    rowField.push('wind');
  }
  if (Number.isFinite(live?.visibility?.value)) {
    const value = live.visibility.value.toLocaleString('en-GB');
    view.rows.push({label: say('visibility'), value: say('metres', {value})});
    rowField.push('visibility');
  }
  const ground = snowText(live?.snow);
  if (ground) {
    view.rows.push({label: say('groundSnow'), value: ground});
    rowField.push('snow');
  }
  const groups = [];
  rowField.forEach((name, index) => {
    const source = live.sources?.[live[name].from] ?? {};
    const entry = {name: source.station ?? source.provider ?? live[name].from,
      kind: say(modelled(live, name) ? 'modelled' : 'observed'), attribution: source.attribution ?? '', url: source.source ?? ''};
    const id = JSON.stringify(entry);
    let group = groups.find(item => item.id === id);
    if (!group) groups.push(group = {id, ...entry, times: []});
    group.times.push(live[name].time);
    view.rows[index].group = group;
    view.rows[index].time = live[name].time;
  });
  for (const group of groups) {
    group.newest = Math.max(...group.times);
    view.sources.push({name: group.name, kind: group.kind, age: age(now - group.newest), attribution: group.attribution,
      url: group.url});
  }
  for (const row of view.rows) {
    const shown = age(now - row.time);
    if (shown !== age(now - row.group.newest)) row.age = shown;
    if (groups.length > 1) row.mark = groups.indexOf(row.group) + 1;
    delete row.group;
    delete row.time;
  }
  if (groups.length > 1) view.sources.forEach((source, index) => { source.mark = index + 1; });
  return view;
}

export const fieldsOf = report => report ? Object.keys(report).filter(name => name !== 'version' && name !== 'sources') : [];

