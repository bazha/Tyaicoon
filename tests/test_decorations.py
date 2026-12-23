# SPDX-License-Identifier: GPL-3.0-or-later
import json
import re
import shutil
import tempfile
import unittest
from pathlib import Path

from test_cli import CityCommands

from deploy.pack_scene import pack_scene
from deploy.scene_assets import decoration_references
from harness.context import ROOT
from harness.decorations import SQUARE_M, compile_decorations, hang

SQUARE = dict(properties=dict(kind="plaza"), geometry=dict(type="Polygon", coordinates=[[[-.002, -.002], [.002, -.002], [.002, .002], [-.002, .002], [-.002, -.002]]]))
SCENE = dict(bbox=[-.01, -.01, .01, .01], geography=dict(features=[SQUARE]),
             terrain=dict(bbox=[-.01, -.01, .01, .01], rows=2, columns=2, elevations=[100.0, 100.0, 104.0, 104.0]))
STAR = dict(bulbs=[dict(color="#ffffff", size_m=0.2, at=[[0, 0, 3]])])


def group(**changes):
    return {**{"id": "star", "from": "12-05", "to": "01-06", "models": dict(star=STAR), "sites": [dict(model="star", at=[0, 0])]}, **changes}


def compiled(*groups):
    return compile_decorations(dict(version=1, groups=list(groups)), SCENE)


class DecorationTests(unittest.TestCase):
    def test_a_site_stands_on_the_ground_or_on_the_paving_of_a_square(self):
        sites = [dict(model="star", at=[0, 0], turn_deg=30, standing_m=2), dict(model="star", at=[0, 0.005])]
        [(entry, content, source)] = compiled(group(sites=sites))
        self.assertEqual(entry, {"id": "star", "from": "12-05", "to": "01-06"})
        self.assertEqual(content["sites"], [["star", 0, 0, 2 + SQUARE_M + 2, 30], ["star", 0, 0.005, 1, 0]])
        self.assertEqual(source, {})

    def test_a_scene_without_terrain_is_flat(self):
        rows = compile_decorations(dict(version=1, groups=[group()]), dict(SCENE, terrain=None))
        self.assertEqual(rows[0][1]["sites"][0][3], SQUARE_M)

    def test_groups_have_independent_days(self):
        days = [("12-01", "01-06"), ("02-29", "02-29"), ("06-24", "06-24"), ("2026-12-05", "2027-01-06"), ("2028-02-29", "2028-02-29")]
        rows = compiled(*(group(**{"id": f"g{i}", "from": a, "to": b}) for i, (a, b) in enumerate(days)))
        self.assertEqual([(entry["from"], entry["to"]) for entry, _, _ in rows], days)

    def test_wrong_days_are_refused(self):
        for first, last, message in (
            ("12-01", "2027-01-06", "mixes"), ("2026-12-01", "01-06", "mixes"), ("2027-01-06", "2026-12-01", "ends before"),
            ("02-30", "03-01", "not in the calendar"), ("2027-02-29", "2027-03-01", "not in the calendar"),
            ("12-1", "12-24", "MM-DD or YYYY-MM-DD"), ("20261201", "20261224", "MM-DD or YYYY-MM-DD"), (1201, 1224, "MM-DD or YYYY-MM-DD"),
        ):
            with self.subTest(first=first, last=last), self.assertRaisesRegex(ValueError, message):
                compiled(group(**{"from": first, "to": last}))

    def test_a_string_hangs_between_its_posts(self):
        line = hang((0, 0, 5), (10, 0, 5), 0.5, 1)
        self.assertEqual((line[0], line[-1]), ([0, 0, 5], [10, 0, 5]))
        self.assertAlmostEqual(min(p[2] for p in line), 4.5)
        string = dict(path=[[0, 0], [0.0001, 0], [0.0002, 0]], height_m=5, sag_m=0.5, every_m=1, color="#ffffff", size_m=0.4)
        content = compiled(group(models={}, sites=[], strings=[string]))[0][1]
        self.assertEqual(content["sites"], [["string 0", 0, 0, 2 + SQUARE_M, 0]])
        self.assertEqual(len(content["models"]["string 0"]["bulbs"][0]["at"]), 2 * 3 * 10)

    def test_mistakes_are_refused(self):
        solid = dict(color="#ffffff", vertices=[[0, 0, 0], [1, 0, 0], [0, 1, 0]], faces=[[0, 1, 3]])
        for changes, message in (
            (dict(until="01-06"), "unknown keys: until"),
            (dict(id="../star"), "id of its own"),
            (dict(sites=[]), "no sites"),
            (dict(sites=[dict(model="moon", at=[0, 0])]), "no model 'moon'"),
            (dict(sites=[dict(model="star", at=[1, 0])]), "outside the area"),
            (dict(sites=[dict(model="star", at=[0, float("nan")])]), "finite"),
            (dict(sites=[dict(model="star", at=[0, 0], raise_m=1)]), "unknown keys: raise_m"),
            (dict(models=dict(star=dict(sparks=[]))), "unknown keys: sparks"),
            (dict(models=dict(star=dict(bulbs=[dict(color="white", size_m=1, at=[[0, 0, 0]])]))), "#rrggbb"),
            (dict(models=dict(star=dict(solids=[solid]))), "triangles of its own vertices"),
            (dict(strings=[dict(path=[[0, 0], [0.0001, 0]], height_m=5, every_m=0, color="#ffffff", size_m=0.4)]), "at least 0.05"),
            (dict(source=dict(url="https://example.org")), "needs a name"),
        ):
            with self.subTest(message=message), self.assertRaisesRegex(ValueError, re.escape(message)):
                compiled(group(**changes))
        with self.assertRaisesRegex(ValueError, "id of its own"):
            compiled(group(), group())

    def test_references_name_their_content(self):
        good = {"id": "star", "from": "12-05", "to": "01-06", "sha256": "ab" * 32, "file": "decorations-" + "ab" * 8 + ".json"}
        self.assertEqual(decoration_references(dict(decorations=[good])), [good])
        self.assertEqual(decoration_references({}), [])
        for wrong in (dict(good, file="../scene.json"), dict(good, file="decorations-" + "cd" * 8 + ".json"), dict(good, sha256="x"),
                      {k: v for k, v in good.items() if k != "to"}, "star"):
            with self.subTest(wrong=wrong), self.assertRaisesRegex(ValueError, "Invalid decoration"):
                decoration_references(dict(decorations=[wrong]))
        part = dict(at=[0, 0, 5], sha256=good["sha256"], file=good["file"])
        self.assertEqual(decoration_references(dict(decorations=[dict(good, parts=[part])]))[1:], [part])
        for parts in (part, ["star"], [dict(part, file="../scene.json")], [dict(part, sha256="x")], [dict(part, at=None)]):
            with self.subTest(parts=parts), self.assertRaisesRegex(ValueError, "Invalid decoration"):
                decoration_references(dict(decorations=[dict(good, parts=parts)]))


