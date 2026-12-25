# SPDX-License-Identifier: GPL-3.0-or-later
"""A new season on a released city gives what a full export of the same city gives (docs/DEPLOY.md)."""

import contextlib
import copy
import io
import json
import shutil
import tempfile
import unittest
from pathlib import Path

from test_calendar_areas import STAR, build, read, study

from deploy.scene_assets import calendar_area_files, read_calendar_areas, startup_assets
from harness import municipal, tile_packs
from harness.calendar_release import install
from harness.city_facts import scene_digest
from harness.context import area, write_json
from harness.decorations import SQUARE_M
from harness.validation import verify

KEYS = ("decorations_file", "calendar_file")
RINK = [-0.0003, -0.0001]        # on Clock Square, in the tile south of the one that has the square


def slope(lon, lat):
    return 100 + 2000 * lon + 1000 * lat


def released(root, **ground):
    """(profile, city built with its season, the same city built before it had one)."""
    city = study(root, **ground)
    path = root / "west-decorations.json"
    document = read(path)
    document["groups"].append({"id": "rink", "from": "12-01", "to": "02-01", "models": dict(star=STAR),
                               "sites": [dict(model="star", at=RINK)]})
    write_json(path, document)
    profiles = {}
    for name in ("west", "east"):
        profiles[name] = dict(read(root / f"{name}.json"), paved_square_ways=["101"])
        write_json(root / f"{name}.json", {k: v for k, v in profiles[name].items() if k not in KEYS})
    before = build(root, city, root / "before") / "alder-tiles"
    for name, profile in profiles.items():
        write_json(root / f"{name}.json", profile)
    return city, build(root, city, root / "full") / "alder-tiles", before


def contents(folder):
    return {path.name: path.read_bytes() for path in folder.iterdir()}


