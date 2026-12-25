import assert from 'node:assert/strict';
import test from 'node:test';

// A page with frames that the test draws itself.
let frames = [];
globalThis.requestAnimationFrame = callback => frames.push(callback);
const {answerFirst, inTurns, loadingOver, pauseFrame, turns} = await import('../src/turns.js');
const draw = () => { for (const callback of frames.splice(0)) callback(0); };
const settle = async () => { for (let i = 0; i < 4; i++) await new Promise(resolve => setTimeout(resolve, 0)); };
const page = new EventTarget(), press = (type = 'pointerdown') => page.dispatchEvent(new Event(type));
const finished = async promise => { let done = false; promise.then(() => { done = true; }); await settle(); return done; };

test('loading goes in turns only once it is asked to', () => {
  assert.equal(inTurns(), false);
  answerFirst(page);
  assert.equal(inTurns(), true);
});

test('a turn goes on until its time is used up', async () => {
  let now = 0, pauses = 0;
  const turn = turns(8, {clock: () => now, pause: async () => { pauses++; }});
  for (const [at, expected] of [[7, 0], [8, 1], [15, 1], [16, 2]]) {   // the next turn begins after the pause
    now = at;
    await turn();
    assert.equal(pauses, expected, `at ${at} ms`);
  }
});

test('after a press, work waits for the frame that answers it, and only for that one', async () => {
  assert.equal(await finished(pauseFrame()), true);   // no press: no frame needed
  press();
  const work = turns(1000)();
  assert.equal(await finished(work), false);
  draw();
  assert.equal(await finished(work), true);
  assert.equal(await finished(pauseFrame()), true);
});

test('moves of a drag do not hold the loading back', async () => {
  press('pointermove');
  assert.equal(await finished(pauseFrame()), true);
});

test('a press on every frame leaves the loading a step for every frame', async () => {
  const turn = turns();
  let steps = 0;
  const work = (async () => { while (steps < 5) { await turn(); steps++; } })();
  for (let i = 0; i < 5; i++) { press(); await settle(); draw(); await settle(); }
  assert.ok(steps >= 4, `${steps} steps in 5 frames`);
  await work;
});

test('neither a hidden page nor a browser that draws no frames stops the loading', async () => {
  globalThis.document = {hidden: true};
  press();
  assert.equal(await finished(pauseFrame()), true);
  delete globalThis.document;
  press();
  await pauseFrame();   // no draw(): the frame is given up after a quarter of a second
  await new Promise(resolve => setTimeout(resolve, 20));
  frames = [];
  assert.equal(await finished(pauseFrame()), true);
});

test('once loading is over a press holds nothing back, and work already in turns goes on to its end', async () => {
  press();
  const waiting = pauseFrame(), work = turns(1000)();
  loadingOver();
  assert.equal(inTurns(), false);
  const asked = frames.length;
  assert.equal(await finished(pauseFrame()), true);   // the press before it is forgotten
  press();
  assert.equal(await finished(pauseFrame()), true);   // and nobody listens for the next
  assert.equal(frames.length, asked);
  await Promise.all([waiting, work]);   // no draw(): given up after a quarter of a second
  loadingOver();   // a failed load can end twice
});

test('loading that is over leaves no listener behind', () => {
  const listeners = new Set(), key = (type, listener, {capture}) => `${type} ${capture}`;
  const target = {addEventListener: (...args) => listeners.add(key(...args)), removeEventListener: (...args) => listeners.delete(key(...args))};
  answerFirst(target);
  assert.equal(listeners.size, 4);
  loadingOver();
  assert.equal(listeners.size, 0);
});
