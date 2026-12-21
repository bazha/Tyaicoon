// SPDX-License-Identifier: GPL-3.0-or-later
// Snow on the ground for the browser, read on the edge from SYNOP reports (docs/WEATHER.md).
// Synoptic stations report lying snow in section 3 of their SYNOP: group 4E'sss gives the state of the snow cover
// (E') and its depth (sss, cm); group 3Ejjj with a state of the ground E means ground without snow or measurable ice.
// The default feed is Deutscher Wetterdienst's open data server, which republishes the SYNOP bulletins of the WMO
// Global Telecommunication System as plain text, a file every few minutes, for about a day:
// https://opendata.dwd.de/weather/weather_reports/synoptic/international/ (gda01-synop-YYYYMMDDHHMM.txt).
// Source: Deutscher Wetterdienst, CC BY 4.0 (https://www.dwd.de/EN/service/legal_notice/legal_notice_node.html).
//
// Use it as a Worker (wrangler deploy deploy/live-snow.js) or as a Pages Function, like deploy/live-vehicles.js.
// The viewer sends the city's stations and validity window: GET ?stations=12295,12195&hours=24. The stations are
// tried in that order; the first with a report about snow inside the window gives the reading, and a fresh explicit
// zero (3Ejjj) clears the snow and ends the search like any other reading. A station whose reports are missing, too
// old or silent about snow (neither group, or 4E'sss with a depth that could not be measured) is passed over.
// Without a reading the answer has `reading: null` and the viewer keeps the calendar.
// Settings (wrangler vars, all optional): FEED (directory of the text bulletins, default DWD's), ATTRIBUTION (default
// DWD's line), CACHE (seconds, default 1800), ORIGINS (comma-separated allowed origins, or *), STATIONS and HOURS (used
// when the request names none), TERMS (UTC hours whose bulletins are read, default 0,6,12,18: the main synoptic hours,
// when European stations report snow depth), SLOT (minutes after each term whose files are read, default 60),
// MAX_FILES (bulletin files read per answer, default 40; a Cloudflare Worker on the free plan may make 50 requests).
// Output: {version:1,time,source,attribution,hours,stations:[{station,status,time?}],reading,files,complete}, where
// reading is null or {station,time,depth,cover,state,group,source,attribution}; times in Unix seconds, depth in cm
// (null when only the cover is known), cover the share of the ground covered (0-1), state "snow" or "clear", group
// the SYNOP group read. A station's status is "snow", "clear", "silent" (reports, none about snow), "stale" (only
// reports older than the window) or "missing" (none in the files read).

import {coverOfDepth} from '../game/src/snow-depth.js';

export const FEED = 'https://opendata.dwd.de/weather/weather_reports/synoptic/international/';
export const ATTRIBUTION = 'Snow cover: Deutscher Wetterdienst (DWD), SYNOP reports, CC BY 4.0';

// The share of ground covered, from the state of the ground with snow (WMO code table 0975): 1 and 5 less than half,
// 2 and 6 at least half but not all, 3, 4 and 7-9 all of it. 0 (mostly ice) and "/" leave the cover to the depth
// (coverOfDepth, game/src/snow-depth.js).
const COVER = {1: 0.25, 2: 0.75, 3: 1, 4: 1, 5: 0.25, 6: 0.75, 7: 1, 8: 1, 9: 1};

// One group of section 3 -> {depth, cover, state, group}, or null when it says nothing about the snow on the ground.
// Depth (code table 3889): 001-996 cm, 997 less than 0.5 cm, 998 cover not continuous, 999 measurement impossible.
// A depth whose cover comes out as 0 (less than 0.5 cm without a state) is a clear reading.
export function snowGroup(group) {
  if (!/^[34][0-9/]{4}$/.test(group)) return null;
  const state = group[1];
  if (group[0] === '3') return /\d/.test(state) ? {depth: 0, cover: 0, state: 'clear', group} : null;
  const code = /^\d{3}$/.test(group.slice(2)) ? Number(group.slice(2)) : null;
  let depth = null, cover = COVER[state] ?? null;
  if (code >= 1 && code <= 996) depth = code;
  else if (code === 997) depth = 0;
  else if (code === 998) cover ??= 0.5;
  if (depth !== null) cover ??= coverOfDepth(depth);
  return cover === null ? null : {depth, cover, state: cover > 0 ? 'snow' : 'clear', group};
}

// The snow said by one report (its groups after the station number), or null. Section 3 follows "333" and keeps its
// groups in ascending order: 3Ejjj and 4E'sss come before the 5 groups, whose radiation groups also begin with 3 and 4.
export function reportSnow(groups) {
  const start = groups.indexOf('333');
  if (start < 0) return null;
  let clear = null;
  for (const group of groups.slice(start + 1)) {
    if (group === '444' || group === '555' || /^[5-9]/.test(group)) break;
    const said = snowGroup(group);
    if (said?.state === 'snow') return said;
    clear ??= said;
  }
  return clear;
}

