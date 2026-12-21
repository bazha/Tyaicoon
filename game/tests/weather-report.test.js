// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {followSnowReports, providers, snowSettings} from '../src/snow-report.js';
import {CONDITIONS, FIELDS, checkReport, fallingNow, fieldHours, followWeatherReports, freshReport, fromSnowReading,
  mergeReports, modelled, nextExpiry, reportProviders, reportSettings, wmoWeather} from '../src/weather-report.js';
import {clearWeather, liveWeather, setDefaultWeather, weather, weatherReport} from '../src/weather.js';

const hour = 3600;
const fixture = name => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
const openMeteo = reportProviders['open-meteo'];
const omSettings = openMeteo.settings({}, {lat: 50, lon: 20});
const readOpenMeteo = name => openMeteo.read(fixture(`open-meteo-weather/${name}.json`), omSettings);
const omTime = Date.UTC(2026, 0, 20, 14, 45) / 1000;
const synopTime = Date.UTC(2026, 0, 20, 18) / 1000, snowTime = Date.UTC(2026, 0, 20, 6) / 1000;
const vilnius = Date.UTC(2026, 11, 21, 7) / 1000;
const fields = report => Object.keys(report).filter(name => FIELDS.includes(name));

test('Open-Meteo request asks every report variable in SI units for the point', () => {
  const url = new URL(openMeteo.request(omSettings, 'https://example.org/'));
  assert.equal(url.origin + url.pathname, 'https://api.open-meteo.com/v1/forecast');
  assert.equal(url.searchParams.get('latitude'), '50.0000');
  assert.equal(url.searchParams.get('wind_speed_unit'), 'ms');
  assert.equal(url.searchParams.get('timezone'), 'GMT');
  const current = url.searchParams.get('current').split(',');
  for (const name of ['temperature_2m', 'precipitation', 'weather_code', 'visibility', 'wind_gusts_10m', 'snow_depth']) {
    assert.ok(current.includes(name), name);
  }
  assert.equal(openMeteo.settings({}, null), null);
});

test('Open-Meteo rain fills every field with its time, source and the modelled flag', () => {
  const report = readOpenMeteo('rain');
  assert.deepEqual(Object.keys(report.sources), ['om']);
  assert.equal(report.sources.om.modelled, true);
  assert.deepEqual(report.sources.om.fields, FIELDS);
  assert.equal(report.sources.om.attribution, 'Weather data by Open-Meteo.com');
  assert.deepEqual(report.temperature, {value: 7.1, time: omTime, from: 'om'});
  assert.deepEqual(report.conditions,
    {value: 'rain', raw: 'wmo:61', type: 'rain', intensity: 'light', shower: false, time: omTime, from: 'om'});
  assert.deepEqual(report.precipitation,
    {rate: 0.8, type: 'rain', intensity: 'light', shower: false, period: 900, time: omTime, from: 'om'});
  assert.deepEqual(report.visibility, {value: 2280, time: omTime, from: 'om'});
  assert.deepEqual(report.wind, {speed: 1.1, direction: 266, gust: 2.5, period: 3600, time: omTime, from: 'om'});
  assert.deepEqual(report.cloud, {cover: 1, time: omTime, from: 'om'});
  assert.deepEqual(report.snow, {depth: 0, cover: 0, state: 'clear', time: omTime, from: 'om'});
  assert.equal(modelled(report, 'wind'), true);
});

test('Open-Meteo zeros are readings: dry, calm and a clear sky, with snow lying', () => {
  const report = readOpenMeteo('calm');
  assert.deepEqual(report.conditions, {value: 'clear', raw: 'wmo:0', time: omTime, from: 'om'});
  assert.deepEqual(report.precipitation, {rate: 0, period: 900, time: omTime, from: 'om'});
  assert.deepEqual(report.wind, {speed: 0, gust: 0.4, period: 3600, time: omTime, from: 'om'});
  assert.equal(report.cloud.cover, 0);
  assert.deepEqual(report.snow, {depth: 12, cover: 1, state: 'snow', time: omTime, from: 'om'});
});

