# SPDX-License-Identifier: GPL-3.0-or-later
"""The memory estimate of a leaf (harness/tile_memory.py)."""

import copy
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from test_tile_trim import ORIGIN, SIZE, feature, tile, wide_scene

from harness import tile_binary, tile_trim
from harness.ground_rebase import transfer
from harness.scene_tiles import Frame, load_bundle, reassemble
from harness.tile_memory import WEIGHTS, Ground, content, memory_bytes, parsed_bytes


class Estimate(unittest.TestCase):
    def record(self, **sections):
        return dict(dict(column=0, row=0, buildings=[], geography=[], vegetation=[], architecture=[], context=[]), **sections)

    def ground(self, merged=False, metres=2000):
        frame = Frame(ORIGIN, SIZE)
        return Ground(frame, frame.geographic([-metres, -metres, metres, metres]), merged)

    def test_the_ground_window_is_the_viewers(self):
        # geometry.js tileGround: 64-texel blocks, one more on each side, of a raster of 2048 or 1.6 texels per metre.
        self.assertEqual(self.ground().texels([0, 0, 125, 125]), 192 * 192)
        self.assertEqual(self.ground(merged=True).texels([0, 0, 125, 125]), 384 * 384)
        self.assertEqual(self.ground(metres=600).texels([475, 475, 600, 600]), 320 * 320)
        self.assertEqual(self.ground(metres=600).texels([600, 0, 725, 125]), 0)

    def test_everything_in_a_tile_adds_to_its_cost(self):
        at = lambda *p: [[float(v) for v in Frame(ORIGIN, SIZE).unproject(*q)] for q in p]
        mesh = dict(kind="mesh", vertices=[[0, 0, 0], [1, 0, 0], [0, 1, 0]], faces=[[0, 1, 2]])
        house = feature("house", "Polygon", [at((0, 0), (9, 0), (9, 9), (0, 0))], height_m=6)
        tree = lambda i, **p: feature(f"t{i}", "Point", at((i, i))[0], **p)
        sections = dict(
            architecture=[dict(target="other", parts=[mesh, dict(kind="box", size=[1, 1, 1])])],
            buildings=[house],
            geography=[feature("lane", "LineString", at((0, 0), (30, 40)), kind="road"), feature("pond", "Polygon", [at((0, 0), (9, 0), (9, 9), (0, 0))], kind="water")],
            vegetation=[tree(1, form="lime"), tree(2, leaf_type="needleleaved"), tree(3, form="conifer"), tree(4)],
        )  # fmt: skip
        counts = content(self.record(**sections), self.ground())
        self.assertAlmostEqual(counts.pop("street_metres"), 50, 6)
        counts.pop("texels")
        self.assertEqual(
            counts,
            dict(ground_cells=0, mesh_vertices=3, extra_faces=0, other_parts=1, buildings=1, outline_points=3, street_points=2, other_features=1, extra_points=0, trees=4, tree_forms=3),
        )  # fmt: skip
        empty = memory_bytes(self.record(), b" " * 1000, self.ground())
        self.assertGreater(empty, 0)
        for name, value in sections.items():
            self.assertGreater(memory_bytes(self.record(**{name: value}), b" " * 1000, self.ground()), empty, name)
        # A house with a model of its own is drawn as the model.
        modelled = self.record(buildings=[house], architecture=[dict(target="house", parts=[])])
        self.assertEqual(content(modelled, self.ground())["buildings"], 0)
        # The file counts only as the record the page keeps of it.
        self.assertEqual(memory_bytes(self.record(), b" " * 200000, self.ground()) - memory_bytes(self.record(), b" " * 100000, self.ground()), 300000)

    def test_every_tile_of_a_bundle_has_one_and_the_manifest_gives_the_same_ground(self):
        with tempfile.TemporaryDirectory() as folder:
            tile(folder, wide_scene())
            manifest, tiles = load_bundle(folder)
            ground = Ground.of(manifest)
            self.assertGreater(len(tiles), 60)
            for entry, render, _ in tiles:
                self.assertIs(type(entry["memory_bytes"]), int)
                self.assertGreater(entry["memory_bytes"], 0)
                self.assertEqual(entry["memory_bytes"], memory_bytes(render, (Path(folder) / entry["file"]).read_bytes(), ground))

    def test_a_trimmed_tile_costs_what_it_did_but_for_its_file(self):
        with tempfile.TemporaryDirectory() as plain, tempfile.TemporaryDirectory() as cut:
            whole = tile(plain, wide_scene())["tiles"]
            trimmed = tile(cut, copy.deepcopy(wide_scene()), trim_tiles=True)["tiles"]
            for a, b in zip(whole, trimmed, strict=True):
                self.assertGreaterEqual(a["memory_bytes"], b["memory_bytes"])
                self.assertLessEqual(a["memory_bytes"] - b["memory_bytes"], 3 * (a["bytes"] - b["bytes"]))

    def test_a_large_and_mostly_empty_window(self):
        # A road along two sides of 1.2 x 1 km, on a 1 m grid as flat as a table: a few hundred kilobytes stand for a window
        # of more than a million heights, and the viewer keeps only those that are there.
        scene = wide_scene()
        scene["terrain"].update(rows=1001, columns=1201, elevations=[20] * (1001 * 1201))
        for options, sample in ((dict(trim_tiles=True), 8), (dict(trim_tiles=True, binary_tiles=tile_binary.settings(True)), 4)):
            with self.subTest(options), tempfile.TemporaryDirectory() as folder:
                tile(folder, scene, **options)
                manifest, tiles = load_bundle(folder)
                entry, render = next((e, r) for e, r, _ in tiles if (e["column"], e["row"]) == (-5, 3))
                window = render["terrain"]
                self.assertEqual((window["rows"], window["columns"]), (944, 1194))
                present = 944 * 1194 - window["absent"]
                data = (Path(folder) / entry["file"]).read_bytes()
                kept = tile_trim.window_bytes(tile_trim.block_runs(window), sample)
                self.assertGreaterEqual(kept, present * sample)
                self.assertLess(kept, 1.1 * present * sample)
                self.assertLess(kept, 944 * 1194 * 8 / 4)
                # In the estimate, once for the window that stays and at least once more for reading it.
                content_heap = sum(WEIGHTS[k][1] * n for k, n in content(render, Ground.of(manifest)).items())
                self.assertGreaterEqual(entry["memory_bytes"], content_heap + kept + 4 * present)
                self.assertGreaterEqual(parsed_bytes(render, data), kept + 4 * present)

    def test_a_mesh_of_many_faces_and_water_of_many_vertices_cost_more(self):
        ground, data = self.ground(), b" "
        model = lambda faces: self.record(architecture=[dict(target="a", parts=[dict(kind="mesh", vertices=[[0, 0, 0]] * 4, faces=[[0, 1, 2]] * faces)])])
        pond = lambda n: self.record(geography=[feature("pond", "Polygon", [[[0, 0]] * n], kind="water")])
        self.assertEqual(memory_bytes(model(8), data, ground), memory_bytes(model(1), data, ground))
        self.assertGreaterEqual(memory_bytes(model(100008), data, ground) - memory_bytes(model(8), data, ground), 23 * 100000)
        self.assertEqual(memory_bytes(pond(4), data, ground), memory_bytes(pond(16), data, ground))
        self.assertGreaterEqual(memory_bytes(pond(100016), data, ground) - memory_bytes(pond(16), data, ground), 38 * 90000)

    def test_a_ground_transfer_estimates_the_new_tiles(self):
        scene = wide_scene()
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            donor = copy.deepcopy(scene)
            donor["land_cover"]["features"] = donor["land_cover"]["features"][:1]
            for name, source, options in (("old", scene, {}), ("new", donor, dict(trim_tiles=True))):
                tile(root / name, source, **options)
                path = root / name / "scene.json"
                path.write_text(json.dumps(json.loads(path.read_text()) | {"details": []}))
            transfer(root / "old", root / "new", root / "out")
            manifest, tiles = load_bundle(root / "out")
            self.assertTrue(any(render["terrain"].get("absent") for _, render, _ in tiles))
            for entry, render, _ in tiles:
                self.assertEqual(entry["memory_bytes"], memory_bytes(render, (root / "out" / entry["file"]).read_bytes(), Ground.of(manifest)))
            self.assertEqual(reassemble(root / "out")[1]["land_cover"], reassemble(root / "new")[1]["land_cover"])

    def test_weights_are_positive_pairs(self):
        self.assertTrue(all(gpu > 0 and heap > 0 for gpu, heap in WEIGHTS.values()))


if __name__ == "__main__":
    unittest.main()
