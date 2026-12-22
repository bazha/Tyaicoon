// Where the start of a visit went, for ?perf=report (perf-report.js) and scripted measurements. Everything here reads
// what the browser and the viewer recorded anyway (User Timing marks, the tile manager's measures, Resource Timing), so
// an ordinary visit pays only for the marks. No imports: the download worker uses downloadTotals() as well.

const round = value => Math.round(value);
const total = values => values.reduce((sum, value) => sum + (value ?? 0), 0);

// Requests by where they were answered. `transferSize` is 0 for a body taken from the browser's cache, and a few
// hundred bytes when the server only confirmed the cached copy. A browser without the field leaves them `unknown`.
export function downloadTotals(entries) {
  const totals = {files: 0, from_cache: 0, revalidated: 0, unknown: 0, network_kb: 0, decoded_kb: 0, last_ms: 0};
  for (const {transferSize, encodedBodySize = 0, decodedBodySize = 0, responseEnd = 0} of entries) {
    totals.files++;
    if (transferSize === undefined || (!transferSize && !decodedBodySize)) totals.unknown++;
    else if (!transferSize) totals.from_cache++;
    else if (transferSize < encodedBodySize) totals.revalidated++;
    totals.network_kb += (transferSize ?? 0) / 1024;
    totals.decoded_kb += decodedBodySize / 1024;
    totals.last_ms = Math.max(totals.last_ms, responseEnd);
  }
  for (const key of ['network_kb', 'decoded_kb', 'last_ms']) totals[key] = round(totals[key]);
  return totals;
}

// The tiles built until `until` (ms), from the `tile <key>` measures (tiles.js): when the first and the last were ready,
// and the sums of each step. `compute` and `raster` ran in workers; `assemble` on the main thread; `queued` is the time
// jobs waited for a free worker and `upload_wait` the frames the GPU uploads were spread over (both overlap).
export function tileTotals(measures, until = Infinity) {
  const tiles = measures.filter(({name, startTime, duration}) => name.startsWith('tile ') && startTime + duration <= until);
  if (!tiles.length) return null;
  const sum = key => round(total(tiles.map(({detail}) => detail?.[key])));
  const ends = tiles.map(({startTime, duration}) => startTime + duration);
  return {count: tiles.length, first_ms: round(Math.min(...ends)), last_ms: round(Math.max(...ends)),
    compute_ms: sum('compute'), raster_ms: sum('raster'), assemble_ms: sum('make'), queued_ms: sum('queued'),
    upload_wait_ms: sum('uploadWait'), compile_ms: sum('compileMs')};
}

// marks: the names to report, in order. extra: what only the viewer knows ({steps, workers, programs}). Times are ms
// from the start of the navigation; a mark that never happened is left out.
export function startupSummary({clock = globalThis.performance, marks = [], extra = {}} = {}) {
  const times = {};
  const page = clock.getEntriesByType('navigation')[0];
  if (page) times['page-loaded'] = round(page.responseEnd);
  for (const name of marks) {
    const entry = clock.getEntriesByName(name, 'mark')[0];
    if (entry) times[name] = round(entry.startTime);
  }
  const ordered = Object.fromEntries(Object.entries(times).sort((a, b) => a[1] - b[1]));
  const ready = times['scene-ready'] ?? Infinity;
  return {
    navigation: page?.type ?? null,
    marks_ms: ordered,
    tiles: tileTotals(clock.getEntriesByType('measure'), ready),
    downloads: {page: downloadTotals(clock.getEntriesByType('resource').filter(entry => entry.startTime <= ready))},
    ...extra,
  };
}
