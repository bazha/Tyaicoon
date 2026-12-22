// SPDX-License-Identifier: GPL-3.0-or-later
// Workers that never start. A script that cannot be loaded is reported once, to the handler set at that moment, and a
// script that never arrives is not reported at all. A message posted to such a worker waits for ever.

// Long enough for a script of a few hundred kilobytes on a very slow connection.
export const START_MS = 60000;

// Reports a worker that has sent nothing after `patience` as failed. The worker says {ready: true} once its script runs.
export function watchStart(worker, patience = START_MS) {
  const timer = setTimeout(() => worker.onerror?.({message: 'Worker did not start'}), patience);
  timer.unref?.();
  for (const type of ['message', 'error']) worker.addEventListener?.(type, () => clearTimeout(timer), {once: true});
  return worker;
}

// A worker started before anyone needs it. One that fails meanwhile is forgotten: take() then starts a fresh one.
export function warmStart(create) {
  let worker = null;
  return {
    warm() {
      if (worker) return;
      const started = worker = create();
      started.onerror = started.onmessageerror = () => {
        started.terminate();
        if (worker === started) worker = null;
      };
    },
    // The caller sets its own handlers in the same task, so no failure falls between the two.
    take() {
      const taken = worker ?? create();
      worker = null;
      return taken;
    },
    release() {
      worker?.terminate();
      worker = null;
    },
  };
}
