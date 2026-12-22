import test from 'node:test';
import assert from 'node:assert/strict';
import {requestScene, takeSceneRequest} from '../src/scene-request.js';

const page = search => ({location: {search}, asked: [], fetch(url, options) { this.asked.push([url, options.cache]); return Promise.reject(new Error('offline')); }});

test('the page asks for its scene file once and hands the request to the viewer', async () => {
  const win = page('?time=12:00');
  requestScene(win, '/a/scene.json');
  assert.deepEqual(win.asked, [['/a/scene.json', 'no-cache']]);
  await assert.rejects(takeSceneRequest(win, '/a/scene.json'), /offline/);
  assert.equal(takeSceneRequest(win, '/a/scene.json'), null);
});

test('a scene named in the address is the one requested, and another file is not taken for it', () => {
  const win = page('?scene=/b/scene.json');
  requestScene(win, '/a/scene.json');
  assert.equal(win.asked[0][0], '/b/scene.json');
  assert.equal(takeSceneRequest(win, '/a/scene.json'), null);
});
