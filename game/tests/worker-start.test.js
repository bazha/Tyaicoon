import test from 'node:test';
import assert from 'node:assert/strict';
import {createTileBuilder, warmTileDownloads} from '../src/tile-build.js';
import {workerFetch} from '../src/parent-prefetch.js';
import {START_MS, warmStart, watchStart} from '../src/worker-start.js';

// Stands in for the browser's Worker: answers once its script has run, and swallows every message when it never does.
function fakeWorkers(t) {
  const previous = globalThis.Worker, started = [];
  globalThis.Worker = class extends EventTarget {
    constructor(url) {
      super();
      this.kind = String(url).includes('parent-fetch') ? 'download' : 'tile';
      this.dead = this.closed = false;
      this.jobs = [];
      started.push(this);
    }
    emit(type, fields = {}) {
      const event = Object.assign(new Event(type, {cancelable: true}), fields);
      this.dispatchEvent(event);
      this[`on${type}`]?.(event);
    }
    fail(message = '') { this.dead = true; this.emit('error', {message}); }
    postMessage(data) {
      this.jobs.push(data);
      if (!this.dead) queueMicrotask(() => { if (!this.closed) this.emit('message', {data: {id: data.id, error: 'answered'}}); });
    }
    terminate() { this.closed = true; }
  };
  t.after(() => { if (previous) globalThis.Worker = previous; else delete globalThis.Worker; });
  return {started, tiles: () => started.filter(worker => worker.kind === 'tile'), downloads: () => started.filter(worker => worker.kind === 'download')};
}
const builderFor = (t, options = {}) => {
  const builder = createTileBuilder({manifest: {}, workers: 1, ...options});
  t.after(() => builder.dispose());
  return builder;
};
const build = builder => builder.build({}, {bytes: new ArrayBuffer(8)}).then(() => 'built', error => error.message);

test('a warm tile worker that failed before the pool took it is replaced', async t => {
  const {tiles} = fakeWorkers(t);
  warmTileDownloads();
  tiles()[0].fail();
  const builder = builderFor(t);
  assert.deepEqual(await Promise.all([build(builder), build(builder)]), ['answered', 'answered']);
  assert.equal(tiles().length, 2);
  assert.ok(tiles()[0].closed);
  assert.equal(tiles()[0].jobs.length, 0);
});

test('a warm worker that is well is the one the pool takes', async t => {
  const {tiles} = fakeWorkers(t);
  warmTileDownloads();
  const builder = builderFor(t);
  assert.equal(await build(builder), 'answered');
  assert.equal(tiles().length, 1);
});

test('a worker that fails between its adoption and its first job is replaced', async t => {
  const {tiles} = fakeWorkers(t);
  warmTileDownloads();
  const builder = builderFor(t);
  builder.startWorkers();
  tiles()[0].fail();
  assert.equal(await build(builder), 'answered');
  assert.equal(tiles().length, 2);
});

test('several failed workers in a row cost one job each, and the next one works', async t => {
  const {tiles} = fakeWorkers(t);
  warmTileDownloads();
  tiles()[0].fail();
  const builder = builderFor(t);
  const jobs = Promise.all([build(builder), build(builder), build(builder)]);
  tiles()[1].fail('first');
  tiles()[2].fail();
  assert.deepEqual(await jobs, ['first', 'Tile worker failed', 'answered']);
  assert.equal(tiles().length, 4);
});

test('an answer that cannot be read fails its job and frees the queue', async t => {
  const {tiles} = fakeWorkers(t);
  const builder = builderFor(t);
  const jobs = Promise.all([build(builder), build(builder)]);
  tiles()[0].closed = true;  // its answer is the unreadable one
  tiles()[0].emit('messageerror');
  assert.deepEqual(await jobs, ['Tile worker failed', 'answered']);
});

test('a late error of a worker already replaced leaves the others alone', async t => {
  const {tiles} = fakeWorkers(t);
  const builder = builderFor(t, {recycleEvery: 1});
  assert.equal(await build(builder), 'answered');
  const next = build(builder);
  tiles()[0].fail();
  assert.equal(builder.pending, 1);
  assert.equal(await next, 'answered');
});

test('the replacement after the opening view may fail too', async t => {
  const {tiles} = fakeWorkers(t);
  const builder = builderFor(t, {recycleEvery: 1});
  assert.equal(await build(builder), 'answered');
  const jobs = Promise.all([build(builder), build(builder)]);
  tiles()[1].fail('gone');
  assert.deepEqual(await jobs, ['gone', 'answered']);
});

test('a worker whose script never arrives counts as failed, one that has started may take its time', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const {tiles} = fakeWorkers(t);
  warmTileDownloads();
  tiles()[0].dead = true;
  const builder = builderFor(t);
  const jobs = Promise.all([build(builder), build(builder)]);
  t.mock.timers.tick(START_MS);
  assert.deepEqual(await jobs, ['Worker did not start', 'answered']);

  const slow = new Worker('slow');
  watchStart(slow).onerror = () => assert.fail('it had started');
  slow.emit('message', {data: {ready: true}});
  t.mock.timers.tick(START_MS);
});

test('the download worker is replaced when it fails, before and after it was taken', async t => {
  const {downloads} = fakeWorkers(t);
  const workers = warmStart(() => new Worker('parent-fetch-worker.js'));
  workers.warm();
  downloads()[0].fail();
  const fetchBody = workerFetch(workers.take);
  const lost = fetchBody('a');
  assert.equal(downloads().length, 2);
  downloads()[1].fail('offline');
  await assert.rejects(lost, /offline/);
  assert.equal(await fetchBody.report(), null);
  await assert.rejects(fetchBody('a'), /answered/);
  assert.equal(downloads().length, 3);
});
