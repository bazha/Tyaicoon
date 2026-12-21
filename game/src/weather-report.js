// SPDX-License-Identifier: GPL-3.0-or-later
// The shared live weather report (docs/WEATHER.md): one object with optional fields, each with its own time and
// source, in fixed units. Providers fill what they can; a field that is absent is unknown and leaves the calendar in
// place, a zero is a reading. Snow on the ground (`snow`) is kept apart from snow falling (`conditions`,
// `precipitation`); what is falling now is decided by fallingNow.
import {coverOfDepth} from './snow-depth.js';
import {liveSnowWanted} from './snow-report.js';
import {clearWeather, setLiveWeather, setWeather} from './weather.js';

export const VERSION = 1;
export const FIELDS = ['temperature', 'conditions', 'precipitation', 'visibility', 'wind', 'cloud', 'snow'];
// One word for the weather now, the most significant first: thunder, then precipitation, then fog, then cloud.
export const CONDITIONS = ['clear', 'partly-cloudy', 'cloudy', 'fog', 'drizzle', 'rain', 'sleet', 'snow', 'hail',
  'thunderstorm'];
export const PRECIPITATION_TYPES = ['rain', 'drizzle', 'snow', 'sleet', 'freezing-rain', 'freezing-drizzle', 'hail'];
export const INTENSITIES = ['light', 'moderate', 'heavy'];
// Hours a field stays valid after its time unless the city sets its own.
export const DEFAULT_HOURS = {snow: 24, other: 3};
// The conditions words that mean something is falling now.
const FALLING = ['drizzle', 'rain', 'sleet', 'snow', 'hail', 'thunderstorm'];
const MIN_INTERVAL = 300;
// A field timed more than this ahead of the clock is dropped.
const FUTURE = 3600;

const finite = Number.isFinite;
const within = (value, low, high) => finite(value) && value >= low && value <= high;
const positive = value => finite(value) && value > 0;

// Each field's own members: returns the cleaned members, or null when the field is unusable.
const CHECK = {
  temperature: ({value}) => within(value, -90, 60) ? {value} : null,
  // A precipitation word may say exactly what falls now (`type`, `intensity`, `shower`), apart from any total.
  conditions({value, raw, type, intensity, shower}) {
    if (!CONDITIONS.includes(value)) return null;
    const falling = FALLING.includes(value);
    return {value, ...(typeof raw === 'string' && raw ? {raw} : {}),
      ...(falling && PRECIPITATION_TYPES.includes(type) && sameKind(type, value) ? {type} : {}),
      ...(falling && INTENSITIES.includes(intensity) ? {intensity} : {}),
      ...(falling && typeof shower === 'boolean' ? {shower} : {})};
  },
  precipitation({rate, type, intensity, shower, period}) {
    if (!within(rate, 0, 500)) return null;
    // Nothing fell over the period: a zero total has no type or intensity (what falls now is fallingNow's call).
    if (rate === 0) return {rate, ...(positive(period) ? {period} : {})};
    return {rate,
      ...(PRECIPITATION_TYPES.includes(type) ? {type} : {}),
      ...(INTENSITIES.includes(intensity) ? {intensity} : {}),
      ...(typeof shower === 'boolean' ? {shower} : {}),
      ...(positive(period) ? {period} : {})};
  },
  visibility: ({value}) => within(value, 0, 500000) ? {value} : null,
  wind({speed, direction, gust, period}) {
    if (!within(speed, 0, 120)) return null;
    // Calm and variable wind have no direction; 360 is north.
    const from = speed > 0 && within(direction, 0, 360) ? direction % 360 : null;
    return {speed,
      ...(from === null ? {} : {direction: from}),
      ...(within(gust, 0, 150) ? {gust} : {}),
      ...(positive(period) ? {period} : {})};
  },
  cloud: ({cover}) => within(cover, 0, 1) ? {cover} : null,
  snow({depth, cover, state}) {
    if (!within(cover, 0, 1) || !['snow', 'clear'].includes(state)) return null;
    if (depth !== null && depth !== undefined && !within(depth, 0, 2000)) return null;
    return {depth: depth ?? null, cover, state};
  },
};

