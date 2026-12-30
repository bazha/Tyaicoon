// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {FIELDS, checkReport, fallingNow, freshReport, weatherNow} from '../src/weather-report.js';
import {degreesOn, followSeasons, seasonDay} from '../src/season.js';
import {clearWeather, liveWeather, manualWeather, onWeatherState, setDefaultWeather, setLiveWeather, setManualWeather,
  setWeather, weather, weatherMode, weatherReport} from '../src/weather.js';
import {age, iconOf, iconSvg, weatherView} from '../src/hud/weather-view.js';
import {say, weatherText} from '../src/hud/weather-text.js';

const fixture = name => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
const vilnius = Date.UTC(2026, 11, 21, 7) / 1000;
// Synthetic: placeholder station 00101, 18 UTC on 2026-01-20, snow from its 06 UTC report.
const synop = checkReport(fixture('weather-report/synop.json'));
const synopTime = Date.UTC(2026, 0, 20, 18) / 1000;

function reset() {
  setManualWeather(null);
  setLiveWeather(null);
  setDefaultWeather({snow: 0.4}, {replaceReport: true});
}

test('the button shows the conditions word and the rounded temperature; the panel the exact one', () => {
  const view = weatherView({live: synop, mode: 'live', now: synopTime + 40 * 60});
  assert.equal(view.icon, 'sleet');
  assert.equal(view.temperature, '1°');
  assert.equal(view.label, 'Weather now: Sleet, 1.2 °C. Open weather settings');
  assert.equal(view.mode, 'Live weather');
  assert.equal(view.why, null);
  assert.deepEqual(view.rows.map(row => [row.label, row.value, row.detail ?? '']), [
    ['Now', 'Sleet', 'light'], ['Temperature', '1.2 °C', ''], ['Wind', '3 m/s from NW', ''],
    ['Visibility', '10,000 m', ''], ['Snow on the ground', 'none', '']]);
  assert.deepEqual(view.sources.map(({name, kind, age: shown, attribution}) => ({name, kind, age: shown, attribution})),
    [{name: '00101', kind: 'observed', age: '40 min ago', attribution: 'Synthetic SYNOP'}]);
  // Below zero with a proper minus sign; a rounded zero has no sign.
  const cold = {...synop, temperature: {...synop.temperature, value: -3.6}};
  assert.equal(weatherView({live: cold, mode: 'live', now: synopTime}).temperature, '\u22124°');
  const zero = {...synop, temperature: {...synop.temperature, value: -0.2}};
  assert.equal(weatherView({live: zero, mode: 'live', now: synopTime}).temperature, '0°');
});

test('fields a report does not give are left out, never shown as zero', () => {
  // Synthetic fog report without a visibility distance or a snow field.
  const fog = checkReport(fixture('weather-report/fog.json'));
  const view = weatherView({live: fog, mode: 'calendar', now: Date.UTC(2026, 0, 20, 15) / 1000});
  assert.equal(view.icon, 'fog');
  assert.deepEqual(view.rows.map(row => row.label), ['Now', 'Temperature']);
  assert.equal(view.why, 'The calendar sets the starting snow cover.');
  // Only a temperature: no conditions row, an icon from nothing is unknown.
  const bare = checkReport({version: 1, sources: {a: {provider: 'x', fields: ['temperature']}},
    temperature: {value: 5, time: 1, from: 'a'}});
  const only = weatherView({live: bare, mode: 'calendar', now: 1});
  assert.equal(only.icon, 'unknown');
  assert.equal(only.label, 'Weather now: 5 °C. Open weather settings');
  assert.deepEqual(only.rows.map(row => row.label), ['Temperature']);
  // Cloud cover alone gives the icon.
  assert.equal(iconOf({cloud: {cover: 0.5}}), 'partly-cloudy');
  assert.equal(iconOf({cloud: {cover: 0.1}}), 'clear');
  assert.equal(iconOf(null), 'unknown');
});

test('no live data: the calendar, with the reason', () => {
  const view = weatherView({live: null, mode: 'calendar', now: 1});
  assert.equal(view.icon, 'unknown');
  assert.equal(view.temperature, null);
  assert.equal(view.mode, 'Seasonal calendar');
  assert.equal(view.why, 'No live report at the moment.');
  assert.equal(view.label, 'Weather: seasonal calendar. Open weather settings');
  assert.deepEqual(view.rows, []);
  assert.equal(weatherView({live: null, mode: 'calendar', pinned: true, now: 1}).why, 'This view is pinned to the calendar.');
  assert.equal(weatherView({live: null, mode: 'calendar', pinned: true, now: 1}).backLabel, 'Back to the calendar');
});

