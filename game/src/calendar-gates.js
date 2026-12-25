// SPDX-License-Identifier: GPL-3.0-or-later
// What the city calendar decides for fountains and boats (the keys FOLLOWERS of a calendar entry, harness/calendar.py BINDINGS).
// Whoever draws one asks once for its gate and reads it again after each update. One that no entry names has no gate and keeps
// its own rule.
import {FOLLOWERS} from './city-calendar.js';

// A gate is {on}, one object per entry, so everything that follows an entry shares it. It is on while the entry stands and, if it
// has shows, one of them runs.
export function createCalendarGates(calendar) {
  const gates = new Map(), watchers = [];
  for (const kind of FOLLOWERS) for (const id of calendar?.followed(kind) ?? []) {
    if (!gates.has(id)) gates.set(id, {on: true});
  }
  return {
    // The gate of a thing, or null when no entry names it.
    of: (kind, id) => gates.get(calendar?.follows(kind, id)) ?? null,
    // Work out the gates at an instant of the city clock. Watchers hear of it only when one has changed.
    update(instant) {
      let changed = false;
      for (const [id, gate] of gates) {
        const {present, performances} = calendar.at(id, instant);
        const on = present && (performances.length > 0 || !calendar.hasShows(id));
        changed ||= on !== gate.on;
        gate.on = on;
      }
      if (changed) for (const watcher of watchers) watcher();
    },
    watch(watcher) { watchers.push(watcher); },
  };
}