function checkSource(source) {
  if (!source || typeof source !== 'object' || typeof source.provider !== 'string' || !source.provider) return null;
  const fields = Array.isArray(source.fields) ? source.fields.filter(name => FIELDS.includes(name)) : [];
  const out = {provider: source.provider, modelled: source.modelled === true, fields};
  for (const key of ['station', 'source', 'attribution']) if (typeof source[key] === 'string') out[key] = source[key];
  if (within(source.lat, -90, 90) && within(source.lon, -180, 180)) Object.assign(out, {lat: source.lat, lon: source.lon});
  return out;
}

// A clean copy of an answer in this shape, or null when it is not one. Each broken field is dropped on its own:
// a wrong type, a value out of range, an unknown word, a missing time or source, or a field its source does not list.
export function checkReport(answer) {
  if (answer?.version !== VERSION || !answer.sources || typeof answer.sources !== 'object') return null;
  const sources = {};
  for (const [key, source] of Object.entries(answer.sources)) {
    const checked = checkSource(source);
    if (checked) sources[key] = checked;
  }
  const report = {version: VERSION, sources};
  for (const name of FIELDS) {
    const field = answer[name];
    if (!field || typeof field !== 'object' || !finite(field.time)) continue;
    const source = sources[field.from];
    if (!source?.fields.includes(name)) continue;
    const members = CHECK[name](field);
    if (!members) continue;
    report[name] = {...members, time: field.time, from: field.from,
      ...(typeof field.modelled === 'boolean' && field.modelled !== source.modelled ? {modelled: field.modelled} : {})};
  }
  return report;
}

// How long a field stays valid. `hours` is the city's setting: one number for every field, snow included, or an
// object with an entry per field and `other` for the rest.
export function fieldHours(name, hours = {}) {
  if (positive(hours)) return hours;
  if (positive(hours?.[name])) return hours[name];
  if (name === 'snow') return DEFAULT_HOURS.snow;
  return positive(hours?.other) ? hours.other : DEFAULT_HOURS.other;
}

// The fields still valid at `now` (Unix seconds): within their hours of their time and not from the future. Returns
// null when none is left.
export function freshReport(report, now, hours = {}) {
  if (!report) return null;
  const out = {version: VERSION, sources: report.sources};
  let any = false;
  for (const name of FIELDS) {
    const field = report[name];
    if (!field || field.time > now + FUTURE || now >= field.time + fieldHours(name, hours) * 3600) continue;
    out[name] = field;
    any = true;
  }
  return any ? out : null;
}

// When the first field still valid at `now` expires (Unix seconds), or null without any.
export function nextExpiry(report, now, hours = {}) {
  const fresh = freshReport(report, now, hours);
  if (!fresh) return null;
  return Math.min(...FIELDS.filter(name => fresh[name]).map(name => fresh[name].time + fieldHours(name, hours) * 3600));
}

// Whether the field's value is modelled rather than observed.
export const modelled = (report, name) => report?.[name]?.modelled ?? report?.sources?.[report?.[name]?.from]?.modelled;