class DecorationBuildTests(CityCommands):
    def test_the_harbor_tree_outlasts_the_garland_through_packaging(self):
        self.build("harbor", "--tiles")
        tiles = self.output / "harbor-tiles"
        manifest = json.loads((tiles / "scene.json").read_text())
        days = {row["id"]: (row["from"], row["to"]) for row in manifest["decorations"]}
        self.assertEqual(days, {"square-tree": ("12-01", "01-06"), "quay-garland": ("12-06", "12-27"), "homes": ("12-06", "01-06")})
        files = {row["file"] for row in decoration_references(manifest)}
        self.assertEqual(len(files), 4)                 # one for each group and one for the homes of a square kilometre
        self.cli("package", tiles, "--out", self.root / "site")
        self.assertEqual({p.name for p in (self.root / "site/generated/harbor-tiles").glob("decorations-*")}, files)
        with tempfile.TemporaryDirectory() as temp:
            pack_scene(tiles, Path(temp) / "scene.zip")
            shutil.unpack_archive(Path(temp) / "scene.zip", temp)
            self.assertEqual({p.name for p in Path(temp).glob("decorations-*")}, files)
        (tiles / files.pop()).write_text("{}\n")
        self.assertIn("Checksum mismatch", self.cli("verify", tiles, success=False))

    def test_a_mistake_in_the_file_stops_the_build(self):
        project = self.root / "orchard"
        shutil.copytree(ROOT / "examples/orchard", project)
        area = json.loads((project / "area.json").read_text())
        (project / "area.json").write_text(json.dumps(area | dict(decorations_file="decorations.json")))
        (project / "decorations.json").write_text(json.dumps(dict(version=1, groups=[group(to="2027-01-06")])))
        self.assertIn("mixes a day of every year with a day of one year", self.build(project / "area.json", success=False))


if __name__ == "__main__":
    unittest.main()
