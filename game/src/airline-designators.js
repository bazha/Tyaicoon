// SPDX-License-Identifier: GPL-3.0-or-later
// Who a flight number belongs to when the timetable gives no airline. A number begins with the two-character designator of the
// airline that sells the flight, which need not be the one that flies it, so all of this is Estimated.
// Designator: [code the aircraft is painted for, name]. General knowledge of public airline codes, checked by hand 2026-12-23;
// a study adds or replaces rows with `options.designators` (docs/FLIGHT-DAY.md).
export const designators = {
  AF: ['AFR', 'Air France'], AY: ['FIN', 'Finnair'], BA: ['BAW', 'British Airways'], BT: ['BTI', 'airBaltic'],
  D8: ['NAX', 'Norwegian'], DY: ['NAX', 'Norwegian'], EK: ['UAE', 'Emirates'], EW: ['EWG', 'Eurowings'], FR: ['RYR', 'Ryanair'],
  FZ: ['FDB', 'flydubai'], GW: ['GJT', 'GetJet Airlines'], HN: ['HST', 'Heston Airlines'], IB: ['IBE', 'Iberia'],
  KL: ['KLM', 'KLM'], LH: ['DLH', 'Lufthansa'], LO: ['LOT', 'LOT Polish Airlines'], LX: ['SWR', 'SWISS'], LY: ['ELY', 'EL AL'],
  OS: ['AUA', 'Austrian Airlines'], PC: ['PGT', 'Pegasus'], QR: ['QTR', 'Qatar Airways'], SK: ['SAS', 'Scandinavian Airlines'],
  SN: ['BEL', 'Brussels Airlines'], TK: ['THY', 'Turkish Airlines'], TP: ['TAP', 'TAP Air Portugal'], U2: ['EZY', 'easyJet'],
  U5: ['SEU', 'SkyUp MT'], VY: ['VLG', 'Vueling'], W6: ['WZZ', 'Wizz Air'],
};
// "OS917" gives OS and "U58931" U5: the third character of a two-character designator is already the number.
export const designatorOf = number => /^(?=.?[A-Z])[A-Z0-9]{2}(?=\d)/.exec(String(number ?? '').trim().toUpperCase())?.[0] ?? null;

// designator => [airline code or null, name or null], or null. What the timetable itself says about a designator comes first,
// where all its rows agree, then the study's table, then this one.
export function carrierLookup(flights, brands = {}, own = {}) {
  const said = new Map();
  for (const f of flights ?? []) {
    const key = designatorOf(f?.flight_number), label = f?.airline_name;
    const code = f?.airline ?? (label && Object.hasOwn(brands, label) ? brands[label] : null);
    if (!key || !code) continue;
    const known = said.get(key);
    if (!known) said.set(key, [code, label ?? null]);
    else if (known[0] !== code) said.set(key, [null, null]);
    else known[1] ??= label ?? null;
  }
  return key => {
    if (!key) return null;
    if (said.has(key)) return said.get(key)[0] ? said.get(key) : null;
    return (Object.hasOwn(own, key) ? own[key] : null) ?? (Object.hasOwn(designators, key) ? designators[key] : null);
  };
}