// What is falling now. `precipitation.rate` is the average over its `period` (often the preceding hour), so it can be
// 0 while rain has just started, and above 0 after the sky has cleared. The conditions word describes the moment of
// its time, so it decides whenever the report has one, and its own `type`, `intensity` and `shower` say exactly what
// falls, whatever the total. Without those, the precipitation's type, intensity and showers are borrowed only from a
// total of the same kind (never rain details for snow falling now, nor the reverse). Only without conditions does a positive rate count as falling. Returns {falling, type, intensity, shower, by} where
// `by` is the field that decided, or null when the report says nothing either way.
export function fallingNow(report) {
  const conditions = report?.conditions?.value, precipitation = report?.precipitation;
  if (conditions) {
    if (!FALLING.includes(conditions)) return {falling: false, by: 'conditions'};
    const now = report.conditions;
    // The interval's total speaks for now only when it fell as the same kind: a rain shower an hour ago says
    // nothing about how hard the snow falls now, nor whether it comes in showers.
    const total = precipitation?.rate > 0 && precipitation.type && sameKind(precipitation.type, conditions) &&
      (!now.type || (KIND[now.type] ?? now.type) === (KIND[precipitation.type] ?? precipitation.type)) ? precipitation : null;
    const type = now.type ?? total?.type ?? (conditions === 'thunderstorm' ? 'rain' : conditions);
    const exact = now.type || now.intensity || typeof now.shower === 'boolean';
    return {falling: true, type, ...detail(exact ? now : total ?? {}), by: 'conditions'};
  }
  if (!precipitation) return null;
  if (precipitation.rate === 0) return {falling: false, by: 'precipitation'};
  return {falling: true, type: precipitation.type ?? 'rain', ...detail(precipitation), by: 'precipitation'};
}

// The weather now in one word, for the weather button and panel, decided as fallingNow decides: the conditions word
// whenever the report has one; else what falls by the precipitation field (a positive rate); else, when nothing is
// known to fall, the sky from the cloud cover. Returns {word, falling, field} where `field` is the report field that
// decided (its source and time are the word's), plus the type, intensity and showers of what falls; or null when the
// report says none of it.
const WORD_OF_TYPE = {'freezing-rain': 'rain', 'freezing-drizzle': 'drizzle'};
export function weatherNow(report) {
  const {by, ...falling} = fallingNow(report) ?? {falling: false};
  if (report?.conditions?.value) return {word: report.conditions.value, field: 'conditions', ...falling};
  if (falling.falling) return {word: WORD_OF_TYPE[falling.type] ?? falling.type, field: 'precipitation', ...falling};
  const cover = report?.cloud?.cover;
  if (Number.isFinite(cover)) {
    return {word: cover >= 0.875 ? 'cloudy' : cover >= 0.3 ? 'partly-cloudy' : 'clear', field: 'cloud', falling: false};
  }
  return null;
}

// Whether a precipitation type belongs under a conditions word: freezing rain under rain, hail under a thunderstorm.
const KIND = {'freezing-rain': 'rain', 'freezing-drizzle': 'drizzle'};
function sameKind(type, conditions) {
  const kind = KIND[type] ?? type;
  if (conditions === 'thunderstorm') return kind === 'rain' || kind === 'hail';
  return kind === conditions || conditions === 'rain' && type === 'hail';
}

// A source key not yet in `sources`: the wanted one, else the first free numbered one.
export function freeKey(sources, wanted) {
  if (!(wanted in sources)) return wanted;
  let n = 1;
  while (`${wanted}${n}` in sources) n += 1;
  return `${wanted}${n}`;
}
const detail = ({intensity, shower}) => ({...(intensity ? {intensity} : {}), ...(typeof shower === 'boolean' ? {shower} : {})});

// A snow provider's reading (snow-report.js) as a report with only `snow`, so snow-only providers keep working.
export function fromSnowReading(reading, provider = reading?.provider ?? 'synop') {
  if (!reading) return null;
  const source = {provider, modelled: reading.modelled === true, fields: ['snow'],
    source: reading.source, attribution: reading.attribution};
  if (typeof reading.station === 'string') source.station = reading.station;
  if (finite(reading.lat) && finite(reading.lon)) Object.assign(source, {lat: reading.lat, lon: reading.lon});
  return checkReport({version: VERSION, sources: {snow: source},
    snow: {depth: reading.depth, cover: reading.cover, state: reading.state, time: reading.time, from: 'snow'}});
}

