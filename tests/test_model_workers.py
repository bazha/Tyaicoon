# SPDX-License-Identifier: GPL-3.0-or-later
"""Compiling the models of a fictional district in several processes."""

import contextlib
import functools
import io
import json
import multiprocessing
import os
import re
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import unittest
from dataclasses import dataclass
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from test_cli import CityCommands

from harness import build_cache, landmark_generic, model_workers
from harness.architecture import compile_architecture
from harness.context import ROOT
from harness.landmark_generic import GENERIC
from harness.landmark_model import draw
from harness.model_overlaps import settle


def half_a_result(pipe, started):
    """A worker that is killed while it sends."""
    pipe.send(None)
    pipe.recv_bytes()
    os.write(pipe.fileno(), struct.pack("!i", 1000) + b"partial")
    os._exit(1)


@dataclass
class Block:
    """A recipe with a state of its own. A dataclass that can be compared has no hash."""

    color: str

    def __call__(self, model, frame):
        model.box([0, 0, 0], [1, 1, 1], self.color)


class ModelWorkerTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.folder = Path(temporary.name)
        self.entries, self.buildings = [], []
        for k in range(12):
            ring = [[k, 0], [k + 0.0001, 0], [k + 0.0001, 0.0001], [k, 0]]
            self.buildings.append(dict(id=f"b{k}", properties={}, geometry=dict(type="Polygon", coordinates=[ring])))
            tier = dict(plan="square", width_m=4, height_m=5 + k, color="#eed8a6")
            tower = dict(tiers=[tier], cap=dict(kind="spire", height_m=5, color="#306360"))
            self.entries.append(
                dict(target=f"b{k}", recipe="tiered_tower", params=dict(towers=[tower]), evidence="Synthetic", sources=[])
            )
        self.enterContext(patch.object(model_workers, "START_AFTER_S", 0))
        self.log = io.StringIO()
        self.enterContext(contextlib.redirect_stderr(self.log))

    def context(self, workers, cache=None):
        return SimpleNamespace(
            config={"architecture_file": "models.json"},
            reference=self.folder.joinpath,
            bbox=[0, 0, 12, 1],
            model_workers=workers,
            build_cache=cache and self.folder / cache / "area" / ("e" * 64),
        )

    def build(self, workers, cache=None):
        (self.folder / "models.json").write_text(json.dumps(self.entries))
        models = compile_architecture(self.context(workers, cache), dict(features=self.buildings), dict(features=[]))
        self.assertEqual(multiprocessing.active_children(), [])
        return models

    def receipts(self, cache):
        return {p.name: p.read_bytes() for p in (self.folder / cache / "area" / "models").glob("*")}

    def test_a_callable_object_is_drawn_each_time_in_this_process(self):
        for recipe in (Block("#123456"), functools.partial(landmark_generic.tiered_tower)):
            self.assertFalse(build_cache.portable(recipe))
        for cache in (None, "cache"):
            for workers in (1, 2):
                for color in ("#123456", "#654321"):  # the state is part of the recipe, but in no key
                    recipe, model = Block(color), {}
                    with model_workers.ModelWorkers(self.context(workers, cache)) as pool:
                        pool.spent = 1
                        pool.put(model, recipe, [], draw, recipe, {})
                    self.assertEqual([p["color"] for p in model["parts"]], [color])
        self.assertEqual(self.receipts("cache"), {})
        self.assertEqual(self.log.getvalue(), "")

    def made_here(self):
        return patch.object(model_workers.ModelWorkers, "_make", autospec=True, side_effect=model_workers.ModelWorkers._make)

    def test_workers_change_neither_the_models_nor_their_order_nor_the_receipts(self):
        alone = self.build(1, "one")
        self.assertEqual([m["target"] for m in alone], [e["target"] for e in self.entries])
        with self.made_here() as made:
            self.assertEqual(self.build(3, "three"), alone)
            self.assertEqual(self.build(3), alone)
        self.assertEqual(made.call_count, 0)
        self.assertEqual(self.receipts("three"), self.receipts("one"))
        self.assertEqual(len(self.receipts("one")), len(self.entries))
        with patch.object(model_workers, "get_context", side_effect=AssertionError("a worker for nothing")):
            self.assertEqual(self.build(3, "one"), alone)
        self.assertEqual(self.log.getvalue(), "")

    def test_little_work_starts_no_worker(self):
        with patch.object(model_workers, "START_AFTER_S", 60), patch.object(model_workers, "get_context") as start:
            self.build(3)
        start.assert_not_called()

    def test_only_work_that_another_process_would_do_alike_is_sent(self):
        for function in (*GENERIC.values(), settle):
            self.assertTrue(build_cache.portable(function), function.__qualname__)

        def drawn(model, frame):
            model.box([0, 0, 0], [1, 1, 1], "#123456")

        for function in (drawn, functools.partial(landmark_generic.tiered_tower), build_cache.save, self.context):
            self.assertFalse(build_cache.portable(function))
        for entry in self.entries[3:5]:
            entry["recipe"] = "drawn"
        with patch.dict(GENERIC, drawn=drawn), self.made_here() as made:
            models = self.build(2)
        self.assertEqual([call.args[1]["target"] for call in made.call_args_list], ["b3", "b4"])
        self.assertEqual([len(m["parts"]) for m in models[3:5]], [1, 1])

    def test_the_first_error_in_the_catalogue_is_the_one_reported(self):
        self.entries[7]["params"]["towers"][0]["tiers"][0]["color"] = "red"
        self.entries[9]["recipe"] = "missing"  # found by this process, long before a worker draws the seventh
        errors = []
        for workers in (1, 3):
            with self.assertRaises(ValueError) as caught:
                self.build(workers)
            errors.append(str(caught.exception))
            self.assertEqual(multiprocessing.active_children(), [])
        self.assertIn("'red'", errors[0])
        self.assertEqual(*errors)

    def test_a_worker_that_dies_only_costs_time(self):
        alone = self.build(1)
        put = model_workers.ModelWorkers.put

        def and_kill(workers, model, *work):
            put(workers, model, *work)
            if model["target"] == "b5":
                for process in multiprocessing.active_children():
                    os.kill(process.pid, signal.SIGKILL)

        with patch.object(model_workers.ModelWorkers, "put", and_kill):
            self.assertEqual(self.build(2), alone)
        with patch.object(model_workers, "_worker", half_a_result):
            self.assertEqual(self.build(2), alone)
        self.assertEqual(self.log.getvalue().count("Model workers stopped"), 2, self.log.getvalue())

    def test_a_system_without_more_processes_builds_alone(self):
        alone = self.build(1)
        with patch.object(model_workers, "get_context", side_effect=OSError("no more processes")):
            self.assertEqual(self.build(3), alone)
        self.assertEqual(self.log.getvalue().count("no more processes"), 1)

    def test_the_default_leaves_half_of_the_processors_and_other_programs_alone(self):
        count = "process_cpu_count" if hasattr(os, "process_cpu_count") else "cpu_count"
        ours = SimpleNamespace(__spec__=SimpleNamespace(name="harness.cli"))
        for processors, expected in ((None, 1), (1, 1), (2, 1), (4, 2), (64, 4)):
            with patch.object(os, count, return_value=processors):
                with patch.dict(sys.modules, __main__=ours):
                    self.assertEqual(model_workers.default_workers(), expected)
                with patch.dict(sys.modules, __main__=SimpleNamespace()):
                    self.assertEqual(model_workers.default_workers(), 1)


