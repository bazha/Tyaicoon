// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {coverOfDepth, SNOW_FIRST_COVER, SNOW_FULL_CM, SNOW_TRACE_CM} from '../src/snow-depth.js';
import {followSnowReports, liveSnowWanted, providers, snowRequest, snowSettings, validReading} from '../src/snow-report.js';
import {clearWeather, setDefaultWeather, setWeather, weather, weatherReport} from '../src/weather.js';

const hour = 3600, observed = Date.UTC(2026, 0, 20, 6) / 1000;
const experience = {weather: {snow: {url: '/api/snow', stations: ['00101', '00102'], hours: 24,
  attribution: 'Synthetic SYNOP'}}};
const settings = snowSettings(experience);
const answer = reading => ({version: 1, attribution: 'Synthetic SYNOP', reading});
const snowy = {station: '00102', time: observed, depth: 24, cover: 1, state: 'snow', group: '47024'};
const clear = {station: '00101', time: observed, depth: 0, cover: 0, state: 'clear', group: '31001'};

function harness(body, {live = true, at = observed + hour} = {}) {
  const asked = [], timers = [], events = new EventTarget();
  const run = {now: at, clock: {live}, body};
  const feed = followSnowReports({
    settings, params: new URLSearchParams(), clock: run.clock, base: 'https://city.test/game/',
    now: () => run.now,
    fetch: async url => {
      asked.push(url);
      if (run.body instanceof Error) throw run.body;
      return {ok: true, json: async () => run.body};
    },
    timers: {setTimeout: (f, ms) => timers.push([f, ms]), clearTimeout: () => {}},
    events,
  });
  // The poll timers, apart from the reading's own expiry timers (`timers` holds both).
  const polls = () => timers.filter(([f]) => f.name === 'poll');
  return {run, feed, asked, timers, polls, tick: () => events.dispatchEvent(new Event('city-time-change'))};
}

test('settings come from the experience block, and the request names the stations in order', () => {
  assert.equal(snowSettings({}), null);
  assert.equal(snowSettings({weather: {snow: {url: '/api/snow', stations: []}}}), null);
  assert.deepEqual(settings, {provider: 'synop', url: '/api/snow', stations: ['00101', '00102'], hours: 24,
    interval: 1800, attribution: 'Synthetic SYNOP', source: '/api/snow'});
  assert.equal(snowSettings({weather: {snow: {provider: 'unknown', url: '/x', stations: ['00101']}}}), null);
  assert.equal(snowSettings({weather: {snow: {...experience.weather.snow, interval: 10}}}).interval, 300);
  assert.equal(snowRequest(settings, 'https://city.test/game/'), 'https://city.test/api/snow?stations=00101%2C00102&hours=24');
});

test('pinned views keep the calendar', () => {
  assert.equal(liveSnowWanted(new URLSearchParams('')), true);
  assert.equal(liveSnowWanted(new URLSearchParams('live=1&view=home')), true);
  for (const query of ['season=winter', 'snow=0.4', 'date=2026-01-15', 'time=12:00', 'shots=1', 'bench=1',
    'perf=report', 'weather=calendar'])
    assert.equal(liveSnowWanted(new URLSearchParams(query)), false, query);
  assert.equal(followSnowReports({settings, params: new URLSearchParams('season=winter')}), null);
  assert.equal(followSnowReports({settings: null, params: new URLSearchParams()}), null);
});

test('a reading is valid for its window from the observation time', () => {
  const at = now => validReading(answer(snowy), settings, now);
  assert.equal(at(observed + 23 * hour).depth, 24);
  assert.equal(at(observed + 23 * hour).attribution, 'Synthetic SYNOP');
  assert.equal(at(observed + 24 * hour), null);
  assert.equal(at(observed - 2 * hour), null);
  assert.equal(validReading(answer(null), settings, observed), null);
  assert.equal(validReading({version: 2, reading: snowy}, settings, observed), null);
  assert.equal(validReading(answer({...snowy, cover: 2}), settings, observed), null);
  assert.equal(validReading(null, settings, observed), null);
});