// Several reports as one: for each field the first report that has it wins. Source keys are renamed where they clash.
export function mergeReports(...reports) {
  const out = {version: VERSION, sources: {}};
  reports.filter(Boolean).forEach(report => {
    const names = {};
    for (const name of FIELDS) {
      const field = report[name];
      if (!field || out[name]) continue;
      if (!(field.from in names)) {
        const key = freeKey(out.sources, field.from);
        names[field.from] = key;
        out.sources[key] = {...report.sources[field.from], fields: []};
      }
      out[name] = {...field, from: names[field.from]};
    }
    for (const [from, key] of Object.entries(names)) out.sources[key].fields = report.sources[from].fields;
  });
  return out;
}

// WMO weather interpretation codes as Open-Meteo gives them (https://open-meteo.com/en/docs): the conditions word
// and, for precipitation, its type, intensity and whether it falls in showers. Null for an unknown code.
const WMO = {
  0: ['clear'], 1: ['clear'], 2: ['partly-cloudy'], 3: ['cloudy'], 45: ['fog'], 48: ['fog'],
  51: ['drizzle', 'drizzle', 'light'], 53: ['drizzle', 'drizzle', 'moderate'], 55: ['drizzle', 'drizzle', 'heavy'],
  56: ['drizzle', 'freezing-drizzle', 'light'], 57: ['drizzle', 'freezing-drizzle', 'heavy'],
  61: ['rain', 'rain', 'light'], 63: ['rain', 'rain', 'moderate'], 65: ['rain', 'rain', 'heavy'],
  66: ['rain', 'freezing-rain', 'light'], 67: ['rain', 'freezing-rain', 'heavy'],
  71: ['snow', 'snow', 'light'], 73: ['snow', 'snow', 'moderate'], 75: ['snow', 'snow', 'heavy'],
  77: ['snow', 'snow', 'light'],
  80: ['rain', 'rain', 'light', true], 81: ['rain', 'rain', 'moderate', true], 82: ['rain', 'rain', 'heavy', true],
  85: ['snow', 'snow', 'light', true], 86: ['snow', 'snow', 'heavy', true],
  95: ['thunderstorm', 'rain', 'moderate', true], 96: ['thunderstorm', 'hail', 'light', true],
  97: ['thunderstorm', 'rain', 'heavy', true], 99: ['thunderstorm', 'hail', 'heavy', true],
};

export function wmoWeather(code) {
  const entry = Number.isInteger(code) ? WMO[code] : undefined;
  if (!entry) return null;
  const [conditions, type, intensity, shower] = entry;
  return {conditions, ...(type ? {type, intensity, shower: shower === true} : {})};
}

// Open-Meteo's current variables for the whole report, with the unit each must come in.
const OPEN_METEO = {temperature_2m: '°C', precipitation: 'mm', rain: 'mm', showers: 'mm', snowfall: 'cm',
  weather_code: 'wmo code', cloud_cover: '%', visibility: 'm', wind_speed_10m: 'm/s', wind_direction_10m: '°',
  wind_gusts_10m: 'm/s', snow_depth: 'm'};
const round = (value, digits = 2) => Math.round(value * 10 ** digits) / 10 ** digits;