test('Open-Meteo amounts give the type when the code has none; north is 0 degrees', () => {
  const report = readOpenMeteo('sleet');
  assert.equal(report.conditions.value, 'cloudy');
  assert.equal(report.precipitation.type, 'sleet');
  assert.equal(report.precipitation.rate, 1.2);
  assert.equal(report.precipitation.intensity, undefined);
  assert.equal(report.wind.direction, 0);
  assert.equal(report.cloud.cover, 0.96);
  assert.equal(report.snow.depth, 2);
  assert.equal(report.snow.cover, 0.5);
});

test('Open-Meteo values in other units or missing are left out, not zeroed', () => {
  const report = readOpenMeteo('partial');
  assert.deepEqual(Object.keys(report).filter(name => FIELDS.includes(name)), ['conditions', 'visibility', 'cloud']);
  assert.equal(report.conditions.value, 'fog');
  assert.equal(report.visibility.value, 180);
  assert.equal(readOpenMeteo('error'), null);
});

test('WMO codes map to the closed vocabulary', () => {
  assert.deepEqual(wmoWeather(3), {conditions: 'cloudy'});
  assert.deepEqual(wmoWeather(56), {conditions: 'drizzle', type: 'freezing-drizzle', intensity: 'light', shower: false});
  assert.deepEqual(wmoWeather(86), {conditions: 'snow', type: 'snow', intensity: 'heavy', shower: true});
  assert.deepEqual(wmoWeather(99), {conditions: 'thunderstorm', type: 'hail', intensity: 'heavy', shower: true});
  assert.equal(wmoWeather(4), null);
  assert.equal(wmoWeather('61'), null);
  for (const code of [0, 1, 2, 3, 45, 48, 51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 71, 73, 75, 77, 80, 81, 82, 85, 86,
    95, 96, 97, 99]) {
    assert.ok(CONDITIONS.includes(wmoWeather(code).conditions), String(code));
  }
});

test('a SYNOP-filled report keeps every field and each field expires on its own', () => {
  const report = checkReport(fixture('weather-report/synop.json'));
  assert.deepEqual(report, {...fixture('weather-report/synop.json'),
    sources: {s: {...fixture('weather-report/synop.json').sources.s}}});
  assert.equal(modelled(report, 'temperature'), false);
  const evening = freshReport(report, synopTime + hour / 2);
  assert.deepEqual(Object.keys(evening).filter(name => FIELDS.includes(name)), FIELDS);
  assert.equal(nextExpiry(report, synopTime + hour / 2), synopTime + 3 * hour);
  // Three hours on, only the morning's snow is left, until 24 hours after 06 UTC.
  const night = freshReport(report, synopTime + 3 * hour);
  assert.deepEqual(Object.keys(night).filter(name => FIELDS.includes(name)), ['snow']);
  assert.equal(nextExpiry(report, synopTime + 3 * hour), snowTime + 24 * hour);
  assert.equal(freshReport(report, snowTime + 24 * hour), null);
  assert.equal(nextExpiry(report, snowTime + 24 * hour), null);
  // A city's own hours, per field or for all others.
  assert.equal(fieldHours('snow', {snow: 6}), 6);
  assert.equal(fieldHours('wind', {other: 1}), 1);
  assert.deepEqual(Object.keys(freshReport(report, synopTime + 2 * hour, {other: 1})).filter(n => FIELDS.includes(n)),
    ['snow']);
  // A field from more than an hour ahead is dropped.
  assert.equal(freshReport(report, synopTime - 2 * hour).temperature, undefined);
});

