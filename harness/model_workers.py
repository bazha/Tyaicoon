# SPDX-License-Identifier: GPL-3.0-or-later
"""Compile the missing models of a district in a few processes.

A worker only gets work whose result depends on its code and its arguments alone (build_cache.py `portable`), so it makes what
this process would make. If anything goes wrong with a worker, this process makes all that is missing itself, in catalogue
order: that costs time, and an error of a recipe is raised here, the same one as in a build without workers.

Each worker has a pipe of its own. The pools of the standard library share one among their workers, and wait for ever if one
of them is killed while it sends a result.
"""

import contextlib
import os
import pickle
import signal
import sys
import time
from collections import deque
from functools import partial
from multiprocessing import get_context
from multiprocessing.connection import wait

from .build_cache import cached, find, load, portable, save, store
from .context import STARTED, engine_edited

START_AFTER_S = 0.5  # of compiling in this process: one edited house or a small district is done before a worker is up


def default_workers():
    """Half of the processors this process may use, at most 4. One if the build was called by another program: a worker runs
    the main module once more, and only our own commands are known to do nothing then."""
    spec = getattr(sys.modules["__main__"], "__spec__", None)
    if not spec or spec.name.partition(".")[0] != __package__:
        return 1
    return max(1, min(4, (getattr(os, "process_cpu_count", os.cpu_count)() or 1) // 2))


def _worker(pipe, started):
    signal.signal(signal.SIGINT, signal.SIG_IGN)  # Ctrl-C reaches the whole group, and the build then stops us
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(1))  # removes a file that is half written
    with contextlib.suppress(EOFError, OSError):  # the build is gone
        pipe.send(None)
        while True:
            pipe.send(_work(pipe.recv_bytes(), started))


def _work(job, started):
    """(result, None), or (None, what went wrong)."""
    try:
        receipt, make, args = pickle.loads(job)
        result = make(*args)
        # Asked last: every module loaded until now, by a recipe that imports late too, is then the one the build started with.
        if engine_edited(since=started):
            return None, "a file of the engine changed"
        if receipt:
            save(*receipt, result)
        return result, None
    except Exception as error:  # its class may not survive the way back
        return None, f"{type(error).__name__}: {error}"


class ModelWorkers:
    """`put` sets the parts of a model to `make(*args)`, now or later. All are set when the `with` block ends."""

    def __init__(self, context):
        self.root = getattr(context, "build_cache", None)
        self.limit = 1 if engine_edited() else getattr(context, "model_workers", 1)
        self.spent = self.count = 0
        self.missing = {}  # number -> the arguments of _make, in catalogue order
        self.waiting = deque()  # numbers no worker has yet
        self.busy = {}  # pipe -> the number its worker is at, None while it starts
        self.idle = []
        self.processes = []

    def put(self, model, function, inputs, make, *args):
        """`function` and `inputs` name the result in the build cache."""
        if self.limit < 2:
            model["parts"] = cached(self.root, function, inputs, partial(make, *args))
            return
        receipt = find(self.root, function, inputs)
        if receipt and (parts := load(*receipt)) is not None:
            model["parts"] = parts
        elif self.spent < START_AFTER_S or not portable(function):
            self._make(model, function, receipt, make, args)
        else:
            self.count += 1
            self.missing[self.count] = model, function, receipt, make, args
            self.waiting.append(self.count)
        if self.missing:
            self._exchange(0)

    def _make(self, model, function, receipt, make, args):
        started = time.perf_counter()
        model["parts"] = make(*args)
        store(receipt, function, model["parts"])
        self.spent += time.perf_counter() - started

    def _exchange(self, timeout=None):
        """Take back what is ready within this time, and give every idle worker the next model."""
        try:
            if self.waiting and not self.idle and len(self.processes) < self.limit:
                self._start()
            for pipe in wait(self.busy, timeout):
                answer, number = pipe.recv(), self.busy.pop(pipe)
                self.idle.append(pipe)
                if number is not None:
                    parts, fault = answer
                    if fault:
                        raise RuntimeError(fault)
                    self.missing.pop(number)[0]["parts"] = parts
            while self.waiting and self.idle:
                number, pipe = self.waiting.popleft(), self.idle.pop()
                self.busy[pipe] = number
                pipe.send_bytes(pickle.dumps(self.missing[number][2:]))
        except Exception as error:  # an EOFError without a text: a worker has died
            print(f"Model workers stopped ({str(error) or 'one has died'}). This process compiles the other models.", file=sys.stderr)
            self._stop()
            for work in self.missing.values():
                self._make(*work)
            self.missing.clear()

    def _start(self):
        # Fresh interpreters: a fork would copy the whole district, and is not safe beside threads.
        context = get_context("spawn")
        ours, theirs = context.Pipe()
        with theirs:  # closed here, so that the pipe ends with the worker
            process = context.Process(target=_worker, args=(theirs, STARTED), daemon=True)
            process.start()
        self.processes.append(process)
        self.busy[ours] = None

    def _stop(self):
        self.limit = 1
        for process in self.processes:
            process.terminate()
        for process in self.processes:
            process.join(5)
            process.kill()
            process.join()
        self.processes.clear()

    def __enter__(self):
        return self

    def __exit__(self, kind, error, trace):
        try:
            # After an error too: that of an earlier model comes first, as if they were made one by one.
            while self.missing and self.limit > 1 and (kind is None or issubclass(kind, Exception)):
                self._exchange()
        finally:
            self._stop()
