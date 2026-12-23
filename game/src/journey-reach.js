// SPDX-License-Identifier: GPL-3.0-or-later
// Where one can really fly from an airport. `ask(airport)` resolves to whether a listed city can be reached. It is asked the
// first time an airport comes into view and again after ten minutes, one minute after a no. The answer is always what is
// known now, a no until the first yes: whoever asks acts at once or not at all, never when a late answer arrives.
export function createReach(ask, {changed = () => {}, now = Date.now} = {}) {
  const known = new Map();
  return airport => {
    const last = known.get(airport);
    if (!last || now() - last.at > (last.yes ? 600000 : 60000)) {
      const next = {at: now(), yes: last?.yes ?? false};
      known.set(airport, next);
      Promise.resolve().then(() => ask(airport)).then(yes => { next.yes = Boolean(yes); }, () => { next.yes = false; }).then(changed);
    }
    return known.get(airport).yes;
  };
}
