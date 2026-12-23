// SPDX-License-Identifier: GPL-3.0-or-later
// A call is a local, dated window onto a service. Nothing moves between disconnected windows.
const seconds = text => text.split(':').reduce((n, part) => n * 60 + Number(part), 0);
const clamp = t => Math.max(0, Math.min(1, t));

// Repetition is an explicitly simulated timetable, including weekends.
export const serviceMatches = (date, sourceDate, repeatDaily = false) =>
  Boolean(sourceDate && date && (repeatDaily === true || date === sourceDate));

export function timetable(profile) {
  return profile.calls.map(call => ({...call, arrival: seconds(call.arrival), departure: seconds(call.departure)}))
    .sort((a, b) => a.arrival - b.arrival);
}

// Adapted from zahhar/Tyaicoon, schaffhausen, game/src/station-trains.js (GPL-3.0-or-later).
// Use separate station approach and departure rates. These are estimates, not telemetry.
function runout(t, rate) {
  const cruise = 16, ramp = cruise / rate;
  return t <= ramp ? .5 * rate * t * t : .5 * cruise * ramp + cruise * (t - ramp);
}

// The same door spacing and crossing slots drive the people and the board.
export function passengerPlan(profile, call) {
  const count = call.pass ? 0 : Math.max(0, Math.min(36, Math.round(profile.crowd ?? 16)));
  const doors = ['730ml','flirt'].includes(call.family) ? [-26,-14,-6,6,14,26] :
    !call.regional && profile.consist?.style === 'dmu' && profile.consist.cars === 1 ? [-6.5, 6.5] : [-16,-4,4,16];
  const width = Math.max(1, profile.platformWidth ?? 3);
  const alightCount = call.kind === 'origin' ? 0 : call.kind === 'terminal' ? count : Math.ceil(count / 2);
  const crossSlot = Math.max(1.8, (1.1 + width * .64) * 1.2 / 1.75) + .2;
  return {count,doors,width,alightCount,boardCount:count-alightCount,crossSlot};
}

export function stationState(calls, time, dateMatches = true, profile = {}) {
  if (!dateMatches) return null;
  const call = calls.find(c => time >= c.arrival - 90 && time < c.departure + 40);
  if (!call) return null;
  const {arrival, departure, direction} = call;
  const before = arrival - time, after = time - departure;
  const offset = direction * (before > 0 ? -runout(before, .55) : after > 0 ? runout(after, .45) : 0);
  const doorOpen = clamp(Math.min(-before - 2, -after - 3) / 3);
  const {doors,alightCount:off,boardCount:on,crossSlot} = passengerPlan(profile,call);
  let phase = 'At platform';
  if (before > 0) phase = before > 24 ? 'Expected' : call.estimatedArrival ? 'Positioning' : 'Arriving';
  else if (after >= 0) phase = call.estimatedDeparture ? 'Leaving platform' : 'Departing';
  else if (after >= -6) phase = 'Doors closing';
  else if (on && after >= -8 - Math.ceil(on / doors.length) * crossSlot && after < -8) phase = 'Boarding';
  else if (off && before <= -5 && before > -6 - Math.ceil(off / doors.length) * 2.5) phase = 'Alighting';
  return {...call, time, offset, doorOpen, phase};
}

// Distance is measured on the mapped line, relative to the projected stopping point.
// The track orientation is fixed even for return trips so doors always face the platform.
export function stationTrack(profile, model) {
  const points = profile.track.map(p => model.project(p));
  const [sx, sz] = model.project(profile.stop);
  const edges = [];
  let length = 0, nearest = Infinity, stop = 0;
  for (let i = 1; i < points.length; i++) {
    const [x, z] = points[i-1], [ex, ez] = points[i];
    const len = Math.hypot(ex - x, ez - z);
    if (len < .001) continue;
    const dx = (ex - x) / len, dz = (ez - z) / len;
    const t = Math.max(0, Math.min(len, (sx-x)*dx + (sz-z)*dz));
    const gap = Math.hypot(x + t*dx - sx, z + t*dz - sz);
    if (gap < nearest) { nearest = gap; stop = length + t; }
    edges.push({x, z, dx, dz, at: length, end: length + len, yaw: Math.atan2(dx, dz)});
    length += len;
  }
  if (nearest > 3 || Math.min(stop, length - stop) < 44) throw Error('Station needs a mapped stop and 44 m of track on each side');
  function pose(offset, lateral = 0) {
    const s = stop + offset;
    const e = edges.find(edge => edge.end >= s) ?? edges.at(-1);
    const x = e.x + e.dx * (s - e.at) + lateral * e.dz;
    const z = e.z + e.dz * (s - e.at) - lateral * e.dx;
    return {x, z, yaw: e.yaw, y: model.elevation(x,z) + .34};
  }
  return {pose, start: -stop, end: length - stop};
}

// Lateral positions are metres in the fixed station frame, even on a return trip.
export function platformTrack(station, trackIndex = 0) {
  const offset = station.profile.tracks?.[trackIndex] ?? 0;
  if (!offset) return station.track;
  return {...station.track, pose:distance => station.track.pose(distance, offset)};
}