class ReleasedCity(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(temp.cleanup)
        cls.source = Path(temp.name).resolve()
        cls.profile, cls.full, cls.before = released(cls.source, heights=dict(west=slope, east=slope))

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        for path in self.source.glob("*.json"):
            shutil.copyfile(path, self.root / path.name)
        self.bundle = self.root / "alder-tiles"
        shutil.copytree(self.before, self.bundle)
        self.old = contents(self.bundle)

    def install(self):
        return install(self.bundle, area(str(self.root / "city.json")))

    def edit(self, name, change):
        document = read(self.root / name)
        change(document)
        write_json(self.root / name, document)

    def test_a_calendar_that_names_water_is_put_on_like_any_other(self):
        # The water is in the release, not in what the command reads of a district, and in a joined city it does not follow yet.
        self.edit("west-calendar.json", lambda calendar: calendar["entries"].append(dict(id="water", fountains="all", boats=["ferry"])))
        self.install()
        verify(self.bundle)
        west, _ = read_calendar_areas(self.bundle, read(self.bundle / "scene.json"))
        self.assertEqual(west[1]["calendar"]["entries"][-1], dict(id="water", fountains="all", boats=["ferry"]))

    def test_the_areas_are_those_of_a_full_export(self):
        self.assertNotIn("calendar_areas", read(self.bundle / "scene.json"))
        self.install()
        verify(self.bundle)
        manifest, full = read(self.bundle / "scene.json"), read(self.full / "scene.json")
        got, wanted = read_calendar_areas(self.bundle, manifest), read_calendar_areas(self.full, full)
        self.assertEqual([row["id"] for row, _ in got], ["west", "east"])
        strings = 0
        for (row, mine), (other, theirs) in zip(got, wanted, strict=True):
            self.assertEqual((row["id"], row["bbox"]), (other["id"], other["bbox"]))
            self.assertEqual((mine["calendar"], mine["sources"]), (theirs["calendar"], theirs["sources"]))
            for a, b in zip(mine["decorations"], theirs["decorations"], strict=True):
                self.assertEqual([a[k] for k in ("id", "from", "to", "bbox")], [b[k] for k in ("id", "from", "to", "bbox")])
                a, b = read(self.bundle / a["file"]), read(self.full / b["file"])
                self.assertEqual(a["models"].keys(), b["models"].keys())
                for one, two in zip(a["sites"], b["sites"], strict=True):
                    self.assertEqual(one[:3] + one[4:], two[:3] + two[4:])
                    self.assertAlmostEqual(one[3], two[3], delta=0.002)
                for name in a["models"]:
                    for part, key in (("tubes", "path"), ("bulbs", "at")):
                        for one, two in zip(a["models"][name].get(part, ()), b["models"][name].get(part, ()), strict=True):
                            strings += part == "tubes"
                            self.assertEqual({k: v for k, v in one.items() if k != key}, {k: v for k, v in two.items() if k != key})
                            for x, y in zip(one[key], two[key], strict=True):
                                self.assertAlmostEqual(x, y, delta=0.002)
        self.assertEqual(strings, 2)
        # The rest of the manifest is that of the export, but for the checksums of the districts, whose scenes name the season.
        for scene in (manifest, full):
            del scene["calendar_areas"], scene["layers"]["global"]["calendar_areas"], scene["layers"]["global"]["details"]
            for detail in scene["details"]:
                del detail["sha256"]
        self.assertEqual(manifest, full)

    def test_a_string_follows_the_slope_and_a_square_raises_what_stands_on_it(self):
        self.install()
        manifest = read(self.bundle / "scene.json")
        datum = manifest["terrain"]["datum_m"]
        west = read_calendar_areas(self.bundle, manifest)[0][1]
        fair, _, rink = [read(self.bundle / group["file"]) for group in west["decorations"]]
        self.assertAlmostEqual(fair["models"]["string 0"]["tubes"][0]["path"][-1], 5 + 2000 * 0.0003, delta=0.01)
        self.assertAlmostEqual(rink["sites"][0][3], slope(*RINK) - datum + SQUARE_M, delta=0.01)

    def test_only_the_season_changes_and_a_repeat_changes_nothing(self):
        times = {path.name: path.stat().st_mtime_ns for path in self.bundle.iterdir()}
        self.install()
        first = contents(self.bundle)
        manifest = json.loads(first["scene.json"])
        self.assertEqual(first.keys() - self.old.keys(), calendar_area_files(self.bundle, manifest))
        self.assertEqual({k: v for k, v in self.old.items() if first[k] != v}.keys(), {"scene.json"})
        # A facts bundle made for the city still belongs to it.
        self.assertEqual(scene_digest(self.bundle / "scene.json"), scene_digest(self.before / "scene.json"))
        self.install()
        self.assertEqual(contents(self.bundle), first)

        def january(document):
            document["groups"][0].update({"to": "01-31"})

        self.edit("west-decorations.json", january)
        self.edit("east.json", lambda profile: [profile.pop(key) for key in KEYS])
        self.install()
        second = json.loads((self.bundle / "scene.json").read_bytes())
        [(row, content)] = read_calendar_areas(self.bundle, second)
        self.assertEqual((row["id"], content["decorations"][0]["to"]), ("west", "01-31"))
        self.assertEqual(contents(self.bundle).keys() - self.old.keys(), calendar_area_files(self.bundle, second))
        for scene in (manifest, second):
            del scene["calendar_areas"], scene["layers"]["global"]["calendar_areas"]
        self.assertEqual(manifest, second)
        # Without any season the city is as it was before the first.
        self.edit("west.json", lambda profile: [profile.pop(key) for key in KEYS])
        self.assertEqual(self.install(), [])
        self.assertEqual(contents(self.bundle), self.old)
        for path in self.bundle.iterdir():
            if path.name != "scene.json":
                self.assertEqual(path.stat().st_mtime_ns, times[path.name], path.name)

    def test_the_command_reads_packed_tiles_and_the_startup_step_keeps_the_areas(self):
        expected = self.install()
        shutil.rmtree(self.bundle)
        shutil.copytree(self.before, self.bundle)
        tile_packs.pack(self.bundle, True)
        self.assertTrue(tile_packs.is_packed(read(self.bundle / "scene.json")))
        with contextlib.redirect_stdout(io.StringIO()) as out:
            municipal.main(["calendar-areas", str(self.bundle), "--city", str(self.root / "city.json")])
        self.assertIn("Calendar areas: west, east", out.getvalue())
        self.assertEqual(read(self.bundle / "scene.json")["calendar_areas"], expected)
        verify(self.bundle)
        startup_assets(self.bundle)
        self.assertEqual(read(self.bundle / "scene.json")["calendar_areas"], expected)

    def refused(self, message, call=None):
        before = contents(self.bundle)
        with self.assertRaisesRegex(ValueError, message):
            (call or self.install)()
        self.assertEqual(contents(self.bundle), before)

    def test_what_it_refuses_leaves_the_release_alone(self):
        homes = {"id": "homes", "from": "12-06", "to": "01-06", "homes": {}}
        cases = [
            ("east-decorations.json", lambda d: d["groups"].append(homes), "District 'east' has lights on homes in decoration group 'homes'"),
            ("east-decorations.json", lambda d: d["groups"][1]["sites"][0].update(at=[1, 1]), "outside the area"),
            ("east-decorations.json", lambda d: d["groups"][1]["sites"][0].pop("at"), "needs at"),
            ("east.json", lambda d: d["clock"].update(timeZone="Europe/Stockholm"), "'east' has the time zone 'Europe/Stockholm'"),
            ("east.json", lambda d: d.update(bbox=[0.0001, *d["bbox"][1:]]), "'east' has other bounds than the released city"),
            ("east-calendar.json", lambda d: d["entries"][0].update(id="ring", decoration="ring"), "ring"),
            ("city.json", lambda d: d.update(calendar_file="west-calendar.json"), "may not have calendar_file"),
        ]
        for name, change, message in cases:
            with self.subTest(name=name, message=message):
                saved = (self.root / name).read_bytes()
                self.edit(name, change)
                self.refused(message)
                (self.root / name).write_bytes(saved)

    def test_only_a_joined_city_of_its_own_files_is_changed(self):
        path = self.bundle / "scene.json"
        manifest = read(path)
        for change in (dict(details=[]), dict(kind="street-atlas"), dict(version=1)):
            write_json(path, dict(copy.deepcopy(manifest), **change))
            with self.subTest(change=change):
                self.refused("tiled city joined from districts")
        write_json(path, manifest)
        moved = path.rename(self.root / "elsewhere.json")
        path.symlink_to(moved)
        self.refused("linked manifest")
        self.assertTrue(path.is_symlink())
        path.unlink()
        moved.rename(path)
        name = self.install()[0]["file"]
        (self.bundle / name).rename(self.root / name)
        (self.bundle / name).symlink_to(self.root / name)
        self.refused("linked file")

    def test_an_altered_tile_is_refused(self):
        for entry in read(self.bundle / "scene.json")["tiles"]:
            path = self.bundle / entry["file"]
            path.write_bytes(path.read_bytes() + b" ")
        self.refused("Checksum mismatch: tile-")


class FlatCity(unittest.TestCase):
    def test_without_terrain_every_file_is_the_same(self):
        with tempfile.TemporaryDirectory() as temp:
            profile, full, before = released(Path(temp).resolve())
            areas = install(before, area(str(profile)))
            self.assertEqual(areas, read(full / "scene.json")["calendar_areas"])
            self.assertEqual({k: v for k, v in contents(before).items() if k.startswith(("calendar-area", "decorations"))},
                             {k: v for k, v in contents(full).items() if k.startswith(("calendar-area", "decorations"))})


if __name__ == "__main__":
    unittest.main()
