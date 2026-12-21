// SPDX-License-Identifier: GPL-3.0-or-later
// The share of the ground covered for a snow depth, where nothing else tells it (docs/WEATHER.md). A thin layer,
// above all a modelled one, lies in patches: below SNOW_TRACE_CM nothing shows, from there the cover starts at
// SNOW_FIRST_COVER and rises linearly to the whole ground at SNOW_FULL_CM. No dependencies: the edge adapter
// (deploy/live-snow.js) uses it too.
export const SNOW_TRACE_CM = 0.5;
export const SNOW_FIRST_COVER = 0.25;
export const SNOW_FULL_CM = 5;

export function coverOfDepth(depth) {
  if (!(depth >= SNOW_TRACE_CM)) return 0;
  if (depth >= SNOW_FULL_CM) return 1;
  return SNOW_FIRST_COVER + (1 - SNOW_FIRST_COVER) * (depth - SNOW_TRACE_CM) / (SNOW_FULL_CM - SNOW_TRACE_CM);
}
