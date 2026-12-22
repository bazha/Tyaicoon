import test from 'node:test';
import assert from 'node:assert/strict';
import {createTileBuilder} from '../src/tile-build.js';

// Workers that refuse every tile: replacing them does not depend on what they built.
test('tile workers are kept while the opening view builds and replaced again afterwards', async t => {
  const previous = globalThis.Worker;
  let started = 0;
  globalThis.Worker = class {
    constructor() { started++; }
    postMessage({id}) { queueMicrotask(() => this.onmessage({data: {id, error: 'not today'}})); }
    terminate() {}
  };
  t.after(() => { if (previous) globalThis.Worker = previous; else delete globalThis.Worker; });
  const builder = createTileBuilder({manifest: {}, workers: 1, recycleEvery: 2});
  t.after(() => builder.dispose());
  const build = async count => { for (let i = 0; i < count; i++) await builder.build({}, {bytes: new ArrayBuffer(8)}).catch(() => {}); };
  let opened;
  builder.holdRecycling(new Promise(resolve => { opened = resolve; }));
  await build(7);
  assert.equal(started, 1);
  opened();
  await new Promise(resolve => setImmediate(resolve));
  await build(5);
  assert.equal(started, 3);
});