test('broken fields are dropped one by one and zeros lose what does not apply', () => {
  const report = checkReport(fixture('weather-report/broken.json'));
  assert.deepEqual(Object.keys(report.sources), ['w']);
  assert.deepEqual(Object.keys(report).filter(name => FIELDS.includes(name)), ['precipitation', 'wind']);
  assert.deepEqual(report.precipitation, {rate: 0, period: 3600, time: 1768917600, from: 'w'});
  assert.deepEqual(report.wind, {speed: 0, gust: 1.2, period: 3600, time: 1768917600, from: 'w'});
});

test('a field its source does not list is dropped, and a field may override modelled', () => {
  const answer = {version: 1, sources: {a: {provider: 'x', fields: ['temperature']}},
    temperature: {value: 3, time: 1, from: 'a', modelled: true}, cloud: {cover: 0.5, time: 1, from: 'a'}};
  const report = checkReport(answer);
  assert.equal(report.cloud, undefined);
  assert.equal(modelled(report, 'temperature'), true);
  assert.equal(report.sources.a.modelled, false);
  assert.equal(checkReport({version: 2, sources: {}}), null);
  assert.equal(checkReport(null), null);
});

test('a snow-only reading becomes a report with only snow', () => {
  const synop = fromSnowReading({station: '00102', time: snowTime, depth: 24, cover: 1, state: 'snow', group: '47024',
    source: 'https://example.org/file.txt', attribution: 'Synthetic SYNOP'});
  assert.deepEqual(synop, {version: 1,
    sources: {snow: {provider: 'synop', modelled: false, fields: ['snow'], station: '00102',
      source: 'https://example.org/file.txt', attribution: 'Synthetic SYNOP'}},
    snow: {depth: 24, cover: 1, state: 'snow', time: snowTime, from: 'snow'}});
  const model = fromSnowReading(providers['open-meteo'].read(fixture('open-meteo-snow/snow.json'),
    {source: 'https://open-meteo.com/', attribution: 'Weather data by Open-Meteo.com'}));
  assert.equal(model.sources.snow.provider, 'open-meteo');
  assert.equal(modelled(model, 'snow'), true);
  assert.equal(model.snow.depth, 12);
  assert.equal(fromSnowReading(null), null);
  assert.deepEqual(providers.synop.fields, ['snow']);
  assert.deepEqual(providers['open-meteo'].fields, ['snow']);
});

test('merging gives observed snow from the snow block and the rest from the model', () => {
  const snow = fromSnowReading({station: '00102', time: snowTime, depth: 24, cover: 1, state: 'snow',
    source: 'https://example.org/file.txt', attribution: 'Synthetic SYNOP'});
  const merged = mergeReports(snow, readOpenMeteo('rain'));
  assert.equal(merged.snow.from, 'snow');
  assert.equal(merged.snow.depth, 24);
  assert.equal(merged.temperature.from, 'om');
  assert.equal(modelled(merged, 'snow'), false);
  assert.equal(modelled(merged, 'temperature'), true);
  assert.deepEqual(Object.keys(merged.sources), ['snow', 'om']);
  // Clashing source keys are renamed.
  const twice = mergeReports(fromSnowReading({time: 1, depth: 0, cover: 0, state: 'clear'}),
    checkReport({version: 1, sources: {snow: {provider: 'y', fields: ['cloud']}}, cloud: {cover: 0, time: 1, from: 'snow'}}));
  assert.equal(twice.cloud.from, 'snow1');
  assert.equal(twice.sources.snow1.provider, 'y');
});

test('the generic report provider reads any service answering the shape', () => {
  const provider = reportProviders.report;
  assert.equal(provider.settings({}), null);
  const settings = provider.settings({url: '/api/weather'});
  assert.equal(provider.request(settings, 'https://example.org/city/'), 'https://example.org/api/weather');
  assert.equal(provider.read(fixture('weather-report/synop.json')).conditions.value, 'sleet');
  assert.equal(provider.read({error: true}), null);
});

