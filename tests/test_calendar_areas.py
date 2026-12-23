# SPDX-License-Identifier: GPL-3.0-or-later
"""A city joined from two fictional halves of Alder Harbor keeps the decorations and the calendar of each (docs/SCENES.md)."""

import base64
import contextlib
import copy
import io
import json
import math
import shutil
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock
from xml.etree import ElementTree
from zipfile import ZipFile

from deploy.pack_scene import pack_scene
from deploy.scene_assets import calendar_area_files, read_calendar_areas
from harness import municipal
from harness import scene_tiles as tiles
from harness.bundle_io import store
from harness.calendar_areas import drawn_ground, extent, group_bounds
from harness.context import ROOT, BuildContext, write_json
from harness.context import area as profile_of
from harness.geo import METRES_PER_DEGREE_LAT, METRES_PER_DEGREE_LON_EQUATOR
from harness.ground_rebase import transfer
from harness.package import package, runtime_files
from harness.scene_tiles import elevation
from harness.tile_files import load
from harness.validation import verify, verify_manifest
from harness.visible_city import assemble

HARBOR = ROOT / "examples/harbor"
STAR = dict(bulbs=[dict(color="#ffffff", size_m=0.2, at=[[0, 0, 3]])])
WEEK = {"weekly": {"sat": [["10:00", "21:00"]]}}
CALENDAR = dict(version=1, rules={
    "evening": {"kind": "lit", "follows": "lamps", "until": "23:00"}, "hours": {"kind": "open", "hours": WEEK},
    "shows": {"kind": "performs", "shows": [{"id": "lights", "hours": WEEK}]},
}, entries=[dict(id="fair", site="square", decoration="fair", lit="evening", open="hours", performs="shows")])


def study(root, order=("west", "east"), heights=None):
    """A city profile, its sources and one profile per half. `heights` gives each half its ground, as metres at a longitude and
    latitude."""
    w, s, e, n = json.loads((HARBOR / "area.json").read_text())["bbox"]
    boxes = dict(west=[w, s, 0, n], east=[0, s, e, n])
    cache = root / "sources"
    cache.mkdir(parents=True)
    xml = ElementTree.parse(HARBOR / "district.osm").getroot()
    xml[:] = sorted(xml, key=lambda f: (("node", "way", "relation").index(f.tag), int(f.get("id"))))
    ElementTree.ElementTree(xml).write(cache / "map.osm", encoding="utf-8", xml_declaration=True)
    shutil.copyfile(cache / "map.osm", root / "district.osm")
    with ZipFile(HARBOR / "shuttle.zip") as feed, ZipFile(cache / "bus.zip", "w") as out:
        for name in feed.namelist():
            head, *lines = feed.read(name).decode().splitlines()
            more = (",pickup_type,drop_off_type", ",0,0") if name == "stop_times.txt" else ("", "")
            out.writestr(name, "\n".join([head + more[0], *(line + more[1] for line in lines if line)]) + "\n")
    ring = [[w, s], [w, n], [e, n], [e, s], [w, s]]
    write_json(cache / "districts.geojson", dict(type="FeatureCollection", features=[dict(
        type="Feature", properties=dict(id=1, name="Alder"), geometry=dict(type="Polygon", coordinates=[ring]))]))
    inventory = dict(service_date="2026-06-21", sources={})
    context = BuildContext(dict(bbox=[w, s, e, n]), cache, offline=True)
    for key, name in (("osm", "map.osm"), ("gtfs", "bus.zip"), ("districts", "districts.geojson")):
        inventory["sources"][key] = dict(key=name, url="https://example.org/" + name, terms="GPL-3.0-or-later")
        context.fetch(name, "https://example.org/" + name)
    write_json(root / "inventory.json", inventory)
    for name, bbox in boxes.items():
        profile = dict(id=name, title=name.title(), bbox=bbox, osm_file="district.osm", tile_size_m=125,
                    clock=dict(date="2026-12-24", timeZone="Etc/UTC"), decorations_file=f"{name}-decorations.json",
                    calendar_file=f"{name}-calendar.json",
                    source=dict(name="Sample", url="urn:sample", license="GPL-3.0-or-later", date="2026-12-23", status="Synthetic"))
        if heights:
            columns, rows = 9, 11
            z = [heights[name](bbox[0] + (bbox[2] - bbox[0]) * c / (columns - 1), n - (n - s) * r / (rows - 1))
                 for r in range(rows) for c in range(columns)]
            write_json(root / f"{name}-terrain.json", dict(bbox=bbox, rows=rows, columns=columns, elevations=z, source="Sample", datum="Sample"))
            profile["terrain_file"] = f"{name}-terrain.json"
        write_json(root / f"{name}.json", profile)
        x = bbox[0] + 0.0004
        write_json(root / f"{name}-decorations.json", dict(version=1, groups=[
            {"id": "fair", "from": "12-01", "to": "01-06", "models": dict(star=STAR), "source": dict(name=f"Fair programme, {name}"),
             "sites": [dict(model="star", at=[x, 0.0009], standing_m=1)],
             "strings": [dict(path=[[x, 0.0009], [x + 0.0003, 0.0009]], height_m=5, every_m=2, color="#ffffff", size_m=0.4)]},
            {"id": "tree", "from": "12-01", "to": "12-26", "models": dict(star=STAR), "sites": [dict(model="star", at=[x, -0.0009])]}]))
        write_json(root / f"{name}-calendar.json", CALENDAR)
    city = root / "city.json"
    write_json(city, dict(
        id="alder", title="Alder", kind="municipal_streets", bbox=[w, s, e, n], tile_size_m=125, inventory="inventory.json",
        details=list(order), traffic_signals="https://example.org/signals", signal_terms="GPL-3.0-or-later", interchange="Clock Square",
        journey=dict(route="Q", board="1", alight="3", departure="05:59:36", start=[w, 0], entrance_node=41, entrance_name="Pier",
                     board_walk_way=1, alight_walk_way=1)))
    return city


