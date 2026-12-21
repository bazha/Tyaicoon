import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {createPackSource, packMember, tileFileUrl} from '../src/tile-pack.js';
import {createPrefetcher} from '../src/parent-prefetch.js';
import {createTileBuilder} from '../src/tile-build.js';
import {createTileManager} from '../src/tiles.js';

const encoder = new TextEncoder();

// A pack as harness/tile_packs.py writes it: `[` member `,` member ... `]`, with each member's [offset, length].
function makePack(files) {
  let text = '[', spans = [];
  files.forEach((file, i) => {
    const bytes = encoder.encode(file);
    spans.push([encoder.encode(text).length, bytes.length]);
    text += file + (i + 1 < files.length ? ',' : ']');
  });
  return {bytes: encoder.encode(text), spans};
}

const response = bytes => ({ok: true, status: 200, arrayBuffer: async () => bytes.slice().buffer});
const text = buffer => new TextDecoder().decode(buffer);
const memberUrl = (pack, [offset, length]) => `https://x.test/${pack}#bytes=${offset},${length}`;
const later = ms => new Promise(resolve => setTimeout(resolve, ms));
const deferred = () => { const out = {}; out.promise = new Promise((resolve, reject) => Object.assign(out, {resolve, reject})); return out; };

test('a packed entry names its files by the pack URL and byte range; a single entry by its own file', () => {
  const resolve = name => 'https://example.test/scene/' + name;
  const entry = {file: 'tile-1-2-aaaa.json', props: 'props-1-2-bbbb.json', pack: {file: ['pack-0-0-cccc.json', 1, 20], props: ['pack-0-0-dddd.json', 22, 5]}};
  assert.equal(tileFileUrl(entry, 'file', resolve), 'https://example.test/scene/pack-0-0-cccc.json#bytes=1,20');
  assert.equal(tileFileUrl(entry, 'props', resolve), 'https://example.test/scene/pack-0-0-dddd.json#bytes=22,5');
  assert.equal(tileFileUrl({file: 'tile-1-2-aaaa.json'}, 'file', resolve), 'https://example.test/scene/tile-1-2-aaaa.json');
  assert.deepEqual(packMember('https://example.test/scene/pack-0-0-cccc.json#bytes=22,5'),
    {pack: 'https://example.test/scene/pack-0-0-cccc.json', offset: 22, length: 5});
  assert.equal(packMember('https://example.test/scene/tile-1-2-aaaa.json'), null);
});

test('concurrent and following members share one download and come out byte for byte, each in a buffer of its own', async () => {
  const files = ['{"a":"ąę"}\n', '{"props":{}}\n', '{"b":[1,2,3]}\n', '{}\n'];
  const {bytes, spans} = makePack(files);
  assert.equal(JSON.parse(text(bytes)).length, 4);
  const requests = [];
  const source = createPackSource({fetch: async url => { requests.push(url); return response(bytes); }});
  const bodies = await Promise.all(spans.map(span => source.fetchMember(memberUrl('a.json', span))));
  assert.deepEqual(bodies.map(text), files);
  assert.ok(bodies.every((body, i) => body.byteLength === spans[i][1]), 'a member does not keep its pack alive');
  assert.equal(text(await source.fetchMember(memberUrl('a.json', spans[2]))), files[2]);
  assert.deepEqual(requests, ['https://x.test/a.json']);
  source.dispose();
});

test('a pack is released once its members have been taken and a short idle has passed', async () => {
  const {bytes, spans} = makePack(['{"a":1}\n', '{"b":2}\n']);
  let calls = 0;
  const source = createPackSource({idleMs: 20, fetch: async () => { calls++; return response(bytes); }});
  await Promise.all(spans.map(span => source.fetchMember(memberUrl('a.json', span))));
  assert.equal(source.bytes, bytes.length);
  await later(60);
  assert.equal(source.bytes, 0);
  assert.equal(source.size, 0);
  await source.fetchMember(memberUrl('a.json', spans[0]));
  assert.equal(calls, 2);
  source.dispose();
  assert.equal(source.size, 0);
});

test('idle packs stay within their byte limit, longest idle first; a pack in use is not touched', async () => {
  const {bytes, spans} = makePack(['{"a":1}\n', '{}\n']);
  const requests = [], slow = deferred();
  const source = createPackSource({idleBytes: 2 * bytes.length, fetch: async url => {
    requests.push(url.split('/').pop());
    if (url.endsWith('slow.json')) await slow.promise;
    return response(bytes);
  }});
  const waiting = source.fetchMember(memberUrl('slow.json', spans[0]));
  for (const name of ['a.json', 'b.json', 'a.json', 'c.json', 'a.json', 'b.json']) {
    await source.fetchMember(memberUrl(name, spans[0]));
    assert.ok(source.bytes <= 2 * bytes.length);
  }
  assert.deepEqual(requests, ['slow.json', 'a.json', 'b.json', 'c.json', 'b.json']);
  slow.resolve();
  assert.equal(text(await waiting), '{"a":1}\n');
  source.dispose();
  const none = createPackSource({idleBytes: bytes.length - 1, fetch: async () => response(bytes)});
  await none.fetchMember(memberUrl('large.json', spans[0]));
  assert.equal(none.bytes, 0, 'a pack over the limit goes with its last member');
});