test('rain falling now with a zero hourly total: Vilniaus AMS at 07:00 UTC on 21 December 2026', () => {
  const observation = fixture('weather-report/meteo-lt-vilniaus-ams-0700.json').observations[0];
  assert.equal(observation.conditionCode, 'rain');
  assert.equal(observation.precipitation, 0);
  const report = checkReport(fixture('weather-report/vilniaus-ams-0700.json'));
  assert.equal(report.sources.lt.station, 'vilniaus-ams');
  assert.deepEqual(report.precipitation, {rate: 0, period: 3600, time: vilnius, from: 'lt'});
  assert.deepEqual(fallingNow(report), {falling: true, type: 'rain', by: 'conditions'});
  // Open-Meteo can give the same: a rain code over a zero 15-minute amount.
  const answer = fixture('open-meteo-weather/rain.json');
  answer.current.precipitation = 0;
  assert.deepEqual(fallingNow(openMeteo.read(answer, omSettings)),
    {falling: true, type: 'rain', intensity: 'light', shower: false, by: 'conditions'});
});

test('a positive total under a sky that has cleared does not keep it raining', () => {
  const report = checkReport(fixture('weather-report/cleared.json'));
  assert.equal(report.precipitation.rate, 1.4);
  assert.deepEqual(fallingNow(report), {falling: false, by: 'conditions'});
  const sleet = readOpenMeteo('sleet');
  assert.equal(sleet.precipitation.rate, 1.2);
  assert.deepEqual(fallingNow(sleet), {falling: false, by: 'conditions'});
});

test('what is falling: the conditions decide, the precipitation refines, and alone it is a guess', () => {
  const at = {time: 1, from: 'a'};
  const make = parts => checkReport({version: 1, sources: {a: {provider: 'x', fields: FIELDS}}, ...parts});
  assert.deepEqual(fallingNow(make({conditions: {value: 'rain', ...at},
    precipitation: {rate: 0.6, type: 'freezing-rain', intensity: 'light', shower: false, ...at}})),
  {falling: true, type: 'freezing-rain', intensity: 'light', shower: false, by: 'conditions'});
  // A type of another kind does not override the word for now.
  assert.equal(fallingNow(make({conditions: {value: 'snow', ...at}, precipitation: {rate: 2, type: 'rain', ...at}})).type,
    'snow');
  assert.equal(fallingNow(make({conditions: {value: 'thunderstorm', ...at}})).type, 'rain');
  assert.deepEqual(fallingNow(make({conditions: {value: 'fog', ...at}})), {falling: false, by: 'conditions'});
  assert.deepEqual(fallingNow(make({precipitation: {rate: 0.4, type: 'snow', ...at}})),
    {falling: true, type: 'snow', by: 'precipitation'});
  assert.deepEqual(fallingNow(make({precipitation: {rate: 0, ...at}})), {falling: false, by: 'precipitation'});
  assert.equal(fallingNow(make({temperature: {value: 3, ...at}})), null);
  assert.equal(fallingNow(null), null);
});

test('fog without a visibility distance is valid', () => {
  const report = checkReport(fixture('weather-report/fog.json'));
  assert.equal(report.conditions.value, 'fog');
  assert.equal(report.visibility, undefined);
  assert.deepEqual(fields(report), ['temperature', 'conditions', 'cloud']);
});

