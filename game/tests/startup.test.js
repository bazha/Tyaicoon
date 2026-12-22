import test from 'node:test';
import assert from 'node:assert/strict';
import {downloadTotals, startupSummary, tileTotals} from '../src/startup.js';

const file = (transferSize, encodedBodySize, responseEnd = 10) => ({transferSize, encodedBodySize, decodedBodySize: encodedBodySize * 4, responseEnd});

test('downloads are split into cached, confirmed and downloaded files', () => {
  const totals = downloadTotals([file(0, 2048), file(300, 4096, 90), file(10540, 10240), {transferSize: undefined}, {transferSize: 0}]);
  assert.deepEqual(totals, {files: 5, from_cache: 1, revalidated: 1, unknown: 2, network_kb: 11, decoded_kb: 64, last_ms: 90});
  assert.equal(downloadTotals([]).files, 0);
});

test('tile steps are summed over the tiles ready before the scene was', () => {
  const tile = (name, startTime, duration, detail) => ({name, startTime, duration, detail});
  const totals = tileTotals([
    tile('tile 0,0', 100, 200, {compute: 40, make: 5, queued: 0}), tile('tile 1,0', 100, 400, {compute: 60, make: 6, queued: 45, uploadWait: 30, compileMs: 12}),
    tile('tile 2,0', 100, 5000, {compute: 60}), tile('water and fountains', 0, 9, null),
  ], 1000);
  assert.deepEqual(totals, {count: 2, first_ms: 300, last_ms: 500, compute_ms: 100, raster_ms: 0, assemble_ms: 11,
    queued_ms: 45, upload_wait_ms: 30, compile_ms: 12});
  assert.equal(tileTotals([]), null);
});

test('marks are listed in the order they happened and missing ones are left out', () => {
  const marks = {'first-frame': 900.4, 'scene-ready': 1500, 'modules-ready': 210.2};
  const clock = {
    getEntriesByType: type => type === 'navigation' ? [{type: 'reload', responseEnd: 31.7}]
      : type === 'resource' ? [{startTime: 5, ...file(0, 1024)}, {startTime: 2000, ...file(0, 1024)}] : [],
    getEntriesByName: name => name in marks ? [{startTime: marks[name]}] : [],
  };
  const summary = startupSummary({clock, marks: ['first-frame', 'scene-ready', 'modules-ready', 'water-built'], extra: {shader_programs: 58}});
  assert.equal(summary.navigation, 'reload');
  assert.deepEqual(Object.entries(summary.marks_ms), [['page-loaded', 32], ['modules-ready', 210], ['first-frame', 900], ['scene-ready', 1500]]);
  assert.equal(summary.downloads.page.files, 1, 'later requests are not part of the start');
  assert.equal(summary.tiles, null);
  assert.equal(summary.shader_programs, 58);
});