function readOpenMeteo(answer, settings) {
  const current = answer?.current, units = answer?.current_units;
  if (!current || !units || !/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(current.time ?? '')) return null;
  const time = Date.parse(current.time + 'Z') / 1000;
  if (!finite(time)) return null;
  // A variable counts only in its expected unit and as a number.
  const get = name => units[name] === OPEN_METEO[name] && finite(current[name]) ? current[name] : null;
  const interval = positive(current.interval) ? current.interval : 900;
  const at = {time, from: 'om'}, report = {};
  const temperature = get('temperature_2m');
  if (temperature !== null) report.temperature = {value: temperature, ...at};
  const code = get('weather_code'), wmo = wmoWeather(code);
  // The code says what falls now, also when the 15-minute total is 0.
  if (wmo) {
    report.conditions = {value: wmo.conditions, raw: `wmo:${code}`,
      ...(wmo.type ? {type: wmo.type, intensity: wmo.intensity, shower: wmo.shower} : {}), ...at};
  }
  const amount = get('precipitation');
  if (amount !== null && amount >= 0) {
    const rate = round(amount * 3600 / interval);
    if (rate === 0) report.precipitation = {rate: 0, period: interval, ...at};
    else if (wmo?.type) {
      report.precipitation = {rate, type: wmo.type, intensity: wmo.intensity, shower: wmo.shower, period: interval, ...at};
    } else {
      // The code covers the last hour and may say nothing; the split of the amount tells the type.
      const snow = get('snowfall') ?? 0, rain = get('rain') ?? 0, showers = get('showers') ?? 0;
      const type = snow > 0 ? (rain + showers > 0 ? 'sleet' : 'snow') : 'rain';
      report.precipitation = {rate, type, ...(type === 'rain' ? {shower: showers > 0 && rain === 0} : {}),
        period: interval, ...at};
    }
  }
  const visibility = get('visibility');
  if (visibility !== null) report.visibility = {value: visibility, ...at};
  const speed = get('wind_speed_10m');
  if (speed !== null) {
    report.wind = {speed, direction: get('wind_direction_10m') ?? undefined, gust: get('wind_gusts_10m') ?? undefined,
      period: 3600, ...at};
  }
  const cloud = get('cloud_cover');
  if (cloud !== null) report.cloud = {cover: round(cloud / 100), ...at};
  const metres = get('snow_depth');
  if (metres !== null && metres >= 0) {
    const depth = round(metres * 100, 1), cover = coverOfDepth(depth);
    report.snow = {depth, cover, state: cover > 0 ? 'snow' : 'clear', ...at};
  }
  return checkReport({version: VERSION, sources: {om: {provider: 'open-meteo', modelled: true,
    lat: answer.latitude, lon: answer.longitude, fields: FIELDS, source: settings.source,
    attribution: settings.attribution}}, ...report});
}

// Full weather providers: like the snow providers in snow-report.js, each turns the city's settings into a request
// and the answer into a report. `fields` lists what it can fill.
export const reportProviders = {
  // Open-Meteo's current model values for one point, asked by the browser directly; CC BY 4.0, non-commercial.
  'open-meteo': {
    fields: FIELDS,
    settings(block, centre) {
      const lat = block.lat ?? centre?.lat, lon = block.lon ?? centre?.lon;
      if (!finite(lat) || !finite(lon)) return null;
      return {url: block.url ?? 'https://api.open-meteo.com/v1/forecast', lat, lon,
        attribution: block.attribution ?? 'Weather data by Open-Meteo.com', source: block.source ?? 'https://open-meteo.com/'};
    },
    request(settings, base) {
      const url = new URL(settings.url, base);
      url.searchParams.set('latitude', settings.lat.toFixed(4));
      url.searchParams.set('longitude', settings.lon.toFixed(4));
      url.searchParams.set('current', Object.keys(OPEN_METEO).join(','));
      url.searchParams.set('wind_speed_unit', 'ms');
      url.searchParams.set('timezone', 'GMT');
      return url.href;
    },
    read: readOpenMeteo,
  },
  // Any service answering this report as JSON, for example a city's own Worker. `url` may be relative to the site;
  // `station`, any identifier such as a WMO number or `vilniaus-ams`, is sent as ?station= when given.
  report: {
    fields: FIELDS,
    settings(block) {
      if (typeof block.url !== 'string' || !block.url) return null;
      return {url: block.url, ...(typeof block.station === 'string' && block.station ? {station: block.station} : {})};
    },
    request(settings, base) {
      const url = new URL(settings.url, base);
      if (settings.station) url.searchParams.set('station', settings.station);
      return url.href;
    },
    read: answer => checkReport(answer),
  },
};