test('the URL provider takes a relative URL and a station identifier, and a report alone is enough', () => {
  assert.equal(reportSettings({}), null);
  assert.equal(reportSettings({weather: {report: {station: 'vilniaus-ams'}}}), null);
  const settings = reportSettings({weather: {report: {url: '/api/weather', station: 'vilniaus-ams', hours: 2}}});
  assert.deepEqual(settings, {provider: 'report', url: '/api/weather', station: 'vilniaus-ams', hours: 2, snow: true,
    interval: 1800});
  assert.equal(reportProviders.report.request(settings, 'https://city.test/game/'),
    'https://city.test/api/weather?station=vilniaus-ams');
  assert.equal(reportProviders.report.request({url: 'weather.json'}, 'https://city.test/game/'),
    'https://city.test/game/weather.json');
  // With a snow block the snow block gives the snow.
  const both = reportSettings({weather: {snow: {provider: 'open-meteo'}, report: {provider: 'open-meteo'}}},
    {lat: 50, lon: 20});
  assert.equal(both.snow, false);
  assert.equal(reportSettings({weather: {report: {url: '/w', interval: 10}}}).interval, 300);
  assert.deepEqual(reportSettings({weather: {report: {url: '/w', hours: {snow: 2, fog: 1, wind: -1}}}}).hours, {snow: 2});
});

test('two hours for every field, snow included', () => {
  const report = checkReport(fixture('weather-report/vilniaus-ams-0700.json'));
  assert.equal(fieldHours('snow', 2), 2);
  assert.equal(fieldHours('wind', 2), 2);
  assert.deepEqual(fields(freshReport(report, vilnius + 1.9 * hour, 2)), fields(report));
  assert.equal(freshReport(report, vilnius + 2 * hour, 2), null);
  assert.equal(nextExpiry(report, vilnius, 2), vilnius + 2 * hour);
  // By default the snow would last a day.
  assert.deepEqual(fields(freshReport(report, vilnius + 2 * hour)), ['temperature', 'conditions', 'precipitation',
    'wind', 'cloud', 'snow']);
});

function follow(body, {settings, live = true, at = vilnius + 600} = {}) {
  const timers = [], events = new EventTarget(), asked = [];
  const run = {now: at, clock: {live}, body};
  const feed = followWeatherReports({
    settings, params: new URLSearchParams(), clock: run.clock, base: 'https://city.test/game/',
    now: () => run.now,
    fetch: async url => {
      asked.push(url);
      if (run.body instanceof Error) throw run.body;
      return {ok: true, json: async () => run.body};
    },
    timers: {setTimeout: (f, ms) => timers.push([f, ms]) - 1, clearTimeout: id => { if (id != null) timers[id] = null; }},
    events,
  });
  const pending = name => timers.filter(t => t?.[0].name === name);
  return {run, feed, asked, pending, tick: () => events.dispatchEvent(new Event('city-time-change'))};
}

test('a city with the report alone shows its snow and keeps the whole report until each field expires', async () => {
  setDefaultWeather({snow: 0.8}, {replaceReport: true});
  const settings = reportSettings({weather: {report: {url: '/api/weather', station: 'vilniaus-ams', hours: 2}}});
  const {run, feed, asked, pending} = follow(fixture('weather-report/vilniaus-ams-0700.json'), {settings});
  await feed.started;
  assert.deepEqual(asked, ['https://city.test/api/weather?station=vilniaus-ams']);
  assert.equal(weather.snow, 0);
  assert.equal(weatherReport().station, 'vilniaus-ams');
  assert.equal(weatherReport().state, 'clear');
  assert.equal(weatherReport().modelled, false);
  assert.equal(liveWeather().conditions.value, 'rain');
  assert.equal(liveWeather().temperature.value, 4.4);
  // The expiry timer is set for the earliest field, two hours after 07:00.
  const [expire, ms] = pending('expire').at(-1);
  assert.equal(ms, (2 * hour - 600) * 1000);
  run.now = vilnius + 2 * hour;
  expire();
  assert.equal(liveWeather(), null);
  assert.equal(weatherReport(), null);
  assert.equal(weather.snow, 0.8);
  feed.stop();
});

