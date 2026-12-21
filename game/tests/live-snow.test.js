// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {bulletinFiles, chooseReading, FEED, parseBulletins, readingOrder, readSynop, reportSnow, request, snowGroup}
  from '../../deploy/live-snow.js';

// Synthetic bulletins in DWD's text layout (fixtures/synop-snow/README.md), read at 2026-01-20 15:00 UTC.
const folder = new URL('./fixtures/synop-snow/', import.meta.url);
const now = Date.UTC(2026, 0, 20, 15) / 1000;
const at = (day, hour) => Date.UTC(2026, 0, day, hour) / 1000;
const requested = [];
const get = async url => {
  requested.push(url);
  const name = url === FEED ? 'listing.html' : url.slice(FEED.length);
  return readFileSync(new URL(name, folder), 'utf8');
};
const read = (stations, options = {}) => {
  requested.length = 0;
  return readSynop({stations, hours: 24, now, get, ...options});
};

test('snow groups: the depth, the share of ground covered and an explicit zero', () => {
  assert.deepEqual(snowGroup('47024'), {depth: 24, cover: 1, state: 'snow', group: '47024'});
  assert.deepEqual(snowGroup('41998'), {depth: null, cover: 0.25, state: 'snow', group: '41998'});
  assert.deepEqual(snowGroup('46003'), {depth: 3, cover: 0.75, state: 'snow', group: '46003'});
  assert.deepEqual(snowGroup('4/015'), {depth: 15, cover: 1, state: 'snow', group: '4/015'});
  assert.deepEqual(snowGroup('4/998'), {depth: null, cover: 0.5, state: 'snow', group: '4/998'});
  // Without a state the depth decides (snow-depth.js): under 0.5 cm is clear, then a ramp to full cover at 5 cm.
  assert.deepEqual(snowGroup('40997'), {depth: 0, cover: 0, state: 'clear', group: '40997'});
  assert.deepEqual(snowGroup('4/001'), {depth: 1, cover: 0.25 + 0.75 / 9, state: 'snow', group: '4/001'});
  assert.equal(snowGroup('40003').cover, 0.25 + 0.75 * 2.5 / 4.5);
  assert.equal(snowGroup('4/005').cover, 1);
  // The observed state wins over the depth.
  assert.equal(snowGroup('41030').cover, 0.25);
  assert.equal(snowGroup('47001').cover, 1);
  assert.deepEqual(snowGroup('31001'), {depth: 0, cover: 0, state: 'clear', group: '31001'});
  // Silent: the ground state not given, the depth not measurable or missing.
  for (const group of ['3/001', '3////', '40999', '4////', '4/999', '40///', '4/000', '21061', '5////'])
    assert.equal(snowGroup(group), null, group);
});

test('only section 3 before the 5 groups speaks about snow', () => {
  // Section 1 has a 3PPPP and 4PPPP pressure; the radiation groups after 55SSS begin with 3 and 4 too.
  assert.equal(reportSnow('11560 82304 10012 20004 39950 40050 52010'.split(' ')), null);
  assert.equal(reportSnow('11560 82304 39950 40050 333 10093 55042 20000 30123 40999 91204'.split(' ')), null);
  assert.equal(reportSnow('11560 82304 333 31001 47003 55042'.split(' ')).depth, 3);
  assert.equal(reportSnow('11560 82304 333 31001 4//// 55042'.split(' ')).state, 'clear');
  assert.equal(reportSnow('11560 82304 333 10021 555 31001'.split(' ')), null);
});

