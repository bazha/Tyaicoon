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
from harness import advertising_refresh, municipal
from harness import scene_tiles as tiles
from harness.bundle_io import store
from harness.calendar_areas import extent, group_bounds, moved
from harness.context import ROOT, BuildContext, write_json
from harness.context import area as profile_of
from harness.decorations import drawn_ground, stand_together
from harness.geo import METRES_PER_DEGREE_LAT, METRES_PER_DEGREE_LON_EQUATOR
from harness.ground_rebase import transfer
from harness.package import package, page, runtime_files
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


def patch(west, south, east, north, metres):
    """A finer height patch at one height, flat but for its edge of 10 m."""
    return dict(bbox=[west, south, east, north], width=2, height=2, origin_m=metres, fade_m=10,
                heights_i16le=base64.b64encode(bytes(8)).decode())


def level(height):
    """The normals that go with a flat patch."""
    return dict(bbox=height["bbox"], width=2, height=2, fade_m=10, rg8=base64.b64encode(bytes([128] * 8)).decode())


def study(root, order=("west", "east"), heights=None, patches=()):
    """A city profile, its sources and one profile per half. `heights` gives each half its ground, as metres at a longitude and
    latitude, and `patches` may put a finer patch on it."""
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
            write_json(root / f"{name}-terrain.json", dict(
                bbox=bbox, rows=rows, columns=columns, elevations=z, source="Sample", datum="Sample",
                **({"detail_height": patches[name], "detail_normal": level(patches[name])} if name in patches else {})))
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

    def change(self, atlas, detail, edit):
        """Edit the scene of a district in the atlas, and what the atlas repeats of it."""
        folder = self.temp if (self.temp / detail["scene"]).exists() else self.atlas
        scene = read(folder / detail["scene"])
        edit(scene)
        stored = store(self.temp, "detail-" + detail["id"], scene)
        detail.update({k: scene[k] for k in ("decorations", "calendar") if k in scene}, scene=stored["file"], sha256=stored["sha256"])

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
        verify(self.bundle)

    def test_the_sources_of_a_district_travel_in_its_area_file(self):
        for row, area in read_calendar_areas(self.bundle, self.manifest):
            self.assertEqual(area["sources"], [{"name": f"Fair programme, {row['id']}"}])
        self.assertFalse([source for source in self.manifest["sources"] if source["name"].startswith("Fair")])
        self.assertIn("Sample", [source["name"] for source in self.manifest["sources"]])
        # The page of a package is no part of a view, so it credits them all.
        with contextlib.redirect_stdout(io.StringIO()):
            package(self.bundle / "scene.json", self.temp / "site")
        listed = (self.temp / "site/index.html").read_text()
        for name in ("Sample", "Fair programme, west", "Fair programme, east"):
            self.assertEqual(listed.count(f"<li>{name}"), 1, name)
        # The same URL is the same source, and so is the same record where there is none.
        fairs, plain = dict(name="Fairs", url="https://example.org/fairs"), dict(name="Fair programme")
        listed = page(dict(title="Alder", tiles=[], sources=[fairs]), "alder-tiles", [
            dict(sources=[dict(fairs, name="Fairs again"), plain]), dict(sources=[plain, dict(name="Lights programme")]), {}])
        self.assertEqual([listed.count(name) for name in ("<li>", "Fairs again", "Fair programme", "Lights programme")], [3, 0, 1, 1])

    def test_more_sources_of_a_calendar_do_not_make_the_manifest_grow(self):
        def with_sources(count):
            atlas = read(self.atlas / "scene.json")
            for detail in atlas["details"]:
                own = [dict(name=f"Programme {k} of {detail['id']}", url=f"https://example.org/{detail['id']}/{k}") for k in range(count)]
                self.change(atlas, detail, lambda scene: scene["sources"].extend(own))
                detail["calendar_sources"] = [*detail["calendar_sources"], *own]
            manifest = self.export(atlas)
            verify(self.temp / "out")
            return manifest, [area["sources"] for _, area in read_calendar_areas(self.temp / "out", manifest)]

        def size(manifest):
            # The number of digits in the size of an area file is no growth.
            rows = [dict(row, bytes=0) for row in manifest["calendar_areas"]]
            details = [dict(row, sha256="") for row in manifest["details"]]
            return len(json.dumps(dict(manifest, calendar_areas=rows, details=details, layers=None)))

        (few, before), (many, after) = with_sources(1), with_sources(200)
        self.assertEqual(few["sources"], many["sources"])
        self.assertEqual(size(few), size(many))
        self.assertEqual(([len(rows) for rows in before], [len(rows) for rows in after]), ([2, 2], [201, 201]))

    def test_a_source_that_the_city_needs_anyway_stays_in_the_manifest(self):
        atlas = read(self.atlas / "scene.json")
        west, east = atlas["details"]
        shared, both = dict(name="Survey", url="https://example.org/survey"), dict(name="Fairs", url="https://example.org/fairs")
        self.change(atlas, west, lambda scene: scene["sources"].extend([shared, both]))
        # East names the survey for its calendar alone, and west for its houses.
        self.change(atlas, east, lambda scene: scene["sources"].extend([shared, both]))
        west["calendar_sources"] = [both]
        east["calendar_sources"] = [shared, both]
        manifest = self.export(atlas)
        self.assertIn(shared, manifest["sources"])
        self.assertNotIn(both, manifest["sources"])
        self.assertEqual([area.get("sources") for _, area in read_calendar_areas(self.temp / "out", manifest)], [[both], [both]])
        # A record that a district has twice is there for two reasons.
        self.change(atlas, west, lambda scene: scene["sources"].append(both))
        manifest = self.export(atlas)
        self.assertIn(both, manifest["sources"])
        self.assertEqual([area.get("sources") for _, area in read_calendar_areas(self.temp / "out", manifest)], [None, None])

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
            (self.rewrite(lambda area: area.update(sources=[])), "Invalid sources"),
            (self.rewrite(lambda area: area.update(sources=[{"url": "https://example.org"}])), "Invalid sources"),
            (self.rewrite(lambda area: area.update(sources={"name": "Fair"})), "Invalid sources"),
            (self.rewrite(lambda area: area["decorations"][0].update(file="decorations-x.json")), "Invalid decoration reference"),
        ]
        for manifest, message in cases:
            with self.subTest(message=message):
                self.refused(message, verify_manifest, self.bundle, manifest)
        verify_manifest(self.bundle, self.rewrite(lambda area: area.pop("calendar")))
        verify_manifest(self.bundle, self.rewrite(lambda area: area.pop("sources")))

    def test_water_that_districts_bind_does_not_stop_the_city(self):
        root = self.temp / "wet"
        root.mkdir()
        city = study(root)
        water = dict(id="water", stands="warm", fountains="all")
        calendar = dict(CALENDAR, rules={**CALENDAR["rules"], "warm": {"kind": "stands", "from": "05-01", "to": "09-30"}},
                        entries=[*CALENDAR["entries"], water])
        for name in ("west", "east"):
            profile = read(root / f"{name}.json")
            basin = dict(id=f"{name}-basin", family="tiered_bowl", geometry=dict(type="Point", coordinates=[profile["bbox"][0] + 0.0006, 0.0005]))
            write_json(root / f"{name}.json", dict(profile, fountains_file=f"{name}-fountains.json"))
            write_json(root / f"{name}-fountains.json", dict(version=1, scenario_date="2026-06-21", fountains=[basin]))
            write_json(root / f"{name}-calendar.json", calendar)
        bundle = build(root, city) / "alder-tiles"
        manifest = read(bundle / "scene.json")
        self.assertNotIn("calendar", manifest)
        self.assertEqual([area["calendar"]["entries"][-1] for _, area in read_calendar_areas(bundle, manifest)], [water, water])
        verify(bundle)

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
            self.change(atlas, atlas["details"][which], lambda scene: change(scene, atlas))
            return atlas

        def other_zone(scene, atlas):
            scene["clock"]["timeZone"] = "Europe/Stockholm"

        def same_group(scene, atlas):
            scene["decorations"].append(dict(atlas["details"][0]["decorations"][1], id="copy"))

        def higher_group(scene, atlas):
            row = atlas["details"][0]["decorations"][1]
            content = read(self.atlas / row["file"])
            for site in content["sites"]:
                site[3] += 2
            scene["decorations"].append({**row, "id": "higher", **store(self.temp, "decorations", content)})

        def in_summer(scene, atlas):
            same_group(scene, atlas)
            scene["decorations"][-1].update({"from": "06-01", "to": "06-10"})

        self.refused("'east' has the time zone 'Europe/Stockholm' and the city has 'Etc/UTC'", self.export, changed(other_zone))
        self.refused("'west' and 'east' put up the same things.*'tree' and 'copy'", self.export, changed(same_group))
        # On another ground they are the same things too.
        self.refused("'west' and 'east' put up the same things.*'tree' and 'higher'", self.export, changed(higher_group))
        summer = self.export(changed(in_summer))
        self.assertEqual([g["id"] for g in read_calendar_areas(self.temp / "out", summer)[1][1]["decorations"]], ["fair", "tree", "copy"])
        self.refused("the city has None", self.export, changed(lambda scene, atlas: scene.pop("clock"), 0))
        stale = copy.deepcopy(original)
        del stale["details"][0]["calendar"]
        self.refused("does not carry the decorations or the calendar of 'west'", self.export, stale)
        stale = copy.deepcopy(original)
        del stale["details"][1]["calendar_sources"]
        self.refused("does not carry the decorations or the calendar of 'east'", self.export, stale)

    def test_lights_on_homes_are_refused_by_the_atlas_and_the_export(self):
        message = "District 'east' has lights on homes in decoration group 'homes', which a joined city cannot carry yet"
        path = self.root / "east-decorations.json"
        saved = path.read_text()
        self.addCleanup(path.write_text, saved)
        document = json.loads(saved)
        document["groups"].append({"id": "homes", "from": "12-06", "to": "01-06", "homes": {}})
        write_json(path, document)
        with mock.patch("sys.stderr", new=io.StringIO()) as errors, self.assertRaises(SystemExit):
            build(self.root, self.city, self.temp / "refused")
        self.assertIn(message, errors.getvalue())
        self.assertEqual(list((self.temp / "refused").rglob("scene.json")), [])      # before any district was built
        # An atlas that already has them, also where no home has got any.
        atlas = read(self.atlas / "scene.json")
        self.change(atlas, atlas["details"][1], lambda scene: scene["decorations"].append(
            dict(scene["decorations"][1], id="homes", parts=[])))
        self.refused(message, self.export, atlas)

    def test_a_district_with_nothing_to_carry_may_have_another_time_zone(self):
        atlas = read(self.atlas / "scene.json")

        def bare(zone):
            def edit(scene):
                del scene["decorations"], scene["calendar"]
                scene["clock"]["timeZone"] = zone
            return edit

        for key in ("decorations", "calendar"):
            del atlas["details"][1][key]
        self.change(atlas, atlas["details"][1], bare("Europe/Stockholm"))
        manifest = self.export(atlas)
        self.assertEqual((manifest["clock"]["timeZone"], [row["id"] for row in manifest["calendar_areas"]]), ("Etc/UTC", ["west"]))
        for key in ("decorations", "calendar"):
            del atlas["details"][0][key]
        self.change(atlas, atlas["details"][0], bare("Etc/UTC"))
        self.assertNotIn("calendar_areas", self.export(atlas))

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
    def test_two_sources_without_a_url_are_two_sources(self):
        rows = [dict(name="Survey, west"), dict(name="Survey, east")]
        scenes = [SimpleNamespace(key=str(k), scene=dict(bbox=[0, 0, 0.01, 0.01], sources=[row, rows[0]])) for k, row in enumerate(rows)]
        self.assertEqual([row for row in tiles.merged_manifest(scenes)["sources"] if row in rows], rows)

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
        ground = drawn_ground(dict(terrain=terrain, terrain_detail_height=patch(.002, .002, .008, .008, 53)))
        self.assertEqual((ground(.005, .005), ground(.001, .001)), (3, 0))
        self.assertEqual(drawn_ground({})(0, 0), 0)

    def test_a_site_on_a_height_patch_stays_on_the_ground_from_its_district_to_the_city(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            # Around the tree of the east, at (0.0004, -0.0009).
            city = study(root, heights=dict(west=lambda lon, lat: 40, east=lambda lon, lat: 50),
                         patches=dict(east=patch(0.0001, -0.0012, 0.0007, -0.0006, 53)))
            built = build(root, city)
            manifest = read(built / "alder-tiles/scene.json")
            detail = read(built / "alder/scene.json")["details"][1]
            self.assertIn("terrain_detail_height", read(built / "alder" / detail["scene"]))
            [(_, lon, lat, y, _)] = read(built / "alder" / detail["decorations"][1]["file"])["sites"]
            self.assertEqual(y, 3)
            [area] = [area for row, area in read_calendar_areas(built / "alder-tiles", manifest) if row["id"] == "east"]
            [(_, _, _, merged, _)] = read(built / "alder-tiles" / area["decorations"][1]["file"])["sites"]
            cell = tiles.Frame(manifest["origin"], manifest["tile_size_m"]).cell(lon, lat)
            [tile] = [load(built / "alder-tiles" / row["file"]) for row in manifest["tiles"] if (row["column"], row["row"]) == cell]
            sample = tiles.terrain_weld_sampler(tile["terrain"], tile["terrain_detail_height"], None)
            self.assertAlmostEqual(merged, sample(lon, lat) - manifest["terrain"]["datum_m"], delta=0.002)
            self.assertAlmostEqual(merged, 13, delta=0.002)

    def test_a_site_just_past_the_edge_takes_the_ground_at_the_edge(self):
        def city(lon, lat):
            if not (0 <= lon <= 1 and 0 <= lat <= 1):
                raise KeyError("no tile")
            return 10 + lon + 2 * lat

        content = dict(models={}, sites=[["star", 1.00000001, 0.5, 4, 0], ["star", 0.5, -0.00000001, 4, 0],
                                         ["star", -0.00000001, 1.00000001, 4, 0]])
        out = moved(content, [0, 0, 1, 1], lambda lon, lat: 3, city)
        self.assertEqual([site[1:4] for site in out["sites"]],
                         [[1.00000001, 0.5, 13], [0.5, -0.00000001, 11.5], [-0.00000001, 1.00000001, 13]])

    def test_bounds_are_widened_to_whole_steps(self):
        model = dict(star=dict(bulbs=[dict(color="#ffffff", size=0, at=[0, 0, 0])]))
        for lon, lat in ((20.00000004, 60.00000006), (-20.00000004, -60.00000006), (20.00000006, -60.00000004)):
            west, south, east, north = bounds = group_bounds(dict(models=model, sites=[["star", lon, lat, 0, 0]]))
            self.assertEqual(bounds, [round(v, 7) for v in bounds])
            self.assertTrue(west < lon < east and south < lat < north, bounds)
            self.assertTrue(east - west < 1.1e-7 and north - south < 1.1e-7)

    def test_groups_stand_together_when_they_share_a_day(self):
        for a, b, expected in (
            (("12-01", "01-06"), ("06-01", "06-10"), False), (("12-01", "01-06"), ("01-06", "02-01"), True),
            (("12-01", "01-06"), ("01-07", "11-30"), False), (("12-01", "01-06"), ("12-20", "01-10"), True),
            (("12-01", "01-06"), ("2027-01-06", "2027-01-08"), True), (("12-01", "01-06"), ("2027-01-07", "2027-11-30"), False),
            (("03-01", "03-05"), ("2026-12-01", "2028-01-01"), True), (("2026-12-01", "2026-12-24"), ("2027-12-01", "2027-12-24"), False),
            (("2026-12-01", "2026-12-24"), ("2026-12-24", "2026-12-26"), True),
            (("02-29", "02-29"), ("02-28", "03-01"), True), (("02-29", "02-29"), ("2027-02-01", "2027-03-31"), False),
            (("02-29", "02-29"), ("2028-02-01", "2028-03-31"), True), (("02-10", "02-29"), ("2027-02-28", "2027-02-28"), True),
            (("02-10", "02-29"), ("2027-03-01", "2027-03-01"), False), (("02-29", "03-05"), ("2027-03-01", "2027-03-01"), True),
        ):
            first, second = (dict(zip(("from", "to"), days)) for days in (a, b))
            with self.subTest(a=a, b=b):
                self.assertEqual((stand_together(first, second), stand_together(second, first)), (expected, expected))

    def test_the_atlas_refuses_a_group_file_that_changed_after_the_district_was_built(self):
        build_one = municipal.build

        def spoiled(args):
            result = build_one(args)
            if Path(args.config).name == "west.json":
                path = next((Path(args.output) / "west").glob("decorations-*.json"))
                path.write_bytes(path.read_bytes() + b" ")
            return result

        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            city = study(root)
            env = dict(CITY_CACHE=str(root / "sources"), CITY_SOURCE_ROOTS="")
            with mock.patch.dict("os.environ", env), mock.patch.object(municipal, "build", spoiled), \
                    contextlib.redirect_stdout(io.StringIO()), mock.patch("sys.stderr", new=io.StringIO()) as errors, \
                    self.assertRaises(SystemExit):
                municipal.main(["build", str(city), "--offline", "--no-stage-cache", "--output", str(root / "build")])
            self.assertIn("Checksum mismatch: decorations-", errors.getvalue())
            self.assertFalse((root / "build/alder/scene.json").exists())

    def test_new_advertising_keeps_the_sources_without_a_url(self):
        fair, lights = {"name": "Fair programme"}, {"name": "Lights programme", "date": "2026-12-01"}
        signs = {"name": "Signs", "url": "https://example.org/signs"}
        scene = dict(sources=[fair, dict(signs, name="Old signs"), lights])
        advertising_refresh.update_sources(scene, [signs])
        self.assertEqual(scene["sources"], [fair, signs, lights])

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