// The observation time of AAXX YYGGi: day YY (plus 50 where the wind is in knots) and hour GG of the month of the
// file, or of the month before when that would put it after the file.
function observed(yygg, received) {
  let day = Number(yygg.slice(0, 2));
  const hour = Number(yygg.slice(2, 4));
  if (day > 50) day -= 50;
  if (!(day >= 1 && day <= 31 && hour <= 23)) return null;
  const file = new Date(received * 1000);
  for (const back of [0, 1]) {
    const time = Date.UTC(file.getUTCFullYear(), file.getUTCMonth() - back, day, hour) / 1000;
    if (new Date(time * 1000).getUTCDate() === day && time <= received + 3 * 3600) return time;
  }
  return null;
}

// A text file of SYNOP bulletins -> [{station, time, snow, received, source}] for the AAXX (land station) reports.
// `received` is the file's time in Unix seconds; a later file carries corrections of the same observation.
export function parseBulletins(text, received, source = '') {
  const reports = [];
  // A bulletin starts with its abbreviated heading, e.g. "SMPL01 SOWR 210600" (with RRx, CCx or AAx after it).
  for (const bulletin of text.replace(/\r/g, '').split(/\n(?=[A-Z]{4}\d\d [A-Z]{4} \d{6})/)) {
    const words = bulletin.split(/\s+/);
    const at = words.indexOf('AAXX');
    if (at < 0 || !/^\d{4}[0-9/]$/.test(words[at + 1] ?? '')) continue;
    const time = observed(words[at + 1], received);
    if (time === null) continue;
    for (const part of words.slice(at + 2).join(' ').split('=')) {
      const groups = part.trim().split(' ');
      // The last part holds what follows the bulletin (the next file entry's length and number): no 5-digit station.
      if (!/^\d{5}$/.test(groups[0]) || groups[1] === 'NIL' || groups.length < 3) continue;
      reports.push({station: groups[0], time, snow: reportSnow(groups.slice(1)), received, source});
    }
  }
  return reports;
}

// The reading for an ordered list of stations, from reports that may come from several files. A station's reports of
// one observation time are first resolved to the one received last, as a correction (CCx, RRx in a later file)
// replaces the report it corrects, also when it withdraws what that report said about snow. Then the station's newest
// observation that still says something about snow within the window counts.
export function chooseReading(reports, stations, {now, hours}) {
  const since = now - hours * 3600;
  const statuses = [];
  let reading = null;
  for (const station of stations) {
    const own = reports.filter(r => r.station === station);
    const latest = new Map();
    for (const r of own) {
      if (!(r.time > since && r.time <= now + 3600)) continue;
      if (!latest.has(r.time) || r.received >= latest.get(r.time).received) latest.set(r.time, r);
    }
    const fresh = [...latest.values()];
    const told = fresh.filter(r => r.snow).sort((a, b) => b.time - a.time)[0];
    if (told) {
      statuses.push({station, status: told.snow.state, time: told.time});
      reading ??= {station, time: told.time, ...told.snow, source: told.source};
    } else {
      statuses.push({station, status: fresh.length ? 'silent' : own.length ? 'stale' : 'missing'});
    }
  }
  return {stations: statuses, reading};
}

// The bulletin files of the directory listing, newest first: those received in the window, in a slot of each term
// (from ten minutes before the hour, as some stations send early, to `slot` minutes after it).
export function bulletinFiles(listing, {now, hours, terms, slot}) {
  const names = new Set(listing.match(/gda01-synop-\d{12}\.txt/g) ?? []);
  return [...names].map(name => {
    const d = name.slice(12, 24);
    const time = Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8), +d.slice(8, 10), +d.slice(10, 12)) / 1000;
    return {name, time};
  }).filter(({time}) => {
    if (!(time > now - hours * 3600 && time <= now + 600)) return false;
    const minute = Math.floor(time / 60) % 1440;
    return terms.some(term => (minute - term * 60 + 1440 + 10) % 1440 < slot + 10);
  }).sort((a, b) => b.time - a.time);
}

// The order in which files are read: those of the first `early` minutes after each term (where most reports of the
// term arrive) newest first, then the rest of the slots newest first. So a station that reports once a day still has
// its report read within the budget when that report is nearly a whole window old.
export function readingOrder(files, {terms = [0, 6, 12, 18], early = 20} = {}) {
  const first = ({time}) => terms.some(term => (Math.floor(time / 60) % 1440 - term * 60 + 1440) % 1440 <= early);
  return [...files.filter(first), ...files.filter(file => !first(file))];
}