test('bulletins give each land report its station and observation time', () => {
  const text = readFileSync(new URL('gda01-synop-202601200609.txt', folder), 'utf8');
  const reports = parseBulletins(text, at(20, 6) + 9 * 60, 'file');
  assert.deepEqual(reports.map(r => r.station), ['00101', '00102', '00103', '00105', '00106', '00109', '00107']);
  assert.ok(reports.every(r => r.time === at(20, 6) && r.source === 'file'));
  // The wind in knots adds 50 to the day.
  assert.equal(reports.at(-1).snow.group, '40997');
  // A report of the 31st read on the 1st belongs to the month before.
  const [late] = parseBulletins('SMXX01 XXXX 311800\nAAXX 31181\n00101 11560 82304 333 31001=', Date.UTC(2026, 1, 1, 0, 20) / 1000);
  assert.equal(late.time, Date.UTC(2026, 0, 31, 18) / 1000);
});

test('the files read are those of the synoptic hours within the window, newest first', () => {
  const listing = readFileSync(new URL('listing.html', folder), 'utf8');
  const names = options => bulletinFiles(listing, {now, hours: 24, terms: [0, 6, 12, 18], slot: 60, ...options}).map(f => f.name.slice(12, 24));
  assert.deepEqual(names(), ['202601201207', '202601200631', '202601200609', '202601191812']);
  assert.deepEqual(names({hours: 6}), ['202601201207']);
  assert.deepEqual(names({terms: [6], slot: 20}), ['202601200609']);
  assert.deepEqual(names({terms: [14]}), ['202601201403']);
});

test('a fresh explicit zero clears the snow and ends the search', async () => {
  const {reading, stations} = await read(['00101', '00102']);
  assert.equal(reading.station, '00101');
  assert.equal(reading.time, at(20, 6));
  assert.equal(reading.cover, 0);
  assert.equal(reading.depth, 0);
  assert.equal(reading.state, 'clear');
  assert.equal(reading.source, FEED + 'gda01-synop-202601200609.txt');
  assert.equal(stations[0].status, 'clear');
});

test('stale, silent and missing stations fall through to the next', async () => {
  const answer = await read(['00110', '00103', '00108', '00111', '00104', '00102']);
  assert.deepEqual(answer.stations.map(s => s.status), ['stale', 'silent', 'missing', 'missing', 'snow', 'snow']);
  assert.equal(answer.reading.station, '00104');
  assert.equal(answer.reading.time, at(20, 12));
  assert.equal(answer.reading.cover, 0.25);
  assert.equal(answer.reading.depth, null);
  assert.equal(answer.complete, true);
});

test('without any reading the calendar stays', async () => {
  const answer = await read(['00110', '00103', '00108', '00109', '00111']);
  assert.equal(answer.reading, null);
  assert.deepEqual(answer.stations.map(s => s.status), ['stale', 'silent', 'missing', 'silent', 'missing']);
  // A shorter window: the 06 UTC report of 00102 is too old and its file is not read.
  assert.equal((await read(['00102'], {hours: 6})).reading, null);
});

test('the newest report about snow counts, and a correction replaces its report', async () => {
  // 00106 is silent at 12 UTC; its 06 UTC report still holds.
  assert.equal((await read(['00106'])).reading.depth, 5);
  // 00105 was corrected (CCA) in a later file.
  const corrected = await read(['00105']);
  assert.equal(corrected.reading.depth, 12);
  assert.equal(corrected.reading.group, '47012');
  assert.equal(corrected.reading.source, FEED + 'gda01-synop-202601200631.txt');
});

test('a correction that withdraws the snow group withdraws the reading', async () => {
  // Review case: the 06:31 CCA says 4//// instead of 47012; the original 47010 must not win.
  const withdrawn = async url => url.endsWith('202601200631.txt')
    ? (await get(url)).replace('47012', '4////') : get(url);
  const answer = await read(['00105', '00101'], {get: withdrawn});
  assert.deepEqual(answer.stations.map(s => s.status), ['silent', 'clear']);
  assert.equal(answer.reading.station, '00101');
  assert.equal(answer.reading.cover, 0);
  // The same rule straight on reports: the report received last for an observation time stands.
  const snow = {depth: 10, cover: 1, state: 'snow', group: '47010'};
  const reports = [
    {station: '00201', time: now - 3600, snow, received: now - 3000, source: 'a'},
    {station: '00201', time: now - 3600, snow: null, received: now - 2000, source: 'b'},
  ];
  assert.equal(chooseReading(reports, ['00201'], {now, hours: 2}).reading, null);
  assert.equal(chooseReading(reports.slice().reverse(), ['00201'], {now, hours: 2}).reading, null);
});