test('a failed pack download fails its waiting members and is asked for again on the next try', async () => {
  const {bytes, spans} = makePack(['{"a":1}\n', '{}\n']);
  let calls = 0;
  const source = createPackSource({fetch: async () => (++calls === 1 ? {ok: false, status: 503} : response(bytes))});
  const results = await Promise.allSettled(spans.map(span => source.fetchMember(memberUrl('a.json', span))));
  assert.ok(results.every(result => /Tile request failed \(503\)/.test(result.reason?.message)));
  assert.equal(source.size, 0);
  assert.equal(text(await source.fetchMember(memberUrl('a.json', spans[0]))), '{"a":1}\n');
  assert.equal(calls, 2);
  await assert.rejects(source.fetchMember('https://x.test/a.json#bytes=5,5000'), /shorter/);
  assert.equal(source.size, 0);
  source.dispose();
});

test('a cancelled member leaves the shared download to the others; the last one cancels it', async () => {
  const {bytes, spans} = makePack(['{"a":1}\n', '{"b":2}\n']);
  const downloads = [];
  const source = createPackSource({fetch: (url, {signal}) => { const d = deferred(); downloads.push({...d, signal}); return d.promise; }});
  const cancelled = error => error.name === 'AbortError';
  const [first, second, third] = [0, 1, 2].map(() => new AbortController());
  const a = source.fetchMember(memberUrl('a.json', spans[0]), first.signal);
  const b = source.fetchMember(memberUrl('a.json', spans[1]), second.signal);
  first.abort();
  await assert.rejects(a, cancelled);
  assert.equal(downloads[0].signal.aborted, false);
  downloads[0].resolve(response(bytes));
  assert.equal(text(await b), '{"b":2}\n');
  const c = source.fetchMember(memberUrl('b.json', spans[0]), third.signal);
  third.abort();
  await assert.rejects(c, cancelled);
  assert.equal(downloads[1].signal.aborted, true);
  assert.equal(source.bytes, bytes.length, 'only the first pack is held');
  await assert.rejects(source.fetchMember(memberUrl('a.json', spans[0]), first.signal), cancelled);
  source.dispose();
});

test('the prefetcher starts every wanted member of a pack with the first, as one download among its limit', async () => {
  const members = [0, 1, 2].map(i => memberUrl('a.json', [1 + 10 * i, 9]));
  const started = [], jobs = new Map();
  const prefetcher = createPrefetcher({concurrency: 1, fetch: url => {
    started.push(url);
    const job = deferred();
    jobs.set(url, job);
    return job.promise;
  }});
  prefetcher.want([members[0], 'https://x.test/tile-1.json', members[1], 'https://x.test/tile-2.json']);
  assert.deepEqual(started, [members[0], members[1]]);
  assert.equal(prefetcher.loading, 1);
  prefetcher.want([members[0], 'https://x.test/tile-1.json', members[1], members[2]]);
  assert.deepEqual(started, [members[0], members[1], members[2]], 'a member wanted later joins the running download');
  for (const url of members.slice(0, 2)) jobs.get(url).resolve(new ArrayBuffer(9));
  await later(0);
  assert.equal(prefetcher.loading, 1);
  assert.equal(started.length, 3);
  jobs.get(members[2]).resolve(new ArrayBuffer(9));
  await later(0);
  assert.equal(started.at(-1), 'https://x.test/tile-1.json');
  assert.equal(prefetcher.loading, 1);
  assert.ok(prefetcher.ready(members));
  prefetcher.clear();
  assert.equal(prefetcher.loading, 0);
});

test('a parent whose packed input failed is tried again in the download worker, never in the tile worker', async t => {
  const {bytes, spans} = makePack(['{"a":1}\n', '{"b":2}\n']);
  const urls = spans.map(span => memberUrl('a.json', span));
  let calls = 0;
  const source = createPackSource({fetch: async () => (++calls === 1 ? {ok: false, status: 503} : response(bytes))});
  const posted = [];
  globalThis.Worker = class {
    constructor(url) { this.downloads = String(url).includes('parent-fetch-worker'); }
    postMessage(data) {
      if (!this.downloads) { posted.push(data); queueMicrotask(() => this.onmessage({data: {id: data.id, error: 'seen'}})); return; }
      if (data.url) source.fetchMember(data.url).then(buffer => this.onmessage({data: {id: data.id, buffer}}),
        error => this.onmessage({data: {id: data.id, error: error.message}}));
    }
    terminate() {}
  };
  t.after(() => { delete globalThis.Worker; source.dispose(); });
  const builder = createTileBuilder({manifest: {version: 3, origin: [0, 0], tile_size_m: 500, tiles: []}, workers: 1});
  t.after(() => builder.dispose());
  await assert.rejects(builder.buildParent({urls, level: 1, column: 0, row: 0, leaves: []}), /seen/);
  assert.deepEqual(posted.map(data => data.parent.buffers.map(text)), [['{"a":1}\n', '{"b":2}\n']]);
  assert.equal(calls, 2);
  assert.equal(text(await builder.fetchPacked(urls[1])), '{"b":2}\n');
  assert.equal(calls, 2);
});