test('the rain falling now with a zero hourly total reads as rain (Vilniaus AMS, 07:00 UTC on 21 December 2026)', () => {
  const report = checkReport(fixture('weather-report/vilniaus-ams-0700.json'));
  const view = weatherView({live: report, mode: 'live', now: vilnius + 3 * 3600});
  assert.equal(view.icon, 'rain');
  assert.equal(view.rows[0].value, 'Rain');
  assert.equal(view.rows[0].detail, '');
  assert.equal(view.sources[0].name, 'vilniaus-ams');
  assert.equal(view.sources[0].age, '3 h ago');
});

test('two sources are marked per row: observed snow beside modelled weather', () => {
  const live = {version: 1, sources: {
    om: {provider: 'open-meteo', modelled: true, fields: ['temperature', 'conditions'], attribution: 'Weather data by Open-Meteo.com', source: 'https://open-meteo.com/'},
    snow: {provider: 'synop', modelled: false, station: '00101', fields: ['snow'], attribution: 'Synthetic SYNOP'}},
  temperature: {value: 2, time: 100, from: 'om'}, conditions: {value: 'snow', time: 100, from: 'om'},
  snow: {depth: 10, cover: 1, state: 'snow', time: 0, from: 'snow'}};
  const view = weatherView({live, mode: 'live', now: 160});
  assert.deepEqual(view.rows.map(row => [row.value, row.mark]), [['Snow', 1], ['2 °C', 1], ['10 cm', 2]]);
  assert.deepEqual(view.sources.map(source => [source.mark, source.name, source.kind]),
    [[1, 'open-meteo', 'modelled'], [2, '00101', 'observed']]);
});

test('one source under two keys is listed once, and an older row says its own age', () => {
  // The map's snow reading and the rest of the report from the same synthetic station.
  const source = {provider: 'report', modelled: false, station: '00101', attribution: 'Synthetic'};
  const live = {version: 1, sources: {s: {...source, fields: ['temperature', 'snow']}, snow: {...source, fields: ['snow']}},
    temperature: {value: 2, time: 10 * 3600, from: 's'}, snow: {depth: 6, cover: 1, state: 'snow', time: 0, from: 'snow'}};
  const view = weatherView({live, mode: 'live', now: 10 * 3600 + 25 * 60});
  assert.equal(view.sources.length, 1);
  assert.equal(view.sources[0].age, '25 min ago');
  assert.deepEqual(view.rows.map(row => [row.value, row.age, row.mark]), [['2 °C', undefined, undefined], ['6 cm', '10 h ago', undefined]]);
});

test('a manual setting is shown as such and the way back depends on the view', () => {
  const view = weatherView({live: synop, mode: 'manual', manual: {snow: 0.5, season: 'autumn'}, now: synopTime, snow: 0.5});
  assert.equal(view.manual, true);
  assert.equal(view.mode, 'Manual setting');
  assert.equal(view.label, 'Weather: manual setting. Open weather settings');
  assert.equal(view.backLabel, 'Use live weather');
  assert.equal(view.snow, 50);
  assert.equal(view.season, 'autumn');
});

test('ages, icons and text', () => {
  assert.equal(age(30), 'just now');
  assert.equal(age(45 * 60), '45 min ago');
  assert.equal(age(5 * 3600), '5 h ago');
  assert.equal(age(3 * 86400), '3 d ago');
  assert.match(iconSvg('clear', false), /circle/);
  assert.notEqual(iconSvg('clear', true), iconSvg('clear', false));
  assert.equal(iconSvg('nonsense'), iconSvg('unknown'));
  // Every word of the closed vocabulary has a text and an icon.
  for (const word of ['clear', 'partly-cloudy', 'cloudy', 'fog', 'drizzle', 'rain', 'sleet', 'snow', 'hail', 'thunderstorm']) {
    assert.ok(weatherText[word], word);
    assert.match(iconSvg(word), /<svg class="icon"/);
  }
  assert.equal(say('minutesAgo', {n: 3}), '3 min ago');
});