def build(root, city, output=None):
    """Build the atlas and its tiles with the public command, and return the folder of both."""
    output = output or root / "build"
    env = dict(CITY_CACHE=str(root / "sources"), CITY_SOURCE_ROOTS="")
    with mock.patch.dict("os.environ", env), contextlib.redirect_stdout(io.StringIO()):
        municipal.main(["build", str(city), "--offline", "--tiles", "--no-tile-budget", "--no-stage-cache", "--output", str(output)])
    return output


def read(path):
    return json.loads(path.read_text(encoding="utf-8"))


class JoinedCity(unittest.TestCase):
    """The halves stand on slopes with different datums, and use the same ids for everything."""

    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(temp.cleanup)
        cls.root = Path(temp.name).resolve()
        cls.city = study(cls.root, heights=dict(west=lambda lon, lat: 100 + 2000 * lon, east=lambda lon, lat: 130 + 3000 * lat))
        cls.built = build(cls.root, cls.city)
        cls.atlas = cls.built / "alder"

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.temp = Path(temp.name).resolve()
        self.bundle = self.temp / "alder-tiles"
        shutil.copytree(self.built / "alder-tiles", self.bundle)
        self.manifest = read(self.bundle / "scene.json")

    def refused(self, message, call, *args, **options):
        with self.assertRaisesRegex(ValueError, message):
            call(*args, **options)

    def export(self, atlas):
        """The tiles of a changed atlas."""
        for path in self.atlas.glob("*.json"):
            if not (self.temp / path.name).exists():
                shutil.copyfile(path, self.temp / path.name)
        write_json(self.temp / "scene.json", atlas)
        with contextlib.redirect_stdout(io.StringIO()):
            return tiles.export_path(self.temp / "scene.json", self.temp / "out", str(self.city), "city", self.root / "sources")

    def rewrite(self, change):
        """The bundle with another content of its first area file, whose references are right again."""
        area = read(self.bundle / self.manifest["calendar_areas"][0]["file"])
        change(area)
        reference = store(self.bundle, "calendar-area", area)
        manifest = copy.deepcopy(self.manifest)
        manifest["calendar_areas"][0].update(reference, id=area["id"], bytes=(self.bundle / reference["file"]).stat().st_size)
        return manifest

    def test_every_district_keeps_its_own_and_nothing_is_inline(self):
        self.assertFalse({"decorations", "calendar"} & self.manifest.keys())
        self.assertFalse(any({"decorations", "calendar"} & row.keys() for row in self.manifest["details"]))
        self.assertEqual([row["id"] for row in self.manifest["calendar_areas"]], ["west", "east"])
        self.assertIn("calendar_areas", self.manifest["layers"]["global"])
        details = {row["id"]: row for row in read(self.atlas / "scene.json")["details"]}
        for row, area in read_calendar_areas(self.bundle, self.manifest):
            self.assertEqual(row["bbox"], details[row["id"]]["bbox"])
            self.assertEqual(area["calendar"], details[row["id"]]["calendar"])
            self.assertEqual([set(group) for group in area["decorations"]], [{"id", "from", "to", "file", "sha256", "bbox"}] * 2)
            self.assertEqual([group["id"] for group in area["decorations"]], ["fair", "tree"])
            west, south, east, north = area["decorations"][0]["bbox"]
            x = row["bbox"][0] + 0.0004
            self.assertTrue(west < x and x + 0.0003 <= east < x + 0.00031 and south < 0.0009 < north)
        # The two programmes have no URL and are still two credits.
        names = [source["name"] for source in self.manifest["sources"]]
        self.assertEqual([name for name in names if name.startswith("Fair")], ["Fair programme, west", "Fair programme, east"])
        verify(self.bundle)

    def test_a_site_stands_on_the_ground_of_the_city(self):
        frame = tiles.Frame(self.manifest["origin"], self.manifest["tile_size_m"])
        leaves = {(row["column"], row["row"]): load(self.bundle / row["file"]) for row in self.manifest["tiles"]}
        datum = self.manifest["terrain"]["datum_m"]
        raised = {}
        for row, area in read_calendar_areas(self.bundle, self.manifest):
            for group in area["decorations"]:
                for name, lon, lat, y, _ in read(self.bundle / group["file"])["sites"]:
                    above = y - elevation(leaves[frame.cell(lon, lat)]["terrain"], datum, lon, lat)
                    self.assertAlmostEqual(above, 1 if (group["id"], name) == ("fair", "star") else 0, delta=0.002)
                    raised[row["id"], group["id"], name] = y
        self.assertGreater(raised["east", "tree", "star"] - raised["west", "tree", "star"], 10)

    def test_the_atlas_keeps_the_files_it_names_and_drops_the_old_ones(self):
        output = self.temp / "again"
        shutil.copytree(self.built, output)
        before = set(p.name for p in output.rglob("*.json"))
        path = self.root / "west-decorations.json"
        saved = path.read_text()
        self.addCleanup(path.write_text, saved)
        document = json.loads(saved)
        document["groups"][1]["sites"][0]["standing_m"] = 2
        write_json(path, document)
        build(self.root, self.city, output)
        for folder in (output / "alder", output / "alder-tiles"):
            files = {p.name for p in folder.glob("decorations-*.json")}
            self.assertEqual((len(files), len(files - before)), (4, 1))
        self.assertEqual(len(list((output / "alder-tiles").glob("calendar-area-*.json"))), 2)
        verify(output / "alder-tiles")

    def test_a_missing_or_altered_file_fails_verification_and_both_packages(self):
        names = calendar_area_files(self.bundle, self.manifest)
        self.assertEqual(len(names), 6)
        with contextlib.redirect_stdout(io.StringIO()):
            package(self.bundle / "scene.json", self.temp / "site")
            pack_scene(self.bundle, self.temp / "scene.zip")
        self.assertLessEqual(names, {p.name for p in (self.temp / "site/generated/alder-tiles").iterdir()})
        self.assertLessEqual(names, set(ZipFile(self.temp / "scene.zip").namelist()))
        self.assertLessEqual(names, runtime_files(self.manifest, self.bundle))
        self.refused("folder of the scene", runtime_files, self.manifest)
        area = read_calendar_areas(self.bundle, self.manifest)[1]
        for name in (area[0]["file"], area[1]["decorations"][0]["file"]):
            data = (self.bundle / name).read_bytes()
            for spoil, error, message in ((lambda: (self.bundle / name).write_bytes(data + b" "), ValueError, "Checksum mismatch"),
                                          ((self.bundle / name).unlink, FileNotFoundError, name)):
                spoil()
                for run in (lambda: verify(self.bundle), lambda: package(self.bundle / "scene.json", self.temp / "other"),
                            lambda: pack_scene(self.bundle, self.temp / "other.zip")):
                    with self.subTest(name=name, message=message), self.assertRaisesRegex(error, message):
                        run()
            (self.bundle / name).write_bytes(data)
        self.assertFalse((self.temp / "other").exists() or (self.temp / "other.zip").exists())

    def test_verification_reads_what_an_area_says(self):
        def edit(**changes):
            manifest = copy.deepcopy(self.manifest)
            manifest["calendar_areas"][0].update(changes)
            return manifest

        west, east = self.manifest["calendar_areas"]
        cases = [
            (dict(self.manifest, calendar=CALENDAR), "may not have calendar"),
            (dict(self.manifest, decorations=[]), "may not have decorations"),
            (dict(self.manifest, calendar_areas=[west, west]), "'west' needs an id of its own"),
            (dict(self.manifest, clock=None), "clock with a timeZone"),
            (edit(bbox=[west["bbox"][2], *west["bbox"][1:]][:3]), "needs a bbox"),
            (edit(bbox=[west["bbox"][i] for i in (2, 1, 0, 3)]), "needs a bbox"),
            (edit(bbox=east["bbox"]), "outside the area"),
            (edit(bytes=west["bytes"] + 1), "Size mismatch"),
            (edit(id="a/b"), "Invalid calendar area reference"),
            (edit(id="north"), "Invalid calendar area:"),
            (edit(file="../" + west["file"]), "Invalid calendar area reference"),
            (self.rewrite(lambda area: area["calendar"]["rules"]["evening"].pop("level")), "not in its compiled form"),
            (self.rewrite(lambda area: area["calendar"]["entries"][0].update(id="ring", decoration="ring")), "group that is not there"),
            (self.rewrite(lambda area: area["decorations"][1].update(id="fair")), "'fair' of calendar area 'west' needs an id"),
            (self.rewrite(lambda area: area["decorations"][0].pop("bbox")), "needs a bbox"),
            (self.rewrite(lambda area: area["decorations"][0].update(file="decorations-x.json")), "Invalid decoration reference"),
        ]
        for manifest, message in cases:
            with self.subTest(message=message):
                self.refused(message, verify_manifest, self.bundle, manifest)
        verify_manifest(self.bundle, self.rewrite(lambda area: area.pop("calendar")))

    def test_one_district_has_an_area_too_and_none_leaves_no_key(self):
        atlas = read(self.atlas / "scene.json")
        single = self.export(dict(atlas, details=atlas["details"][1:]))
        self.assertFalse({"decorations", "calendar"} & single.keys())
        [(row, area)] = read_calendar_areas(self.temp / "out", single)
        self.assertEqual(row["id"], "east")
        # Alone it stands on its own ground, so its group files stay as they are.
        self.assertEqual([g["file"] for g in area["decorations"]], [g["file"] for g in atlas["details"][1]["decorations"]])
        verify(self.temp / "out", read(self.atlas / atlas["details"][1]["scene"]))
        for detail in atlas["details"]:
            scene = read(self.atlas / detail["scene"])
            for key in ("decorations", "calendar"):
                del scene[key], detail[key]
            stored = store(self.temp, "detail-" + detail["id"], scene)
            detail.update(scene=stored["file"], sha256=stored["sha256"])
        self.assertNotIn("calendar_areas", self.export(atlas))
        self.assertEqual(list((self.temp / "out").glob("calendar-area-*")) + list((self.temp / "out").glob("decorations-*")), [])

    def test_districts_that_do_not_fit_together_are_refused(self):
        original = read(self.atlas / "scene.json")

        def changed(change, which=1):
            atlas = copy.deepcopy(original)
            detail = atlas["details"][which]
            scene = read(self.atlas / detail["scene"])
            change(scene, atlas)
            stored = store(self.temp, "detail-" + detail["id"], scene)
            detail.update({k: scene[k] for k in ("decorations", "calendar")}, scene=stored["file"], sha256=stored["sha256"])
            return atlas

        def other_zone(scene, atlas):
            scene["clock"]["timeZone"] = "Europe/Stockholm"

        def same_group(scene, atlas):
            scene["decorations"].append(dict(atlas["details"][0]["decorations"][1], id="copy"))

        self.refused("'east' has the time zone 'Europe/Stockholm' and the city has 'Etc/UTC'", self.export, changed(other_zone))
        self.refused("'west' and 'east' put up the same things.*'tree' and 'copy'", self.export, changed(same_group))
        self.refused("the city has None", self.export, changed(lambda scene, atlas: scene.pop("clock"), 0))
        stale = copy.deepcopy(original)
        del stale["details"][0]["calendar"]
        self.refused("does not carry the decorations or the calendar of 'west'", self.export, stale)

    def test_the_city_profile_points_to_the_districts(self):
        profile = read(self.city)
        for key in ("decorations_file", "calendar_file"):
            path = self.root / "wrong.json"
            write_json(path, dict(profile, **{key: "west-calendar.json"}))
            with mock.patch("sys.stderr", new=io.StringIO()) as errors, self.assertRaises(SystemExit):
                build(self.root, path, self.temp / "wrong")
            self.assertIn(f"may not have {key}. Put it in the profile of each district", errors.getvalue())
            self.assertIn("west, east", errors.getvalue())

    def test_new_ground_under_a_finished_bundle_is_refused(self):
        self.refused("Build the city again", transfer, self.bundle, self.bundle, self.temp / "rebased")
        self.assertFalse((self.temp / "rebased").exists())

    def test_refining_keeps_the_areas_and_their_files(self):
        detail = read(self.atlas / "scene.json")["details"][0]
        scene = read(self.atlas / detail["scene"])
        target = scene["buildings"]["features"][0]
        target["properties"]["activity"] = {"condition": "under construction"}
        base = self.temp / "base"
        shutil.copytree(self.atlas, base / "alder")
        atlas = read(self.atlas / "scene.json")
        stored = store(base / "alder", "detail-west", scene)
        atlas["details"][0].update(scene=stored["file"], sha256=stored["sha256"])
        write_json(base / "alder/scene.json", atlas)
        with contextlib.redirect_stdout(io.StringIO()):
            tiles.export_path(base / "alder/scene.json", base / "alder-tiles", str(self.city), None, self.root / "sources")
            write_json(self.temp / "sites.json", dict(sites=[dict(
                disposition="status", condition="complete", targets=[target["id"]], evidence="Synthetic inspection")]))
            settings = self.temp / "settings.json"
            for name, content in (("tiles", dict(profiles=dict(sites="sites.json"))),
                                  ("geometry", dict(profiles={}, geometry=dict(roof_detail="exact")))):
                write_json(settings, dict(city="alder", **content))
                refined = assemble(settings, base, self.temp / name)
                manifest = read(refined / "alder-tiles/scene.json")
                self.assertEqual(manifest["calendar_areas"], self.manifest["calendar_areas"])
                verify(refined / "alder-tiles")
                # The refined atlas still exports to the same areas.
                again = tiles.export_path(refined / "alder/scene.json", self.temp / (name + "-again"), str(self.city), None, self.root / "sources")
                self.assertEqual(again["calendar_areas"], self.manifest["calendar_areas"])


