// SPDX-License-Identifier: GPL-3.0-or-later
// Loading work in short turns, so that a touch is answered at once (game/README.md, "Answer a touch first").
// A touch is answered when the next frame is on the screen. While the map loads, one long task, or several short ones
// that follow each other without a frame between them, keep that frame waiting. So long work asks for a turn every few
// milliseconds, and after a press, a release or a key every pause waits until the frame that answers it has been drawn.
import {requestFrame, soon} from './gpu-upload.js';

let on = false, unanswered = false, unlisten = () => {};
// Loading goes in turns only between answerFirst() and loadingOver(): Survey mode, captures and benchmarks never start it.
export const inTurns = () => on;

// Behind the next frame, in a task of its own. A hidden page draws none (requestFrame), and a browser that holds its
// frames back must not hold the loading back: LATEST_MS at most.
const LATEST_MS = 250;
const drawn = () => new Promise(resolve => {
  requestFrame(() => setTimeout(resolve, 0));
  setTimeout(resolve, LATEST_MS);
});
const yieldTurn = () => globalThis.scheduler?.yield ? globalThis.scheduler.yield()
  : new Promise(resolve => on ? soon(resolve) : setTimeout(resolve, 0));

// Moves are left out: a drag sends one for every frame, and the city would load slowly under the finger.
export function answerFirst(target = globalThis) {
  on = true;
  const press = () => {
    if (unanswered) return;
    unanswered = true;
    drawn().then(() => { unanswered = false; });
  };
  const types = ['pointerdown', 'pointerup', 'click', 'keydown'];
  for (const type of types) target.addEventListener(type, press, {capture: true, passive: true});
  unlisten = () => { for (const type of types) target.removeEventListener(type, press, {capture: true}); };
}

// From here on tiles, programs and pauses take the plain path again, so panning costs what it did without turns. Work
// that is already in turns goes on to its end, and whoever waits for a frame still gets it (drawn).
export function loadingOver() {
  on = unanswered = false;
  unlisten();
}

// Let the browser run: whatever waits, or the frame that answers a touch.
export const pauseFrame = () => unanswered ? drawn() : yieldTurn();

// `await turn()` between two steps: it goes on at once until the turn is used up.
export function turns(sliceMs = 8, {pause = pauseFrame, clock = () => performance.now()} = {}) {
  let started = clock();
  return async () => {
    if (!unanswered && clock() - started < sliceMs) return;
    await pause();
    started = clock();
  };
}
