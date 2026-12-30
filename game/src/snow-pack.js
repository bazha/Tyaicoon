// SPDX-License-Identifier: GPL-3.0-or-later
// Visual coverage only. Keep the reported depth, manual setting and ice model independent.
// Rates are illustrative fractions of full cover per elapsed hour, never measured snowfall.
import {weather, weatherMode} from './weather.js';

export function createSnowPack() {
  let mode = '', cover = 0, rate = 0, target = 0;
  let previousBase, pending, preview, melted = 0;
  function refresh(report, choice, flakes) {
    // The report follower delivers atmospheric fields and ground depth in two
    // synchronous notifications. Read the final pair together on the next tick.
    pending = {report, choice, flakes};
  }
  function update({report, choice, flakes}) {
    const base = weather.snow;
    const before = mode;
    const measured = weatherMode() === 'live' && report?.snow;
    const temp = report?.temperature?.value;
    const growing = flakes > 0 && temp <= 0;
    const melting = temp > 1;
    mode = '';
    preview = choice === 'settling' || choice === 'thaw';
    if (preview) {
      mode = choice;
      if (before !== 'settling' && before !== 'thaw') cover = choice === 'thaw' ? 0.9 : 0;
      target = choice === 'thaw' ? 0 : 1;
      rate = 1 / 28;
    } else if (!choice && measured) {
      // Always honour an explicit clear reading. Start directly at the first
      // observation and ease later positive steps without restarting on polls.
      mode = 'measured';
      if (before !== mode || base === 0) cover = base;
      target = base;
      rate = 1 / 45;
    } else if (!choice && weatherMode() === 'calendar' && Number.isFinite(temp) &&
        (growing || melting || before === 'estimated')) {
      if (before !== 'estimated' || base !== previousBase) cover = base;
      mode = 'estimated';
      rate = (growing ? flakes * 0.35 : melting ? Math.min(0.5, 0.04 * temp) : 0) / 3600;
      target = growing ? 1 : 0;
    } else {
      target = cover = base;
      rate = 0;
    }
    if (mode !== before && !(preview && (before === 'settling' || before === 'thaw'))) melted = 0;
    if (mode === 'estimated' && base !== previousBase) melted = 0;
    previousBase = base;
  }
  function tick(dt) {
    if (pending) {
      update(pending);
      pending = null;
    }
    if (cover !== target) {
      const step = Math.min(Math.max(0, dt), 1) * rate;
      const delta = Math.max(-step, Math.min(step, target - cover));
      cover += delta;
      // Build the sun/shade difference only as snow actually recedes. A new
      // snowfall fills the exposed patches first. Polls do not restart the thaw.
      melted = Math.max(0, melted - delta);
    }
    if (mode === 'measured' && cover <= target) melted = 0;
    const changing = mode === 'estimated' ? cover !== weather.snow : mode === 'measured' && cover !== target;
    const value = preview || changing ? Math.round(cover * 1000) / 1000 : null;
    // Limit contrast by both remaining snow and the amount already lost.
    // Measured transitions settle exactly on the new reading, including zero.
    const limit = mode === 'measured' ? Math.abs(cover - target) : cover;
    const melt = value === null ? 0 : Math.round(Math.min(melted, 0.32, limit, cover, 1 - cover) * 1000) / 1000;
    if (weather.simulatedSnow === value && weather.melt === melt) return false;
    weather.melt = melt;
    weather.simulatedSnow = value;
    return true;
  }
  return {refresh, tick, dispose() { weather.simulatedSnow = null; weather.melt = 0; }};
}