test('a live reading replaces the calendar while it is valid and the clock is live', async () => {
  setDefaultWeather({snow: 0.8}, {replaceReport: true});
  const {run, feed, asked, polls, tick} = harness(answer(clear));
  await feed.started;
  assert.equal(asked[0], 'https://city.test/api/snow?stations=00101%2C00102&hours=24');
  assert.equal(polls()[0][1], 1800 * 1000);
  // A fresh explicit zero clears the calendar's deep snow.
  assert.equal(weather.snow, 0);
  assert.equal(weatherReport().station, '00101');
  assert.equal(weatherReport().live, true);
  // A calendar update does not end the report, so the reading stands.
  setDefaultWeather({snow: 0.9});
  assert.equal(weather.snow, 0);
  // The clock moved to another hour: the calendar.
  run.clock.live = false;
  tick();
  assert.equal(weather.snow, 0.9);
  assert.equal(weatherReport(), null);
  run.clock.live = true;
  tick();
  assert.equal(weather.snow, 0);
  // The reading goes stale: the calendar.
  run.now = observed + 25 * hour;
  tick();
  assert.equal(weather.snow, 0.9);
  feed.stop();
});

test('an unreachable feed keeps the last reading until it is stale, and no reading leaves the calendar', async () => {
  setDefaultWeather({snow: 0.1}, {replaceReport: true});
  const {run, feed, polls, tick} = harness(answer(snowy));
  await feed.started;
  assert.equal(weather.snow, 1);
  run.body = new Error('offline');
  const warn = console.warn;
  console.warn = () => {};
  await polls()[0][0]();
  console.warn = warn;
  assert.equal(weather.snow, 1);
  run.body = answer(null);
  await polls()[1][0]();
  assert.equal(weather.snow, 0.1);
  // A season change ends a report; the next city time puts it back.
  run.body = answer(snowy);
  await polls()[2][0]();
  setDefaultWeather({snow: 0.3}, {replaceReport: true});
  assert.equal(weather.snow, 0.3);
  tick();
  assert.equal(weather.snow, 1);
  // Stopping returns to the calendar.
  feed.stop();
  assert.equal(weather.snow, 0.3);
});

test('an incomplete answer without a reading keeps a reading that is still valid', async () => {
  // Review case: at 05:45 UTC the edge adapter ran out of requests before yesterday's 06 UTC report.
  setDefaultWeather({snow: 0.2}, {replaceReport: true});
  const {run, feed, polls} = harness(answer(snowy), {at: observed + 23 * hour});
  await feed.started;
  assert.equal(weather.snow, 1);
  run.now = observed + 23.75 * hour;
  run.body = {...answer(null), complete: false};
  await polls()[0][0]();
  assert.equal(weather.snow, 1);
  assert.equal(feed.reading().depth, 24);
  // A complete answer without a reading ends it.
  run.body = {...answer(null), complete: true};
  await polls()[1][0]();
  assert.equal(weather.snow, 0.2);
  // A fresh explicit zero in an incomplete answer takes effect at once.
  run.body = answer({...snowy, time: observed + 18 * hour});
  await polls()[2][0]();
  assert.equal(weather.snow, 1);
  run.body = {...answer({...clear, time: observed + 23 * hour}), complete: false};
  await polls()[3][0]();
  assert.equal(weather.snow, 0);
  assert.equal(weatherReport().station, '00101');
  feed.stop();
});

test('without a city clock the reading expires on its own timer, not at the next poll', async () => {
  // Review case: clock null, hours 1, interval a day.
  setDefaultWeather({snow: 0.4}, {replaceReport: true});
  const short = snowSettings({weather: {snow: {...experience.weather.snow, hours: 1, interval: 86400}}});
  const timers = [];
  let time = observed + 0.25 * hour;
  const feed = followSnowReports({settings: short, params: new URLSearchParams(), clock: null,
    base: 'https://city.test/game/', now: () => time,
    fetch: async () => ({ok: true, json: async () => answer(snowy)}),
    timers: {setTimeout: (f, ms) => timers.push([f, ms]) - 1, clearTimeout: id => { if (id != null) timers[id] = null; }},
    events: null});
  await feed.started;
  assert.equal(weather.snow, 1);
  const pending = timers.filter(Boolean);
  const expire = pending.find(([f]) => f.name === 'expire');
  assert.equal(pending.find(([f]) => f.name === 'poll')[1], 86400 * 1000);
  assert.equal(expire[1], 0.75 * hour * 1000);
  time = observed + hour;
  expire[0]();
  assert.equal(feed.reading(), null);
  assert.equal(weather.snow, 0.4);
  assert.equal(weatherReport(), null);
  // No new expiry is scheduled without a reading.
  assert.equal(timers.filter(t => t?.[0].name === 'expire').length, 1);
  feed.stop();
});