test('a host replaces the texts, e.g. in Polish', () => {
  const saved = {...weatherText};
  try {
    Object.assign(weatherText, {modeLive: 'Pogoda na żywo', rain: 'Deszcz', minutesAgo: '{n} min temu', observed: 'pomiar',
      temperature: 'Temperatura', now: 'Teraz', groundSnow: 'Śnieg na ziemi', noSnow: 'brak',
      buttonLive: 'Pogoda teraz: {conditions}, {temperature}. Otwórz ustawienia pogody'});
    const report = checkReport(fixture('weather-report/vilniaus-ams-0700.json'));
    const view = weatherView({live: report, mode: 'live', now: vilnius + 600});
    assert.equal(view.mode, 'Pogoda na żywo');
    assert.equal(view.rows[0].value, 'Deszcz');
    assert.equal(view.sources[0].age, '10 min temu');
    assert.equal(view.sources[0].kind, 'pomiar');
    assert.equal(view.label, 'Pogoda teraz: Deszcz, 4.4 °C. Otwórz ustawienia pogody');
  } finally {
    for (const key of Object.keys(weatherText)) delete weatherText[key];
    Object.assign(weatherText, saved);
  }
});

test('a manual setting wins over live reports, which wait underneath until it ends', () => {
  reset();
  const changes = [];
  const off = onWeatherState(() => changes.push(weatherMode()));
  setWeather({snow: 1}, {live: true, provider: 'synop', station: '00101', time: 0, depth: 10, cover: 1, state: 'snow'});
  assert.equal(weather.snow, 1);
  assert.equal(weatherMode(), 'live');
  setManualWeather({snow: 0.25});
  assert.equal(weather.snow, 0.25);
  assert.equal(weatherMode(), 'manual');
  assert.equal(weatherReport(), null);
  assert.deepEqual(manualWeather(), {snow: 0.25, season: null});
  // A new live reading while the manual setting stands does not show.
  setWeather({snow: 0.75}, {live: true, provider: 'synop', station: '00101', time: 0, depth: 4, cover: 0.75, state: 'snow'});
  assert.equal(weather.snow, 0.25);
  // The live report has no snow while the map shows the manual cover.
  setLiveWeather(synop);
  assert.equal(liveWeather().snow, undefined);
  assert.equal(liveWeather().temperature.value, 1.2);
  // A chosen season alone shows the calendar's cover, not the live one.
  setManualWeather({season: 'summer'});
  assert.equal(weather.snow, 0.4);
  // Back to live: the reading standing shows at once.
  setManualWeather(null);
  assert.equal(weather.snow, 0.75);
  assert.equal(weatherMode(), 'live');
  assert.equal(liveWeather().snow.depth, 4);
  clearWeather();
  assert.equal(weatherMode(), 'calendar');
  assert.equal(weather.snow, 0.4);
  assert.ok(changes.length >= 6);
  off();
  reset();
});

test('choosing a season in the panel shows its typical day and keeps the live report', () => {
  reset();
  const show = followSeasons(new URLSearchParams());
  show('2026-01-20');
  const winter = weather.snow;
  assert.ok(winter > 0.5);
  setWeather({snow: 0.1}, {live: true, provider: 'synop', time: 0, depth: 1, cover: 0.1, state: 'snow'});
  assert.equal(weather.snow, 0.1);
  show.choose('summer');
  setManualWeather({season: 'summer'});
  assert.equal(show.chosen(), 'summer');
  assert.equal(weather.snow, 0);
  show.choose(null);
  setManualWeather(null);
  assert.equal(show.chosen(), null);
  // The live reading survived the manual season.
  assert.equal(weatherMode(), 'live');
  assert.equal(weather.snow, 0.1);
  // A change of the city's own season still ends it.
  show('2026-04-20');
  assert.equal(weatherMode(), 'calendar');
  clearWeather();
  reset();
});

// --- PR #97 review: one decision for the icon, label and row, and back to live across a season change.

test('partial reports: precipitation decides the word when there are no conditions, with its own source and time', () => {
  const sources = {a: {provider: 'x', station: 'A', fields: ['precipitation']}, b: {provider: 'y', station: 'B', fields: ['cloud']}};
  const precipitation = {rate: 2, type: 'snow', intensity: 'heavy', time: 1000, from: 'a'};
  const both = checkReport({version: 1, sources, precipitation, cloud: {cover: 0.1, time: 4600, from: 'b'}});
  assert.deepEqual(fallingNow(both), {falling: true, type: 'snow', intensity: 'heavy', by: 'precipitation'});
  const view = weatherView({live: both, mode: 'calendar', now: 4600});
  assert.equal(view.icon, 'snow');
  assert.equal(view.label, 'Weather now: Snow. Open weather settings');
  assert.deepEqual(view.rows.map(row => [row.label, row.value, row.detail]), [['Now', 'Snow', 'heavy']]);
  // The row's source is the precipitation's, with its age.
  assert.deepEqual(view.sources.map(source => [source.name, source.age]), [['A', '1 h ago']]);
  // The precipitation alone: live in the panel and in the label.
  const alone = checkReport({version: 1, sources, precipitation});
  const only = weatherView({live: alone, mode: 'calendar', now: 1000});
  assert.equal(only.mode, 'Live weather');
  assert.equal(only.label, 'Weather now: Snow. Open weather settings');
  // Wind alone is enough for the live label.
  const wind = checkReport({version: 1, sources: {a: {provider: 'x', fields: ['wind']}}, wind: {speed: 3, time: 1, from: 'a'}});
  assert.equal(weatherView({live: wind, mode: 'calendar', now: 1}).label, 'Weather: live report. Open weather settings');
});