class SmallEngineTests(unittest.TestCase):
    """Whole builds of a small engine of its own: the real modules of the cache and the workers, and one recipe."""

    SCRIPT = """
import sys, time
from pathlib import Path
from types import SimpleNamespace
from harness import context, model_workers
from harness.sample_recipe import draw
model_workers.START_AFTER_S = 0
models = [dict() for _ in range({count})]
root = Path("cache") / "town" / ("e" * 64) if {cached} else None
with model_workers.ModelWorkers(SimpleNamespace(build_cache=root, model_workers=2)) as workers:
    if {edit!r} is not None:
        while time.time_ns() <= context.STARTED + 10**7:
            pass
        Path("harness/sample_recipe.py").write_text({edit!r})
    for k, model in enumerate(models):
        workers.put(model, draw, k, draw, k)
    print("sent", flush=True)
print(*sorted({{model["parts"] for model in models}}), len(workers.missing))
"""

    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.folder = Path(temporary.name).resolve()
        (self.folder / "harness").mkdir()
        for name in ("__init__", "build_cache", "context", "city_defaults", "landmark_model", "model_workers"):
            shutil.copy(ROOT / "harness" / f"{name}.py", self.folder / "harness")

    def start(self, source, edit=None, count=20, cached=True):
        (self.folder / "harness/sample_recipe.py").write_text(source)
        # Workers share the output of the build, so reading it to the end waits for all of them.
        return subprocess.Popen(
            [sys.executable, "-B", "-c", self.SCRIPT.format(edit=edit, count=count, cached=cached)],
            cwd=self.folder, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, start_new_session=True,
        )

    def test_an_edit_before_the_workers_start_does_not_reach_the_build(self):
        blue, red = (f'def draw(k):\n    return "{color}"\n' for color in ("#0000ff", "#ff0000"))
        for edit in (blue, "def draw(", "import missing\n"):
            for cached in (True, False):
                with self.subTest(edit, cached=cached):
                    out, err = self.start(red, edit, cached=cached).communicate(timeout=60)
                    self.assertEqual(out.split(), ["sent", "#ff0000", "0"], err)
                    self.assertFalse((self.folder / "cache").exists())

    def test_a_late_import_of_an_edited_module_does_not_reach_the_build(self):
        # The process that builds has loaded the module already; a worker would load the new one.
        source = "from . import paint\n\ndef draw(k):\n    from .paint import COLOR\n    return COLOR\n"
        (self.folder / "harness/paint.py").write_text('COLOR = "#ff0000"\n')
        script = self.SCRIPT.replace("harness/sample_recipe.py", "harness/paint.py")
        with patch.object(self, "SCRIPT", script):
            out, err = self.start(source, 'COLOR = "#0000ff"\n').communicate(timeout=60)
        self.assertEqual(out.split(), ["sent", "#ff0000", "0"], err)
        self.assertRegex(err, "a file of the engine changed")

    def test_no_process_outlives_a_stopped_build(self):
        # A build that can still act stops its workers at once. Those of one that was killed finish the model they are at.
        source = "def draw(k):\n    for _ in range({}):\n        pass\n    return 'x'\n"
        endless, slow = source.format("10**15"), source.format("10**6")
        for sign, group, recipe in (
            (signal.SIGINT, True, endless),
            (signal.SIGINT, False, endless),
            (signal.SIGTERM, False, slow),
            (signal.SIGKILL, False, slow),
        ):
            with self.subTest(sign, group=group):
                build = self.start(recipe, count=5000)
                self.assertEqual(build.stdout.readline(), "sent\n")
                try:
                    (os.killpg if group else os.kill)(build.pid, sign)
                    out, err = build.communicate(timeout=30)
                finally:
                    with contextlib.suppress(ProcessLookupError):
                        os.killpg(build.pid, signal.SIGKILL)
                self.assertEqual(out, "")
                self.assertNotEqual(build.returncode, 0)


class CommandTests(CityCommands):
    def test_the_switch(self):
        self.build("orchard", "--model-workers", "1")
        for value in ("0", "-2", "many"):
            self.assertTrue(re.search("--model-workers", self.build("orchard", "--model-workers", value, success=False)))


if __name__ == "__main__":
    unittest.main()