test('a host report without details and clearWeather', () => {
  setDefaultWeather({snow: 0.5}, {replaceReport: true});
  setWeather({snow: 0.2});
  assert.deepEqual(weatherReport(), {});
  clearWeather();
  assert.equal(weather.snow, 0.5);
  assert.equal(weatherReport(), null);
});

// Synthetic Open-Meteo answers (fixtures/open-meteo-snow/README.md), read at 2026-01-20 15:00 UTC.
const meteo = name => JSON.parse(readFileSync(new URL(`./fixtures/open-meteo-snow/${name}.json`, import.meta.url), 'utf8'));
const pointExperience = {weather: {snow: {provider: 'open-meteo', hours: 3}}};
const point = snowSettings(pointExperience, {lat: 50, lon: 10});
const fifteen = Date.UTC(2026, 0, 20, 15) / 1000;

test('open-meteo: the scene centre by default, its own attribution and a direct request', () => {
  assert.equal(snowSettings(pointExperience), null);
  assert.deepEqual(point, {provider: 'open-meteo', url: 'https://api.open-meteo.com/v1/forecast', lat: 50, lon: 10,
    attribution: 'Weather data by Open-Meteo.com', source: 'https://open-meteo.com/', hours: 3, interval: 1800});
  const chosen = snowSettings({weather: {snow: {provider: 'open-meteo', lat: 53.1, lon: 23.2}}}, {lat: 50, lon: 10});
  assert.equal(snowRequest(chosen), 'https://api.open-meteo.com/v1/forecast?latitude=53.1000&longitude=23.2000' +
    '&current=snow_depth&timezone=GMT');
});

test('open-meteo: modelled depth gives the cover, an explicit zero clears, anything else is no reading', () => {
  const read = name => validReading(meteo(name), point, fifteen);
  assert.deepEqual(read('snow'), {provider: 'open-meteo', lat: 50, lon: 10, time: Date.UTC(2026, 0, 20, 14, 45) / 1000,
    depth: 12, cover: 1, state: 'snow', modelled: true, source: 'https://open-meteo.com/',
    attribution: 'Weather data by Open-Meteo.com'});
  // 0.3 cm is under the ramp: clear, the depth kept.
  assert.equal(read('trace').cover, 0);
  assert.equal(read('trace').state, 'clear');
  assert.equal(read('trace').depth, 0.3);
  assert.equal(read('thin').depth, 2);
  assert.equal(read('thin').cover, 0.5);
  assert.equal(read('thin').state, 'snow');
  assert.equal(read('clear').cover, 0);
  assert.equal(read('clear').state, 'clear');
  for (const name of ['missing', 'feet', 'error']) assert.equal(read(name), null, name);
  // Stale after `hours`.
  assert.equal(validReading(meteo('snow'), point, fifteen + 3 * hour), null);
});

test('open-meteo: the same follower applies the reading and falls back to the calendar', async () => {
  setDefaultWeather({snow: 0.6}, {replaceReport: true});
  let body = meteo('clear');
  const feed = followSnowReports({settings: point, params: new URLSearchParams(), clock: {live: true},
    now: () => fifteen, fetch: async () => ({ok: true, json: async () => body}),
    timers: {setTimeout: () => {}, clearTimeout: () => {}}, events: new EventTarget()});
  await feed.started;
  assert.equal(weather.snow, 0);
  assert.equal(weatherReport().provider, 'open-meteo');
  feed.stop();
  assert.equal(weather.snow, 0.6);
  assert.ok(Object.keys(providers).includes('synop'));
});

test('the depth ramp: nothing under 0.5 cm, a quarter from there, rising to the whole ground at 5 cm', () => {
  assert.deepEqual([SNOW_TRACE_CM, SNOW_FIRST_COVER, SNOW_FULL_CM], [0.5, 0.25, 5]);
  for (const [depth, cover] of [[0, 0], [0.49, 0], [0.5, 0.25], [2, 0.5], [2.75, 0.625], [5, 1], [80, 1], [NaN, 0], [-1, 0]])
    assert.equal(coverOfDepth(depth), cover, String(depth));
});
