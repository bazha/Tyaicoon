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

// A bus on a dry road: its top speed between two stops in m/s, and how fast it speeds up and slows down in m/s².
const BUS_TOP = 50 / 3.6, BUS_PULL = 1, BUS_BRAKE = 1;
const CATCH_UP = 1.25, MOST_LATE_S = 45;

// The top speed of a bus in this weather, also while it catches up after a queue. None on a dry road.
export const busTop = road => road.speed < 1 ? BUS_TOP * road.speed : Infinity;

// How many seconds of its timetable a bus covers in one second. `leg` is the way between two stops: the `seconds` that
// the timetable gives it and its `metres`. `left` are the planned seconds still to go on it, and `late` how far the
// weather has put the bus behind already. Where the timetable leaves enough time for the weather the bus is not slower,
// and makes up for what it has lost. The pace is even over the leg, so that it is on time again at a stop and not on the
// way. The plan never falls more than MOST_LATE_S behind.
export function busPace({seconds, metres}, left, late, road) {
  if (!(left > 0) || !(metres > 0) || late <= 0 && road.speed >= 1) return 1;
  const top = BUS_TOP * road.speed, ends = .5 / (BUS_PULL * road.power) + .5 / (BUS_BRAKE * road.brake);
  const needs = metres >= top * top * ends ? metres / top + top * ends : 2 * Math.sqrt(metres * ends);
  const pace = Math.min(Math.max(seconds / needs, road.speed), late > 0 ? CATCH_UP : 1);
  const then = Math.max(0, Math.min(MOST_LATE_S, late + left / pace - left));
  return left / (left + then - late);
}

// Factors from outside, such as a worker message: a missing or senseless one counts as a dry road.
export function asDrivingFactors(given) {
  const out = {};
  for (const key of Object.keys(CLEAR_ROAD)) out[key] = Number.isFinite(given?.[key]) && given[key] > 0 ? given[key] : 1;
  return out;
}
