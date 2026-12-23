// SPDX-License-Identifier: GPL-3.0-or-later
// The minute after a release: files that answer 404 for a while, and 404s a browser keeps.
import test from 'node:test';
import assert from 'node:assert/strict';
import {fetchNamed, fetchPatiently} from '../src/named-fetch.js';
import {guardAssets, STYLE_WAITS_S} from '../src/asset-guard.js';
import {decide} from '../src/version-check.js';

// A browser's cache that keeps every answer, in front of a host whose `missing` files answer 404.
function browser(missing, held = {}) {
  const kept = new Map(Object.entries(held)), asked = [];
  const answer = status => ({status, ok: status === 200, arrayBuffer: async () => new ArrayBuffer(1)});
  return {asked, kept, missing, async fetch(url, {cache} = {}) {
    if (cache === 'only-if-cached') { if (!kept.has(url)) throw new TypeError('Failed to fetch'); return answer(kept.get(url)); }
    if (!cache && kept.has(url)) return answer(kept.get(url));
    asked.push(url);
    kept.set(url, missing.has(url) ? 404 : 200);
    return answer(kept.get(url));
  }};
}
const use = (t, web) => t.mock.method(globalThis, 'fetch', web.fetch);

test('a kept 404 of a named file is asked for again past the cache, and the new answer is kept', async t => {
  const web = browser(new Set(), {'/tile-a': 404});
  use(t, web);
  assert.equal((await fetchNamed('/tile-a')).status, 200);
  assert.equal((await fetchNamed('/tile-a')).status, 200);
  assert.deepEqual(web.asked, ['/tile-a']);
});

test('a file asked for once in a visit is waited for', async t => {
  const web = browser(new Set(['/traffic']));
  use(t, web);
  setTimeout(() => web.missing.clear(), 15);
  assert.equal((await fetchPatiently('/traffic', {}, [.005, .005, .02])).status, 200);
  web.missing.add('/gone');
  assert.equal((await fetchPatiently('/gone', {}, [.001])).status, 404);
});

const HOST = 'http://town.test';
function page(t, web, {drawn = false} = {}) {
  t.mock.timers.enable({apis: ['setTimeout', 'setInterval']});
  const listeners = {}, body = {children: [], append(child) { this.children.push(child); }}, state = {reloads: 0, now: 0, drawn};
  const element = tag => ({tag, style: {}, setAttribute() {}, children: [], listeners: {}, textContent: '',
    append(child) { this.children.push(child); }, addEventListener(type, fn) { this.listeners[type] = fn; }, remove() { body.children = body.children.filter(x => x !== this); }});
  const store = new Map();
  const win = {document: {body, createElement: element}, fetch: web.fetch, setTimeout, setInterval, clearInterval,
    sessionStorage: {getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value)},
    performance: {now: () => state.now, getEntriesByName: () => state.drawn ? [{}] : []}, location: {href: HOST + '/', reload() { state.reloads++; }},
    addEventListener: (type, fn) => { listeners[type] = fn; }, Worker: class extends EventTarget {}};
  guardAssets(win, {needed: ['/index.js', '/three.js', '/index.css'], others: ['/worker.js', '/late.js'], words: {updating: 'updating', slow: 'slow', reload: 'reload'}});
  // A style sheet as the browser treats it: each link asks once and fires load or error.
  const style = (href, statusOf) => {
    const asked = [];
    const link = () => ({tagName: 'LINK', rel: 'stylesheet', href, isConnected: true, cloneNode: link,
      replaceWith(copy) { this.isConnected = false; ask(copy); }});
    const ask = target => { asked.push(state.now); setImmediate(() => listeners[statusOf(asked.length) === 200 ? 'load' : 'error']({target})); };
    ask(link());
    return asked;
  };
  const tick = async seconds => { for (let k = 0; k < seconds * 2; k++) { state.now += 500; t.mock.timers.tick(500); for (let i = 0; i < 8; i++) await Promise.resolve(); await new Promise(resolve => setImmediate(resolve)); } };
  return {win, state, listeners, body, tick, style, fail: () => listeners.error({target: {tagName: 'SCRIPT', src: HOST + '/index.js'}})};
}

test('a page whose script or an import of it is held as a 404 heals itself and starts again', async t => {
  const web = browser(new Set(), {'/index.js': 200, '/three.js': 404, '/late.js': 404});
  const {state, fail, tick} = page(t, web);
  fail();
  await tick(1);
  assert.equal(state.reloads, 1);
  assert.ok([...web.kept.values()].every(status => status === 200));
});

test('while the files are not there the page says so, and it starts again once they are', async t => {
  const web = browser(new Set(['/index.js']));
  const {state, fail, tick, body} = page(t, web);
  fail();
  await tick(8);
  assert.equal(state.reloads, 0);
  assert.equal(body.children[0].textContent, 'updating');
  web.missing.clear();
  await tick(6);
  assert.equal(state.reloads, 1);
});

