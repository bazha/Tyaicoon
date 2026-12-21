// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import {creditPeople} from '../scripts/lib/credit-people.mjs';

test('credits merge aliases and scopes, use latest roles and hide whole people', () => {
  const rows = [
    {scope: 'city', number: 8, login: 'OLD', role: 'Designed streets'},
    {scope: 'engine', number: 3, login: 'Maker', role: 'Old roofs'},
    {scope: 'engine', number: 9, login: 'maker', role: 'Built roofs'},
    {scope: 'city', number: 4, login: 'quiet', hidden: true},
    {scope: 'engine', number: 7, login: 'QUIET'},
    {scope: 'city', number: 2, login: 'helper'},
    {scope: 'engine', number: 6, login: 'dependabot[bot]'},
    {scope: 'city', number: 1, login: 'ignored'},
  ];
  assert.deepEqual(creditPeople(rows, {
    Maker: {aliases: ['old'], name: 'A. Maker', url: 'https://example.org/maker'},
    ignored: {hidden: true},
  }), {
    engine: [['Built roofs · Designed streets', 'A. Maker', 'https://example.org/maker']],
    city: [['City contributions · PR #2', 'helper', 'https://github.com/helper']],
  });
});

test('credits retain earlier details and bound combined roles', () => {
  const rows = [
    {scope: 'engine', number: 2, login: 'Maker', name: 'Public Name', url: 'https://example.org/maker', role: 'Engine work'},
    {scope: 'engine', number: 5, login: 'Maker'},
    {scope: 'city', number: 7, login: 'Maker', role: 'City work'},
  ];
  assert.deepEqual(creditPeople(rows).engine, [['Engine work · City work', 'Public Name', 'https://example.org/maker']]);
  assert.equal(creditPeople(rows, {maker: {role: 'Engine policy'}}).engine[0][0], 'Engine work · City work');
  const long = creditPeople([
    {...rows[0], role: 'a'.repeat(150)}, {...rows[2], role: 'b'.repeat(150)},
  ]).engine[0][0];
  assert.equal(long.length, 150);
  assert.ok(long.startsWith('a') && long.includes(' · b'));
  assert.deepEqual(creditPeople([{scope: 'city', number: 1, login: 'PublicMaker'}]).city[0],
    ['City contributions · PR #1', 'PublicMaker', 'https://github.com/PublicMaker']);
});

test('credits reject private or malformed public input', () => {
  const row = {scope: 'city', number: 1, login: 'artist'};
  for (const change of [
    {login: 'person@example.org'}, {scope: 'other'}, {number: 0},
    {name: 'person@example.org'}, {role: 'https://example.org'},
    {url: 'http://example.org'}, {url: 'https://user:pass@example.org'},
    {url: 'https://localhost'}, {url: 'https://example.org/?token=secret'},
  ]) assert.throws(() => creditPeople([{...row, ...change}]));
  assert.throws(() => creditPeople([row], {artist: {aliases: ['other']}, other: {}}));
  assert.throws(() => creditPeople([row], {artist: {name: 'person@example.org'}}));
});