class CalendarAreaTests(unittest.TestCase):
    def test_either_order_gives_the_same_files_on_the_same_flat_ground(self):
        rows = []
        for order in (("west", "east"), ("east", "west")):
            with tempfile.TemporaryDirectory() as temp:
                root = Path(temp).resolve()
                manifest = read(build(root, study(root, order)) / "alder-tiles/scene.json")
            self.assertEqual([row["id"] for row in manifest["calendar_areas"]], list(order))
            rows.append({row["id"]: row for row in manifest["calendar_areas"]})
        self.assertEqual(*rows)

    def test_bounds_hold_the_whole_model_as_it_is_turned(self):
        arrow = dict(tubes=[dict(color="#ffffff", glow=0, radius=0.5, path=[0, 0, 0, 0, 10, 0])],
                     bulbs=[dict(color="#ffffff", size=2, at=[0, 0, 3])])
        for degrees, expected in ((0, [-1, -1, 1, 10.5]), (90, [-1, -1, 10.5, 1]), (180, [-1, -10.5, 1, 1])):
            for got, wanted in zip(extent(arrow, degrees), expected, strict=True):
                self.assertAlmostEqual(got, wanted)
        west, south, east, north = group_bounds(dict(models=dict(arrow=arrow), sites=[["arrow", 20, 60, 0, 90], ["arrow", 20.001, 60, 5, 0]]))
        metre = 1 / (METRES_PER_DEGREE_LON_EQUATOR * math.cos(math.radians(60)))
        for got, wanted in ((west, 20 - metre), (east, 20.001 + metre), (south, 60 - 1 / METRES_PER_DEGREE_LAT), (north, 60 + 10.5 / METRES_PER_DEGREE_LAT)):
            self.assertAlmostEqual(got, wanted, delta=1.1e-7)
        self.assertTrue(west <= 20 - metre and east >= 20.001 + metre)

    def test_a_height_patch_counts_as_ground(self):
        terrain = dict(bbox=[0, 0, .01, .01], rows=2, columns=2, elevations=[50.0, 50.0, 50.0, 50.0])
        patch = dict(bbox=[.002, .002, .008, .008], width=2, height=2, origin_m=53, fade_m=10,
                     heights_i16le=base64.b64encode(bytes(8)).decode())
        ground = drawn_ground(dict(terrain=terrain, terrain_detail_height=patch))
        self.assertEqual((ground(.005, .005), ground(.001, .001)), (3, 0))
        self.assertEqual(drawn_ground({})(0, 0), 0)

    def test_a_host_with_its_own_sources_builds_both_too(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            study(root)
            config = profile_of(str(root / "west.json"))
            context = BuildContext(config, root / "sources", offline=True)
            empty = dict(type="FeatureCollection", features=[])
            scene = dict(version=1, title="West", bbox=config["bbox"], clock=config["clock"], sources=[], metrics={},
                         buildings=empty, geography=empty)
            args = SimpleNamespace(output=root / "out", no_stage_cache=True)
            with mock.patch("harness.municipal_pipeline.AREA.run", side_effect=lambda context, state, args, store: state.update(scene) or []), \
                    contextlib.redirect_stdout(io.StringIO()):
                municipal.build_from_sources(context, config, args)
            built = read(root / "out/west/scene.json")
            self.assertEqual([row["id"] for row in built["decorations"]], ["fair", "tree"])
            self.assertEqual(built["calendar"]["entries"][0]["decoration"], "fair")
            self.assertEqual(built["sources"], [{"name": "Fair programme, west"}])
            for row in built["decorations"]:
                self.assertTrue((root / "out/west" / row["file"]).is_file())


if __name__ == "__main__":
    unittest.main()
