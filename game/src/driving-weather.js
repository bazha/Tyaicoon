// SPDX-License-Identifier: GPL-3.0-or-later
// How simulated drivers adapt to the weather the game shows (docs/WEATHER.md, "Driving in bad weather"). Factors on
// what each driver does on a dry road in clear air: target speed, time gap to the one in front, acceleration and
// comfortable braking. They are estimates. Nothing here reads a timetable, an observed position or measured congestion.
export const CLEAR_ROAD = Object.freeze({speed: 1, headway: 1, power: 1, brake: 1});

// The full effect of each: a wet carriageway, slush or ice on it, heavy rain in the air, and fog of 200 m or less. The
// speeds stay at the low end of the ranges that the US Federal Highway Administration gives for city streets, as those
// include the longer waits at junctions: 10 to 25 % less on wet pavement, 30 to 40 % on snow or slush, and 10 to 12 %
// less in low visibility on motorways (https://ops.fhwa.dot.gov/weather/roadimpact.htm).
const WET = {speed: .1, headway: .1, power: .1, brake: .15};
const SLUSH = {speed: .3, headway: .3, power: .35, brake: .45};
const SHOWER = {speed: .05, headway: .05, power: 0, brake: 0};
const FOG = {speed: .12, headway: .2, power: 0, brake: .1};

const share = x => Math.round(Math.max(0, Math.min(1, x || 0)) * 20) / 20;  // steps too small to see do not count as a change

// `wet`, `slush`, `drops` and `fog` from 0 to 1. The worse of the two surfaces decides the grip, the worse of the two
// veils how far one sees, and both add up.
export function drivingFactors({wet, slush, drops, fog} = {}) {
  const w = share(wet), s = share(slush), d = share(drops), f = share(fog), out = {};
  for (const key of Object.keys(CLEAR_ROAD)) {
    const grip = Math.max(WET[key] * w, SLUSH[key] * s), sight = Math.max(SHOWER[key] * d, FOG[key] * f);
    out[key] = key === 'headway' ? (1 + grip) * (1 + sight) : (1 - grip) * (1 - sight);
  }
  return out;
}

// Factors from outside, such as a worker message: a missing or senseless one counts as a dry road.
export function asDrivingFactors(given) {
  const out = {};
  for (const key of Object.keys(CLEAR_ROAD)) out[key] = Number.isFinite(given?.[key]) && given[key] > 0 ? given[key] : 1;
  return out;
}
