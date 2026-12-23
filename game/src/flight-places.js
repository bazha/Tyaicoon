// SPDX-License-Identifier: GPL-3.0-or-later
// Readable names for a timetable. `schedule.places` (docs/FLIGHT-DAY.md) lists only the airports the timetable refers to:
// {columns: [iata, icao, city, country, name, label, basis], rows}. `basis` says where the city comes from (Observed in the
// source, Derived by rule or Override); a table without that column is accepted. An unknown code or an empty cell is null, never a guess.
const columns = ['iata', 'icao', 'city', 'country', 'name', 'label', 'basis'];
// Text that can be shown on a page: up to `max` code points, at least one of them not a space, and no control or format
// characters (bidirectional overrides among them), no line or paragraph separators and no letters, marks or symbols that show
// nothing (fillers, the empty Braille pattern, joiners, variation selectors). harness/flight_places.py `printable` is the same
// rule; tests/fixtures/plain-text.json holds both to it.
const hidden = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Zl}\p{Zp}\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u2800\u3164\ufe00-\ufe0f\uffa0\u{e0100}-\u{e01ef}]/u;
export const plainText = (v, max = 120) => typeof v === 'string' && v.length <= 2 * max && [...v].length <= max
  && !hidden.test(v) && /\P{Zs}/u.test(v);
const text = v => plainText(v);
const patterns = {iata: /^[A-Z]{3}$/, icao: /^[A-Z0-9]{4}$/, country: /^[A-Z]{2}$/, basis: /^(Observed|Derived|Override)$/};

let regions;
export function countryName(code) {
  if (typeof code !== 'string' || !patterns.country.test(code)) return null;
  try {
    regions ??= new Intl.DisplayNames(['en'], {type: 'region', fallback: 'none'});
    return regions.of(code) ?? null;
  } catch { return null; }
}

// Validate a places table and keep the rows whose code is in `codes` (all rows without it). Throws on a malformed table.
export function cleanPlaces(table, codes = null) {
  const named = columns.slice(0, table?.columns?.length === columns.length - 1 ? -1 : undefined);
  if (!table || !Array.isArray(table.rows) || JSON.stringify(table.columns) !== JSON.stringify(named))
    throw Error('Invalid places table');
  const seen = new Set(), rows = [];
  for (const row of table.rows) {
    if (!Array.isArray(row) || row.length !== named.length) throw Error('Invalid place');
    row.forEach((value, i) => {
      if (value !== null && !(patterns[columns[i]] ? typeof value === 'string' && patterns[columns[i]].test(value) : text(value)))
        throw Error('Invalid place ' + columns[i]);
    });
    const own = row.slice(0, 2).filter(Boolean);
    if (!own.length) throw Error('A place needs an airport code');
    if (own.some(code => seen.has(code))) throw Error('Duplicate place ' + own.join('/'));
    if (codes && !own.some(code => codes.has(code))) continue;
    own.forEach(code => seen.add(code));
    rows.push([...row]);
  }
  return {columns: named, rows};
}

const lookups = new WeakMap();
// (iata, icao) => {city, country, countryCode, name, label} or null. The three-letter code decides: it is the published one.
export function placeLookup(table) {
  if (!table) return () => null;
  if (!lookups.has(table)) {
    const byCode = new Map();
    for (const [iata, icao, city, countryCode, name, label] of cleanPlaces(table).rows) {
      const place = {city, country: countryName(countryCode), countryCode, name, label: label ?? city ?? name};
      for (const code of [iata, icao]) if (code) byCode.set(code, place);
    }
    lookups.set(table, (iata, icao) => (iata ? byCode.get(iata) : byCode.get(icao)) ?? null);
  }
  return lookups.get(table);
}

// Carrier code to its public label, where exactly one label of `options.brands` maps to it.
export function brandNames(brands) {
  const names = new Map();
  for (const [label, code] of Object.entries(brands ?? {})) names.set(code, names.has(code) ? null : label);
  return names;
}