test('back to live across the city\'s own season change keeps the reading that came after it', () => {
  reset();
  const show = followSeasons(new URLSearchParams());
  show('2026-11-30');
  show.choose('summer');
  setManualWeather({season: 'summer'});
  show('2026-12-01');
  setWeather({snow: 0.65}, {live: true, provider: 'x', time: 0, depth: 6, cover: 0.65, state: 'snow'});
  setLiveWeather(checkReport({version: 1, sources: {a: {provider: 'x', fields: ['temperature']}},
    temperature: {value: -1, time: 0, from: 'a'}}));
  show.choose(null);
  setManualWeather(null);
  assert.equal(weather.snow, 0.65);
  assert.equal(weatherMode(), 'live');
  // A reading from before the change is still ended by it, also while the season is pinned.
  reset();
  const again = followSeasons(new URLSearchParams());
  again('2026-11-30');
  setWeather({snow: 0.3}, {live: true, provider: 'x', time: 0, depth: 2, cover: 0.3, state: 'snow'});
  again.choose('summer');
  setManualWeather({season: 'summer'});
  again('2026-12-01');
  again.choose(null);
  setManualWeather(null);
  assert.equal(weatherMode(), 'calendar');
  reset();
});

// The same decision everywhere: every combination of fields, fresh or expired, gives one word for the icon, the
// label and the row, agreeing with fallingNow; a live mode whenever a field is live; and the map's snow in the panel.
test('every combination of fields: icon, label, mode, rows, fallingNow and the map agree', () => {
  const now = 100000, old = now - 4 * 3600;
  const variants = {
    conditions: [null, {value: 'rain'}, {value: 'clear'}, {value: 'snow', type: 'snow', intensity: 'light'}],
    precipitation: [null, {rate: 2, type: 'snow', intensity: 'heavy'}, {rate: 0, period: 3600}, {rate: 1, type: 'rain', shower: true}],
    cloud: [null, {cover: 0.1}, {cover: 0.95}],
    temperature: [null, {value: -3}],
    snow: [null, {depth: 6, cover: 1, state: 'snow'}, {depth: 0, cover: 0, state: 'clear'}],
    visibility: [null, {value: 800}],
  };
  const names = Object.keys(variants);
  const sources = {a: {provider: 'x', station: 'A', fields: FIELDS}};
  const falling = ['drizzle', 'rain', 'sleet', 'snow', 'hail', 'thunderstorm'];
  let cases = 0;
  const visit = (index, chosen) => {
    if (index < names.length) {
      for (const variant of variants[names[index]]) visit(index + 1, {...chosen, [names[index]]: variant});
      return;
    }
    // Each set fresh, and with each field in turn expired (more than three hours old).
    for (const expired of [null, ...names.filter(name => chosen[name])]) {
      const answer = {version: 1, sources};
      for (const name of names) if (chosen[name]) answer[name] = {...chosen[name], time: name === expired ? old : now, from: 'a'};
      const live = freshReport(checkReport(answer), now + 60);
      reset();
      if (live?.snow) setWeather({snow: live.snow.cover}, {live: true, provider: 'x', station: 'A', ...live.snow});
      setLiveWeather(live);
      const shown = liveWeather();
      const view = weatherView({live: shown, mode: weatherMode(), now: now + 60, snow: weather.snow});
      const decision = weatherNow(shown);
      const context = JSON.stringify({chosen, expired});
      cases += 1;
      // One word for icon, row and label.
      assert.equal(view.icon, decision?.word ?? 'unknown', context);
      const row = view.rows.find(item => item.label === 'Now');
      assert.equal(Boolean(row), Boolean(decision), context);
      if (row) assert.match(view.label, new RegExp(`: ${row.value}[,.]`), context);
      // The word agrees with fallingNow whenever fallingNow knows.
      const fall = fallingNow(shown);
      if (fall) assert.equal(falling.includes(view.icon), fall.falling, context);
      // A live field means a live panel and a live label.
      const known = Boolean(shown);
      assert.equal(view.mode === 'Live weather', known, context);
      assert.equal(/calendar/.test(view.label), !known, context);
      // Temperature in the row and the label together.
      assert.equal(view.rows.some(item => item.label === 'Temperature'), Boolean(shown?.temperature), context);
      assert.equal(/°C/.test(view.label), Boolean(shown?.temperature), context);
      // The snow row is the map's snow.
      assert.equal(view.rows.some(item => item.label === 'Snow on the ground'), Boolean(live?.snow), context);
      if (live?.snow) assert.equal(weather.snow, live.snow.cover, context);
      else assert.equal(weather.snow, 0.4, context);
      // Every row's source is listed.
      if (view.rows.length) assert.ok(view.sources.length >= 1, context);
    }
  };
  visit(0, {});
  assert.ok(cases > 1000);
  reset();
});