test('files that never come leave a message with a button, and a page never reloads for ever', async t => {
  const web = browser(new Set(['/index.js']));
  const {state, fail, tick, body} = page(t, web);
  fail();
  await tick(120);
  assert.equal(state.reloads, 0);
  assert.equal(body.children[0].textContent, 'slow');
  assert.equal(body.children[0].children[0].textContent, 'reload');
  web.missing.clear();
  for (let k = 0; k < 5; k++) { fail(); await tick(1); }
  assert.equal(state.reloads, 3);
});

test('a loading screen that lasts gets the message whatever the reason, and a drawn city never does', async t => {
  const slow = page(t, browser(new Set()));
  await slow.tick(62);
  assert.equal(slow.body.children[0].textContent, 'slow');
  slow.state.drawn = true;
  await slow.tick(1);
  assert.equal(slow.body.children.length, 0);
  t.mock.timers.reset();
  const web = browser(new Set(), {'/worker.js': 404, '/index.js': 200, '/three.js': 200});
  const fine = page(t, web, {drawn: true});
  await fine.tick(62);
  assert.equal(fine.body.children.length, 0);
  // Later it looks for kept 404s once, and asks the network for nothing else.
  assert.deepEqual(web.asked, ['/worker.js']);
});

for (const status of [404, 503]) test(`a style sheet that always answers ${status}, kept by nobody, is asked for a few times with growing pauses`, async t => {
  // The fetches of the guard leave nothing in the cache either (no-store).
  const {tick, style, body, state} = page(t, {async fetch(url, {cache} = {}) {
    if (cache === 'only-if-cached') throw new TypeError('Failed to fetch');
    return {status, ok: false, arrayBuffer: async () => new ArrayBuffer(1)};
  }});
  const asked = style(HOST + '/index.css', () => status);
  await tick(1);
  assert.ok(asked.length <= 3, `${asked.length} requests in the first second`);
  await tick(200);
  assert.equal(asked.length, 1 + STYLE_WAITS_S.length);
  const pauses = asked.slice(1).map((at, k) => at - asked[k]);
  assert.ok(pauses.every((ms, k) => ms >= 1000 * STYLE_WAITS_S[k]), String(pauses));
  assert.equal(body.children[0].children[0].textContent, 'reload');
  assert.equal(state.reloads, 0);
  // The first picture does not take the button away: the page is still without its styles.
  state.drawn = true;
  await tick(2);
  assert.equal(body.children.length, 1);
});

test('a style sheet whose kept 404 cannot be mended gets one set of rounds, then the button', async t => {
  const {tick, style, body} = page(t, browser(new Set(['/late.js']), {'/late.js': 404}));
  const asked = style(HOST + '/index.css', () => 404);
  await tick(110);
  assert.equal(asked.length, 2);
  assert.equal(body.children[0].children[0].textContent, 'reload');
});

test('a style sheet that comes after two failures ends the tries, and a later failure starts with a full count', async t => {
  const {tick, style, body} = page(t, browser(new Set()));
  const asked = style(HOST + '/index.css', n => n < 3 ? 503 : 200);
  await tick(30);
  assert.equal(asked.length, 3);
  assert.equal(body.children.length, 0);
  const again = style(HOST + '/index.css', () => 503);
  await tick(100);
  assert.equal(again.length, 1 + STYLE_WAITS_S.length);
});

test('a script or style sheet that is not the page\'s own may fail: no message, no reload, no request', async t => {
  const web = browser(new Set());
  const {listeners, tick, state, body} = page(t, web);
  for (const src of ['https://counter.test/beacon.min.js', HOST + '/cdn-cgi/added.js']) listeners.error({target: {tagName: 'SCRIPT', src}});
  listeners.error({target: {tagName: 'SCRIPT', src: ''}});
  listeners.error({target: {tagName: 'LINK', rel: 'stylesheet', href: 'https://fonts.test/a.css', isConnected: true}});
  await tick(20);
  assert.deepEqual([state.reloads, body.children.length, web.asked.length], [0, 0, 0]);
});

test('a worker whose script did not load has its kept answer replaced', async t => {
  const web = browser(new Set(), {'/worker.js': 404});
  const {win, tick, state} = page(t, web);
  new win.Worker('/worker.js').dispatchEvent(new Event('error'));
  await tick(1);
  assert.equal(web.kept.get('/worker.js'), 200);
  assert.equal(state.reloads, 0);
});

test('a location that still has the release before does not send the new page back', () => {
  const build = {commit: 'bbbbbbb', time: '2026-12-22T15:20Z'}, storage = {getItem: () => null, setItem() {}};
  assert.equal(decide({build, latest: {commit: 'aaaaaaa', time: '2026-12-22T14:00Z'}, storage}), 'current');
  assert.equal(decide({build, latest: {commit: 'ccccccc', time: '2026-12-22T16:00Z'}, storage}), 'reload');
});