test('the tile manager loads packed leaves from one pack, their properties when asked for, and retries a failed pack', async t => {
  const renders = [0, 1].map(column => JSON.stringify({version: 3, column, vegetation: [{id: `tree-${column}`}]}) + '\n');
  const props = [0, 1].map(column => JSON.stringify({vegetation: {[`tree-${column}`]: {properties: {column}}}}) + '\n');
  const packs = {'pack-0-0-render.json': makePack(renders), 'pack-0-0-props.json': makePack(props)};
  const place = (name, i) => [name, ...packs[name].spans[i]];
  const tiles = [0, 1].map(column => ({column, row: 0, file: `tile-${column}-0-x.json`, props: `props-${column}-0-x.json`, bytes: 100,
    pack: {file: place('pack-0-0-render.json', column), props: place('pack-0-0-props.json', column)}}));
  const manifest = {version: 3, kind: 'city-tiles', origin: [0, 0], bbox: [-.01, -.01, .01, .01], tile_size_m: 500, tiles};
  const requests = [];
  t.mock.method(globalThis, 'fetch', async url => {
    const name = String(url).split('/').pop();
    requests.push(name);
    return requests.length === 1 ? {ok: false, status: 500} : response(packs[name].bytes);
  });
  t.mock.method(console, 'error', () => {});
  const camera = new THREE.PerspectiveCamera(60, 1, 1, 2000);
  const manager = createTileManager({manifest, budgetBytes: 1e9, retryFailedMs: 1, hlod: false,
    builder: {async build(render) { return {group: new THREE.Group(), bytes: 10, render}; }, buildParent() { throw new Error('unexpected parent'); }}});
  t.after(() => manager.dispose());
  const target = new THREE.Vector3(500, 0, 250);
  camera.position.set(500, 600, 251);
  camera.lookAt(target);
  camera.updateMatrixWorld(true);
  for (let i = 0; i < 50 && manager.records.get('1,0').state !== 'built'; i++) {
    manager.update(camera, target, 1500);
    await manager.ready();
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  const [left, right] = ['0,0', '1,0'].map(key => manager.records.get(key));
  assert.equal(left.state, 'built');
  assert.equal(right.state, 'built');
  assert.equal(left.render.column, 0);
  assert.equal(right.render.column, 1);
  assert.ok(manager.stats().failed >= 1);
  assert.deepEqual(requests, ['pack-0-0-render.json', 'pack-0-0-render.json'], 'one failed and one shared download');
  const details = await manager.details(right.render.vegetation[0], null);
  assert.deepEqual(details.feature.properties, {column: 1});
  assert.deepEqual(requests.slice(2), ['pack-0-0-props.json'], 'properties are read when something is selected');
});

test('a bundle without packs requests its own files, as before', async t => {
  const tiles = [{column: 0, row: 0, file: 'tile-0-0-x.json', props: 'props-0-0-x.json', bytes: 100}];
  const manifest = {version: 3, kind: 'city-tiles', origin: [0, 0], bbox: [-.01, -.01, .01, .01], tile_size_m: 500, tiles};
  const requests = [];
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(String(url).split('/').pop());
    return new Response(String(url).includes('props-') ? '{"vegetation":{"tree":{"properties":{"kind":"oak"}}}}' : '{"version":3,"vegetation":[{"id":"tree"}]}');
  });
  const camera = new THREE.PerspectiveCamera(60, 1, 1, 2000);
  const manager = createTileManager({manifest, budgetBytes: 1e9, hlod: false,
    builder: {async build(render) { return {group: new THREE.Group(), bytes: 10, render}; }, buildParent() { throw new Error('unexpected parent'); }}});
  t.after(() => manager.dispose());
  const target = new THREE.Vector3(250, 0, 250);
  camera.position.set(250, 600, 251);
  camera.lookAt(target);
  camera.updateMatrixWorld(true);
  manager.update(camera, target, 1500);
  await manager.ready();
  const record = manager.records.get('0,0');
  assert.equal(record.state, 'built');
  assert.deepEqual((await manager.details(record.render.vegetation[0], null)).feature.properties, {kind: 'oak'});
  assert.deepEqual(requests, ['tile-0-0-x.json', 'props-0-0-x.json']);
});