// The city's settings from experience.weather.report, or null without a usable one. `centre` ({lat, lon}) is the
// default point of a point provider. Where experience.weather.snow is set too, it gives the snow and the report's
// snow is not drawn (`snow: false`).
export function reportSettings(experience, centre = null) {
  const block = experience?.weather?.report;
  const name = block?.provider ?? 'report', provider = reportProviders[name];
  const own = block && provider?.settings(block, centre);
  if (!own) return null;
  const hours = positive(block.hours) ? block.hours :
    block.hours && typeof block.hours === 'object' ? Object.fromEntries(Object.entries(block.hours)
      .filter(([key, value]) => (FIELDS.includes(key) || key === 'other') && positive(value))) : {};
  return {...own, provider: name, hours, snow: !experience.weather.snow,
    interval: Math.max(MIN_INTERVAL, Number.isFinite(block.interval) ? block.interval : 1800)};
}

const LONGEST_TIMER = 2 ** 31 - 1;

// What the snow shown comes from, for weatherReport(): the snow field with its source.
function snowDetails(report) {
  const {from, ...snow} = report.snow, source = report.sources[from] ?? {};
  const out = {live: true, provider: source.provider, ...snow, modelled: modelled(report, 'snow'),
    source: source.source, attribution: source.attribution};
  if (source.station) out.station = source.station;
  if (Number.isFinite(source.lat)) Object.assign(out, {lat: source.lat, lon: source.lon});
  return out;
}

// Poll the report provider every `interval` seconds, like followSnowReports (snow-report.js): the fields still valid
// go to setLiveWeather (weather.js) while the clock is live, and the report's snow replaces the calendar's unless the
// city's snow block gives it. A timer at the earliest field's expiry applies the report again, so every field drops
// on time, also without a city clock or between polls. An unreachable provider keeps the last report, whose fields
// carry their own validity. Only the snow is drawn for now. Returns {started, report, stop}.
export function followWeatherReports({settings, params, clock = null, fetch = globalThis.fetch,
  now = () => Date.now() / 1000, timers = globalThis, events = globalThis.document, base = globalThis.location?.href} = {}) {
  if (!settings || !liveSnowWanted(params)) return null;
  const provider = reportProviders[settings.provider];
  let answer = null, shown = false, timer = null, expiry = null, stopped = false;
  const report = () => freshReport(answer, now(), settings.hours);
  function apply() {
    timers.clearTimeout(expiry);
    expiry = null;
    const current = report();
    const usable = clock?.live !== false ? current : null;
    setLiveWeather(usable);
    if (settings.snow && usable?.snow) {
      setWeather({snow: usable.snow.cover}, snowDetails(usable));
      shown = true;
    } else if (shown) {
      clearWeather();
      shown = false;
    }
    const until = current && !stopped ? nextExpiry(answer, now(), settings.hours) : null;
    if (until !== null) {
      expiry = timers.setTimeout(function expire() {
        expiry = null;
        apply();
      }, Math.min(Math.ceil(Math.max(0, (until - now()) * 1000)), LONGEST_TIMER));
    }
  }
  async function poll() {
    try {
      const response = await fetch(provider.request(settings, base));
      if (!response.ok) throw Error(`weather provider ${response.status}`);
      answer = provider.read(await response.json(), settings);
    } catch (error) {
      console.warn('Weather report unavailable:', error?.message ?? error);
    }
    if (stopped) return;
    apply();
    timer = timers.setTimeout(poll, settings.interval * 1000);
  }
  events?.addEventListener('city-time-change', apply);
  const started = poll();
  return {
    started,
    report,
    stop() {
      stopped = true;
      timers.clearTimeout(timer);
      timers.clearTimeout(expiry);
      events?.removeEventListener('city-time-change', apply);
      setLiveWeather(null);
      if (shown) clearWeather();
      shown = false;
    },
  };
}