// Switches in many orders against a small model of what the map should show.
test('sequences of manual, live and calendar switches, season changes, expiry and new readings', () => {
  const actions = ['reading', 'expire', 'manualSnow', 'manualSeason', 'back', 'nextDay', 'seasonChange'];
  let seed = 7;
  const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const runs = [
    ['manualSeason', 'seasonChange', 'reading', 'back'],
    ['reading', 'manualSeason', 'seasonChange', 'back'],
    ['reading', 'manualSnow', 'expire', 'back'],
    ['manualSnow', 'reading', 'manualSeason', 'back', 'seasonChange'],
    ['reading', 'seasonChange', 'reading', 'manualSnow', 'back'],
  ];
  for (let n = 0; n < 300; n++) runs.push(Array.from({length: 10}, () => actions[Math.floor(random() * actions.length)]));
  const days = ['2026-11-26', '2026-11-27', '2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02',
    '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10'];
  for (const run of runs) {
    reset();
    const show = followSeasons(new URLSearchParams());
    let day = 0, live = null, manualSnow = null, chosen = null, cover = 0.1;
    show(days[day]);
    const expected = () => {
      const shownDay = chosen ? seasonDay(chosen, days[day]) : days[day];
      const calendar = degreesOn(shownDay).snow;
      if (manualSnow !== null) return manualSnow;
      if (chosen || live === null) return calendar;
      return live;
    };
    for (const [step, action] of run.entries()) {
      if (action === 'reading') {
        cover = Math.round((cover + 0.17) % 1 * 100) / 100;
        live = cover;
        setWeather({snow: cover}, {live: true, provider: 'x', time: step, depth: cover * 10, cover, state: cover ? 'snow' : 'clear'});
      } else if (action === 'expire') {
        live = null;
        clearWeather();
      } else if (action === 'manualSnow') {
        manualSnow = 0.5;
        setManualWeather({snow: 0.5, season: chosen});
      } else if (action === 'manualSeason') {
        chosen = chosen === 'summer' ? 'autumn' : 'summer';
        show.choose(chosen);
        setManualWeather({snow: manualSnow, season: chosen});
      } else if (action === 'back') {
        chosen = null;
        manualSnow = null;
        show.choose(null);
        setManualWeather(null);
      } else {
        const before = degreesOn(days[day]).season;
        if (action === 'seasonChange') day = days.indexOf('2026-12-01') > day ? days.indexOf('2026-12-01') : Math.min(day + 1, days.length - 1);
        else day = Math.min(day + 1, days.length - 1);
        if (degreesOn(days[day]).season !== before) live = null;
        show(days[day]);
      }
      const context = JSON.stringify({run, step, action});
      assert.equal(weather.snow, Math.max(0, Math.min(1, expected())), context);
      const mode = manualSnow !== null || chosen ? 'manual' : live === null ? 'calendar' : 'live';
      assert.equal(weatherMode(), mode, context);
      assert.equal(Boolean(liveWeather()?.snow), mode === 'live', context);
    }
  }
  reset();
});

test('the panel preserves calm and zero visibility and does not invent a bearing', () => {
  const sources = {w: {provider: 'report', station: 'Hill', fields: ['wind', 'visibility']}};
  const rows = wind => weatherView({live: checkReport({version: 1, sources,
    wind: {...wind, time: 100, from: 'w'}, visibility: {value: 0, time: 160, from: 'w'}}),
  mode: 'live', now: 160}).rows;
  assert.deepEqual(rows({speed: 0, direction: 230}).map(r => r.value), ['0 m/s', '0 m']);
  assert.equal(rows({speed: 2.5})[0].value, '2.5 m/s');
  assert.equal(rows({speed: 4, direction: 359})[0].value, '4 m/s from N');
  assert.equal(rows({speed: 4, direction: 0})[0].value, '4 m/s from N');
});