// Read the files until the first station's newest report about snow is known (a file older than it cannot hold a
// newer observation and is passed over), or every file has been read, or `maxFiles` were read (complete: false).
// `get(url)` returns the text of a URL.
export async function readSynop({stations, hours, now, get, feed = FEED, terms = [0, 6, 12, 18], slot = 60, maxFiles = 40,
  early = 20}) {
  const files = readingOrder(bulletinFiles(await get(feed), {now, hours, terms, slot}), {terms, early});
  const reports = [];
  let read = 0, complete = true;
  for (const file of files) {
    const first = chooseReading(reports, stations.slice(0, 1), {now, hours}).reading;
    if (first && first.time >= file.time) continue;
    if (read >= maxFiles) {
      complete = false;
      break;
    }
    const url = new URL(file.name, feed).href;
    reports.push(...parseBulletins(await get(url), file.time, url).filter(r => stations.includes(r.station)));
    read++;
  }
  return {...chooseReading(reports, stations, {now, hours}), files: read, complete};
}

// ?stations=12295,12195&hours=24 (or STATIONS and HOURS): up to eight WMO station numbers, a window of 1-72 hours.
export function request(url, env = {}) {
  const ask = new URL(url).searchParams;
  const stations = String(ask.get('stations') ?? env.STATIONS ?? '').split(',').map(s => s.trim()).filter(Boolean);
  if (!stations.length || stations.length > 8 || !stations.every(s => /^\d{5}$/.test(s)))
    throw Error('stations must be one to eight five-digit WMO station numbers');
  const hours = Number(ask.get('hours') ?? env.HOURS ?? 24);
  if (!(hours >= 1 && hours <= 72)) throw Error('hours must be between 1 and 72');
  return {stations, hours};
}

function settings(env) {
  const terms = String(env.TERMS ?? '0,6,12,18').split(',').map(Number);
  const seconds = Number(env.CACHE ?? 1800), slot = Number(env.SLOT ?? 60), maxFiles = Number(env.MAX_FILES ?? 40);
  if (!terms.every(t => Number.isInteger(t) && t >= 0 && t <= 23)) throw Error('TERMS must be UTC hours 0-23');
  if (!(seconds > 0)) throw Error('CACHE must be a positive number of seconds');
  if (!(slot > 0 && slot <= 360)) throw Error('SLOT must be 1-360 minutes');
  if (!(Number.isInteger(maxFiles) && maxFiles > 0)) throw Error('MAX_FILES must be a positive whole number');
  return {terms, seconds, slot, maxFiles, feed: env.FEED || FEED};
}

async function text(url, seconds) {
  // Bulletin files never change: let Cloudflare keep them for a day. The listing changes every few minutes.
  const response = await fetch(url, {cf: {cacheTtl: url.endsWith('.txt') ? 86400 : Math.min(seconds, 300), cacheEverything: true}});
  if (!response.ok) throw Error(`${url} ${response.status}`);
  return response.text();
}

export default {
  async fetch(request_, env, ctx) {
    const origin = request_.headers.get('Origin'), allowed = (env.ORIGINS ?? '*').split(',').map(s => s.trim());
    const cors = {'Access-Control-Allow-Origin': allowed.includes('*') ? '*' : allowed.includes(origin) ? origin : allowed[0], Vary: 'Origin'};
    if (request_.method === 'OPTIONS') return new Response(null, {headers: {...cors, 'Access-Control-Allow-Methods': 'GET'}});
    if (request_.method !== 'GET') return new Response('GET only', {status: 405, headers: cors});
    const failed = (reason, status = 502) => new Response(JSON.stringify({version: 1, error: reason}),
      {status, headers: {...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store'}});
    let config, asked;
    try {
      config = settings(env);
    } catch (e) {
      return failed('configuration: ' + e.message);
    }
    try {
      asked = request(request_.url, env);
    } catch (e) {
      return failed(e.message, 400);
    }
    const cache = caches.default;
    const key = new Request(new URL(`/snow?stations=${asked.stations.join(',')}&hours=${asked.hours}`, request_.url).href);
    let hit = await cache.match(key);
    if (!hit) {
      let body;
      try {
        const now = Math.floor(Date.now() / 1000);
        const found = await readSynop({...asked, now, get: url => text(url, config.seconds), feed: config.feed,
          terms: config.terms, slot: config.slot, maxFiles: config.maxFiles});
        const attribution = env.ATTRIBUTION ?? ATTRIBUTION;
        if (found.reading) found.reading.attribution = attribution;
        body = JSON.stringify({version: 1, time: now, source: config.feed, attribution, hours: asked.hours, ...found});
      } catch (e) {
        return failed('feed: ' + (e?.message ?? e));
      }
      hit = new Response(body, {headers: {'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${config.seconds}`}});
      ctx.waitUntil(cache.put(key, hit.clone()));
    }
    const response = new Response(hit.body, hit);
    for (const [k, v] of Object.entries(cors)) response.headers.set(k, v);
    return response;
  },
};