test('a daily report nearly a window old is read within the request budget', async () => {
  // Review case: a file every five minutes, 05:45 UTC; the station reports only at 06 UTC, which yesterday's 06:10
  // file carries, valid 15 more minutes. Newest first, the 40 files would end before it.
  const late = Date.UTC(2026, 0, 21, 5, 45) / 1000;
  const names = [];
  for (let t = late - 25 * 3600; t <= late; t += 300) {
    const d = new Date(t * 1000).toISOString();
    names.push(`gda01-synop-${d.slice(0, 4)}${d.slice(5, 7)}${d.slice(8, 10)}${d.slice(11, 13)}${d.slice(14, 16)}.txt`);
  }
  const daily = 'gda01-synop-202601200610.txt';
  const fetched = [];
  const feed = async url => {
    fetched.push(url);
    if (url === FEED) return names.map(n => `<a href="${n}">${n}</a>`).join('\n');
    return url.endsWith(daily) ? 'SMXX01 XXXX 200600\nAAXX 20061\n00102 11458 72002 333 47024 55028=\n' : '';
  };
  const answer = await readSynop({stations: ['00102'], hours: 24, now: late, get: feed});
  assert.equal(answer.reading.depth, 24);
  assert.equal(answer.reading.time, at(20, 6));
  assert.ok(answer.files <= 40);
  assert.equal(answer.complete, false);
  assert.ok(fetched.includes(FEED + daily));
  // The first minutes after each term come first, newest first; then the rest of the slots.
  const files = bulletinFiles(names.map(n => `<a href="${n}">`).join(''), {now: late, hours: 24, terms: [0, 6, 12, 18], slot: 60});
  const order = readingOrder(files).map(f => f.name.slice(20, 24));
  assert.deepEqual(order.slice(0, 5), ['0020', '0015', '0010', '0005', '0000']);
  assert.equal(order.indexOf('0610'), 17);
});

test('reading stops once the first station is settled, or at the file limit', async () => {
  const first = await read(['00102', '00104']);
  assert.equal(first.reading.depth, 24);
  assert.equal(first.files, 3);
  assert.equal(requested.length, 4);
  assert.ok(!requested.some(url => url.endsWith('202601191812.txt')));
  const limited = await read(['00110', '00102'], {maxFiles: 1});
  assert.equal(limited.files, 1);
  assert.equal(limited.complete, false);
  assert.equal(limited.reading, null);
});

test('chooseReading works on reports from any source', () => {
  const snow = {depth: 2, cover: 1, state: 'snow', group: '47002'};
  const reports = [{station: '00201', time: now - 3600, snow, received: now, source: 'a'}];
  assert.equal(chooseReading(reports, ['00201'], {now, hours: 1}).reading, null);
  assert.equal(chooseReading(reports, ['00201'], {now, hours: 2}).reading.depth, 2);
});

test('requests name up to eight stations and a window of 1-72 hours', () => {
  assert.deepEqual(request('https://x.test/snow?stations=00101,00102&hours=12'), {stations: ['00101', '00102'], hours: 12});
  assert.deepEqual(request('https://x.test/snow', {STATIONS: '00103'}), {stations: ['00103'], hours: 24});
  for (const query of ['', '?stations=101', '?stations=00101&hours=0', '?stations=00101&hours=100',
    '?stations=' + Array(9).fill('00101').join(',')])
    assert.throws(() => request('https://x.test/snow' + query));
});