test('fields expire one by one: snow outlives the rest by default', async () => {
  setDefaultWeather({snow: 0}, {replaceReport: true});
  const settings = reportSettings({weather: {report: {url: '/api/weather'}}});
  const {run, feed, pending} = follow(fixture('weather-report/synop.json'), {settings, at: synopTime + hour / 2});
  await feed.started;
  assert.deepEqual(fields(liveWeather()), FIELDS);
  assert.equal(pending('expire').at(-1)[1], 2.5 * hour * 1000);
  run.now = synopTime + 3 * hour;
  pending('expire').at(-1)[0]();
  assert.deepEqual(fields(liveWeather()), ['snow']);
  assert.equal(pending('expire').at(-1)[1], (snowTime + 24 * hour - run.now) * 1000);
  feed.stop();
});

test('with a snow block the report does not draw snow, and a clock moved away shows the calendar', async () => {
  setDefaultWeather({snow: 0.5}, {replaceReport: true});
  const settings = reportSettings({weather: {snow: {url: '/api/snow', stations: ['00101']},
    report: {url: '/api/weather'}}});
  const {feed} = follow(fixture('weather-report/vilniaus-ams-0700.json'), {settings});
  await feed.started;
  assert.equal(liveWeather().conditions.value, 'rain');
  assert.equal(weather.snow, 0.5);
  assert.equal(weatherReport(), null);
  feed.stop();
  assert.equal(liveWeather(), null);

  const alone = reportSettings({weather: {report: {url: '/api/weather'}}});
  const moved = follow(fixture('weather-report/vilniaus-ams-0700.json'), {settings: alone, live: false});
  await moved.feed.started;
  assert.equal(liveWeather(), null);
  assert.equal(weather.snow, 0.5);
  moved.run.clock.live = true;
  moved.tick();
  assert.equal(weather.snow, 0);
  moved.feed.stop();
  assert.equal(weather.snow, 0.5);
});

test('an unreachable provider keeps the last report; a broken answer ends it', async () => {
  setDefaultWeather({snow: 0.5}, {replaceReport: true});
  const settings = reportSettings({weather: {report: {url: '/api/weather'}}});
  const {run, feed, pending} = follow(fixture('weather-report/vilniaus-ams-0700.json'), {settings});
  await feed.started;
  run.body = new Error('offline');
  const warn = console.warn;
  console.warn = () => {};
  try {
    await pending('poll').at(-1)[0]();
  } finally {
    console.warn = warn;
  }
  assert.equal(liveWeather().conditions.value, 'rain');
  run.body = {error: true};
  await pending('poll').at(-1)[0]();
  assert.equal(liveWeather(), null);
  assert.equal(weather.snow, 0.5);
  feed.stop();
  clearWeather();
});

test('pinned views and cities without a report do not follow one', () => {
  const settings = reportSettings({weather: {report: {url: '/api/weather'}}});
  assert.equal(followWeatherReports({settings, params: new URLSearchParams('weather=calendar')}), null);
  assert.equal(followWeatherReports({settings: null, params: new URLSearchParams()}), null);
});

test('the follower resolves a relative report URL against the browser location by default', async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', {configurable: true, value: {href: 'https://city.test/game/'}});
  let feed;
  try {
    const asked = [];
    feed = followWeatherReports({
      settings: reportSettings({weather: {report: {url: '/api/weather', station: '00101'}}}),
      params: new URLSearchParams(), events: null,
      timers: {setTimeout: () => 1, clearTimeout: () => {}},
      fetch: async url => { asked.push(url); return {ok: true, json: async () => ({version: 1, sources: {}})}; },
    });
    await feed.started;
    assert.deepEqual(asked, ['https://city.test/api/weather?station=00101']);
  } finally {
    feed?.stop();
    if (previous) Object.defineProperty(globalThis, 'location', previous);
    else delete globalThis.location;
  }
});

