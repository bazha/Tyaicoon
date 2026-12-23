// SPDX-License-Identifier: GPL-3.0-or-later
// What the city calendar decides for things that have a drawing of their own: fountains, boats, the light of facades and
// advertising (the keys FOLLOWERS of a calendar entry, harness/calendar.py BINDINGS). Whoever draws such a thing asks once for
// its gate and reads it again after each update. A thing that no entry names has no gate and keeps its own rule.
import {FOLLOWERS} from './city-calendar.js';

// A gate is {key, on, level}, one object per entry, so everything that follows an entry shares it.
// - `on`: the entry stands and, if it has shows, one of them runs. For water.
// - `level`: 0 to 1, the share of its own light that a facade or an advertisement keeps. They already follow the dark, so a
//   rule that follows the street lamps gives only its cutoff and its level here, not the power of the lamps.
export function createCalendarGates(calendar) {
  const gates = new Map(), watchers = [];
  for (const kind of FOLLOWERS) for (const id of calendar?.followed(kind) ?? []) {
    if (!gates.has(id)) gates.set(id, {key: id, on: true, level: 1});
  }
  return {
    // The gate of a thing, or null when no entry names it.
    of: (kind, id) => gates.get(calendar?.follows(kind, id)) ?? null,
    // Work out the gates at an instant of the city clock. Watchers hear of it only when one has changed.
    update(instant) {
      let changed = false;
      for (const [id, gate] of gates) {
        const {present, lighting, performances} = calendar.at(id, instant);
        const on = present && (performances.length > 0 || !calendar.hasShows(id)), level = lighting ? lighting.level : Number(present);
        changed ||= on !== gate.on || level !== gate.level;
        gate.on = on;
        gate.level = level;
      }
      if (changed) for (const watcher of watchers) watcher();
    },
    watch(watcher) { watchers.push(watcher); },
  };
}
