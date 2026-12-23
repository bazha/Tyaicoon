// SPDX-License-Identifier: GPL-3.0-or-later
// What an aircraft is doing at a clock time, for the interface. Pure: no DOM, no three.js, nothing kept but a cache.
const DAY = 86400;
export const PHASES = Object.freeze(['approaching', 'landing', 'taxi-in', 'stand', 'overnight', 'pushback', 'taxi-out', 'takeoff', 'climb', 'resident']);
// An overnight stay reads as an ordinary turnaround while the arrival is unloaded and again before the departure.
export const SETTLE_S = 45 * 60, WAKE_S = 60 * 60;

const names = {approach: 'approaching', final: 'approaching', flare: 'landing', rollout: 'landing', exit: 'landing', parked: 'stand',
  pushback: 'pushback', lineup: 'taxi-out', 'takeoff-roll': 'takeoff', rotation: 'takeoff', climb: 'climb', turn: 'climb'};
const pose = {};
function phaseAt(trip, t) {
  const m = trip.sample(t, pose);
  return names[pose.phase] ?? (m.direction === 'arrival' ? 'taxi-in' : 'taxi-out');
}

const timelines = new WeakMap();
// [{phase, from, to}] in the trip's own seconds, found once per trip from its sampled phases.
export function timelineOf(trip) {
  let line = timelines.get(trip);
  if (line) return line;
  line = [];
  const add = (phase, from, to) => {
    if (!(to > from)) return;
    if (line.at(-1)?.phase === phase) line.at(-1).to = to;
    else line.push({phase, from, to});
  };
  if (trip.resident) add('resident', trip.start, trip.end);
  else {
    const scan = (from, to) => {
      let start = from, phase = phaseAt(trip, from);
      for (let t = from; t < to;) {
        const next = Math.min(to, t + 1), after = phaseAt(trip, next);
        if (after !== phase) {
          let lo = t, hi = next;
          while (hi - lo > .02) { const mid = (lo + hi) / 2; if (phaseAt(trip, mid) === phase) lo = mid; else hi = mid; }
          add(phase, start, hi);
          start = hi; phase = after;
        }
        t = next;
      }
      add(phase, start, to);
    };
    const [stop, leave] = trip.parked ?? [trip.end, trip.end];
    if (stop > trip.start) scan(trip.start, stop - .01);
    if (line.length) line.at(-1).to = stop;
    if (trip.overnight && leave - WAKE_S > stop + SETTLE_S) {
      add('stand', stop, stop + SETTLE_S);
      add('overnight', stop + SETTLE_S, leave - WAKE_S);
      add('stand', leave - WAKE_S, leave);
    } else add('stand', stop, leave);
    if (trip.end > leave) scan(leave + .01, trip.end);
    const after = line.findIndex(p => p.from === leave + .01);
    if (after > 0) line[after].from = leave;
  }
  timelines.set(trip, line);
  return line;
}

// The runway events of a trip in its own seconds: [{kind: 'landing' | 'takeoff', at, movement}].
export function runwayEvents(trip) {
  if (trip.resident) return [];
  const legs = trip.legs ?? [trip.m];
  return legs.map((m, i) => ({kind: m.direction === 'arrival' ? 'landing' : 'takeoff', at: m.time + (i ? (trip.nights ?? (trip.overnight ? 1 : 0)) * DAY : 0), movement: m}));
}

// aircraft: {trip, offset}, such as the `target` of a service bucket row or of `service.aircraftOf(movement, seconds)`.
// Returns {phase, step, since, change: {phase, at} | null, next: {kind, at} | null}, or null when it is not in the scene.
// `change` is the next phase; `next` the next landing or take-off of this aircraft. All times are on the clock of
// `seconds`: below 0 is yesterday, 86400 and above is tomorrow. `step` is the caller's turnaround label, passed through at the stand.
export function flightActivity(aircraft, seconds, {step = null} = {}) {
  const {trip, offset = 0} = aircraft ?? {}, t = seconds - offset;
  if (!trip || !(t >= trip.start && t <= trip.end)) return null;
  const line = timelineOf(trip);
  const i = line.findIndex(p => t < p.to), now = line[i < 0 ? line.length - 1 : i], after = i < 0 ? null : line[i + 1];
  const event = runwayEvents(trip).find(e => e.at > t);
  return {phase: now.phase, step: now.phase === 'stand' ? step : null, since: trip.resident ? null : now.from + offset,
    change: after ? {phase: after.phase, at: after.from + offset} : null,
    next: event ? {kind: event.kind, at: event.at + offset} : null};
}