test('a zero interval total keeps the type the current code gives: freezing rain (66) and hail (99)', () => {
  for (const [code, type, intensity, shower] of [[66, 'freezing-rain', 'light', false], [99, 'hail', 'heavy', true],
    [56, 'freezing-drizzle', 'light', false], [86, 'snow', 'heavy', true]]) {
    for (const amount of [0, 0.05]) {
      const answer = fixture('open-meteo-weather/rain.json');
      Object.assign(answer.current, {weather_code: code, precipitation: amount});
      assert.deepEqual(fallingNow(openMeteo.read(answer, omSettings)),
        {falling: true, type, intensity, shower, by: 'conditions'}, `${code} with ${amount} mm`);
    }
  }
  // The current type must belong under its word; an unrelated one is left out, the word stays.
  const at = {time: 1, from: 'a'};
  const report = checkReport({version: 1, sources: {a: {provider: 'x', fields: FIELDS}},
    conditions: {value: 'snow', type: 'rain', intensity: 'heavy', ...at}});
  assert.deepEqual(report.conditions, {value: 'snow', intensity: 'heavy', ...at});
  assert.deepEqual(checkReport({version: 1, sources: {a: {provider: 'x', fields: FIELDS}},
    conditions: {value: 'clear', type: 'rain', shower: true, ...at}}).conditions, {value: 'clear', ...at});
  // The current word's detail wins over the preceding interval's.
  assert.deepEqual(fallingNow(checkReport({version: 1, sources: {a: {provider: 'x', fields: FIELDS}},
    conditions: {value: 'thunderstorm', type: 'hail', ...at}, precipitation: {rate: 3, type: 'rain', intensity: 'heavy', ...at}})),
  {falling: true, type: 'hail', by: 'conditions'});
});

test('merging never reuses a source key: each field keeps its own provenance', () => {
  const first = checkReport({version: 1,
    sources: {a: {provider: 'station', fields: ['temperature']}, a1: {provider: 'model', modelled: true, fields: ['wind']}},
    temperature: {value: 1, time: 1, from: 'a'}, wind: {speed: 2, time: 1, from: 'a1'}});
  const second = checkReport({version: 1, sources: {a: {provider: 'snow-station', fields: ['snow']}},
    snow: {depth: 3, cover: 0.75, state: 'snow', time: 1, from: 'a'}});
  const merged = mergeReports(first, second);
  const origin = name => merged.sources[merged[name].from];
  assert.equal(origin('temperature').provider, 'station');
  assert.equal(origin('wind').provider, 'model');
  assert.equal(origin('snow').provider, 'snow-station');
  assert.equal(modelled(merged, 'wind'), true);
  assert.equal(modelled(merged, 'temperature'), false);
  assert.equal(modelled(merged, 'snow'), false);
  assert.equal(new Set(['temperature', 'wind', 'snow'].map(name => merged[name].from)).size, 3);
  assert.deepEqual(checkReport(merged), merged);
});

