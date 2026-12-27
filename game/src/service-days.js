// A scene can bring the timetables of several kinds of day, such as Saturday and Sunday (docs/LIVE_TRANSIT.md, "Kinds
// of day"). Before anything else reads the scene, the one for the opening date takes the place of the scene's own, with
// the lane paths and setbacks made for it. Only its files are downloaded.
import {civilParts, clockFormatter, startInstant} from './start-time.js';

const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const COMPANIONS = ['transitJunctions', 'transitSetbacks'];

// The entry of scene.serviceDays for a date: one that names the date itself, else one for its weekday.
export function dayFor(days, date) {
  const weekday = WEEKDAYS[new Date(date + 'T12:00:00Z').getUTCDay()];
  return days.find(day => day.dates?.includes(date)) ?? days.find(day => day.weekdays?.includes(weekday)) ?? null;
}

// The scene with the timetable of the date it opens on. A fixed time without a date (?time=, screenshots, benchmarks)
// belongs to the scene's own date, so the scene stays as it is.
export function serviceDay(scene, {search = globalThis.location?.search ?? '', now = Date.now()} = {}) {
  const days = scene.serviceDays, spec = scene.clock;
  if (!Array.isArray(days) || !spec?.timeZone || !scene.liveTransit) return scene;
  const start = startInstant({spec, search, transit: true, now});
  const day = dayFor(days, civilParts(start.instant, clockFormatter(spec.timeZone)).date);
  if (!day?.liveTransit || day.liveTransit.date === scene.liveTransit.date) return scene;
  const next = {...scene, clock: {...spec, date: day.liveTransit.date}, liveTransit: {...scene.liveTransit, ...day.liveTransit}};
  // Files made for another timetable do not fit this one.
  delete next.liveTransit.crossings;
  if (day.liveTransit.crossings) next.liveTransit.crossings = day.liveTransit.crossings;
  for (const key of COMPANIONS) if (day[key]) next[key] = day[key]; else delete next[key];
  return next;
}