test('with both providers the live report shows the snow on the map, and the calendar once that reading expires',
  async () => {
    setDefaultWeather({snow: 0.3}, {replaceReport: true});
    const experience = {weather: {snow: {url: '/api/snow', stations: ['00101'], hours: 24, attribution: 'Synthetic SYNOP'},
      report: {provider: 'open-meteo'}}};
    const clock = {now: omTime + 600}, observed = omTime - 23 * hour, timers = [];
    const fake = {setTimeout: (f, ms) => timers.push([f, ms]) - 1, clearTimeout: id => { if (id != null) timers[id] = null; }};
    const snowFeed = followSnowReports({settings: snowSettings(experience), params: new URLSearchParams(), clock: {live: true},
      base: 'https://city.test/', now: () => clock.now, timers: fake, events: null,
      fetch: async () => ({ok: true, json: async () => ({version: 1, attribution: 'Synthetic SYNOP', reading:
        {station: '00101', time: observed, depth: 10, cover: 1, state: 'snow', group: '47010',
          source: 'https://example.org/synop.txt'}})})});
    const reportFeed = followWeatherReports({settings: reportSettings(experience, {lat: 50, lon: 20}),
      params: new URLSearchParams(), clock: {live: true}, base: 'https://city.test/', now: () => clock.now, timers: fake,
      events: null, fetch: async () => ({ok: true, json: async () => fixture('open-meteo-weather/rain.json')})});
    await Promise.all([snowFeed.started, reportFeed.started]);
    assert.equal(weather.snow, 1);
    assert.equal(weatherReport().depth, 10);
    const live = liveWeather();
    assert.deepEqual(live.snow, {depth: 10, cover: 1, state: 'snow', time: observed, from: 'snow'});
    assert.equal(live.sources.snow.station, '00101');
    assert.equal(live.sources.snow.provider, 'synop');
    assert.equal(modelled(live, 'snow'), false);
    assert.equal(live.temperature.from, 'om');
    assert.equal(modelled(live, 'temperature'), true);
    // The dedicated reading expires: the map shows the calendar, and so does the live report (no snow field).
    clock.now = observed + 24 * hour;
    timers.filter(t => t?.[0].name === 'expire').forEach(([f]) => f());
    assert.equal(weather.snow, 0.3);
    assert.equal(weatherReport(), null);
    assert.equal(liveWeather().snow, undefined);
    assert.equal(liveWeather().temperature.value, 7.1);
    assert.equal(liveWeather().sources.snow, undefined);
    snowFeed.stop();
    reportFeed.stop();
    assert.equal(liveWeather(), null);
  });

test('details of an earlier precipitation of another kind are not carried over to what falls now (#91)', () => {
  const sources = {station: {provider: 'x', fields: FIELDS}};
  const falling = (conditions, precipitation) => fallingNow(checkReport({version: 1, sources,
    conditions: {time: 7200, from: 'station', ...conditions},
    precipitation: {period: 3600, time: 3600, from: 'station', ...precipitation}}));
  const heavyRainShower = {rate: 2, type: 'rain', intensity: 'heavy', shower: true};
  assert.deepEqual(falling({value: 'snow'}, heavyRainShower), {falling: true, type: 'snow', by: 'conditions'});
  // The earlier rain stays on the report.
  assert.equal(checkReport({version: 1, sources, precipitation: {...heavyRainShower, time: 1, from: 'station'}})
    .precipitation.intensity, 'heavy');
  // The reverse, and other changes of kind.
  assert.deepEqual(falling({value: 'rain'}, {rate: 1, type: 'snow', intensity: 'light', shower: true}),
    {falling: true, type: 'rain', by: 'conditions'});
  assert.deepEqual(falling({value: 'sleet'}, heavyRainShower), {falling: true, type: 'sleet', by: 'conditions'});
  assert.deepEqual(falling({value: 'drizzle'}, heavyRainShower), {falling: true, type: 'drizzle', by: 'conditions'});
  assert.deepEqual(falling({value: 'rain', type: 'freezing-rain'}, {rate: 1, type: 'hail', intensity: 'heavy'}),
    {falling: true, type: 'freezing-rain', by: 'conditions'});
  // A total without a type cannot vouch for its kind.
  assert.deepEqual(falling({value: 'snow'}, {rate: 1, intensity: 'heavy'}), {falling: true, type: 'snow', by: 'conditions'});
  // The same kind still lends its details.
  assert.deepEqual(falling({value: 'snow'}, {rate: 1, type: 'snow', intensity: 'moderate', shower: true}),
    {falling: true, type: 'snow', intensity: 'moderate', shower: true, by: 'conditions'});
  assert.deepEqual(falling({value: 'rain'}, {rate: 0.6, type: 'freezing-rain', intensity: 'light', shower: false}),
    {falling: true, type: 'freezing-rain', intensity: 'light', shower: false, by: 'conditions'});
  assert.deepEqual(falling({value: 'thunderstorm'}, {rate: 4, type: 'rain', intensity: 'heavy', shower: true}),
    {falling: true, type: 'rain', intensity: 'heavy', shower: true, by: 'conditions'});
});
