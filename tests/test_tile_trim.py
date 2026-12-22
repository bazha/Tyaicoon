# SPDX-License-Identifier: GPL-3.0-or-later
"""Trimmed tiles (harness/tile_trim.py): parcels and terrain cut to what a tile can show."""

import copy
import json
import math
import random
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
from shapely.geometry import box, shape

sys.path.insert(0, str(Path(__file__).parent))
from test_cli import CityCommands

from harness import tile_files, tile_packs, tile_trim
from harness.context import ROOT
from harness.opening import Tiles
from harness.scene_tiles import Frame, Source, encode, export, load_bundle, reassemble
from harness.terrain_audit import audit
from harness.validation import verify

ORIGIN = [-2.0, 39.0]
SIZE = 125
FRAME = Frame(ORIGIN, SIZE)


def feature(identifier, geometry, coordinates, order=None, **properties):
    out = dict(type="Feature", id=identifier, geometry=dict(type=geometry, coordinates=coordinates), properties=properties)
    return out if order is None else dict(out, order=order)


def ring(x, z, radius, count, jitter, rnd):
    """A wobbly closed ring around a point, in metres of the frame, as lon/lat."""
    at = [
        FRAME.unproject(x + math.cos(a) * r, z + math.sin(a) * r)
        for a in np.linspace(0, 2 * math.pi, count, endpoint=False)
        for r in [radius + rnd.random() * jitter]
    ]
    return [[float(v) for v in p] for p in (*at, at[0])]


def wide_scene():
    """1.2 x 1 km of rolling ground on a 5 m grid with a wood of 900 vertices, a clearing in it, two far lawns that are
    one parcel, a small yard and a road along the south and east sides."""
    rnd = random.Random(5)
    west, south = FRAME.unproject(-600, 500)
    east, north = FRAME.unproject(600, -500)
    bbox = [float(v) for v in (west, south, east, north)]
    rows, columns = 201, 241
    heights = [round(40 + 6 * math.sin(c / 17) + 5 * math.cos(r / 13), 2) for r in range(rows) for c in range(columns)]
    at = lambda *p: [[float(v) for v in FRAME.unproject(*q)] for q in p]
    parcels = [
        feature("wood", "Polygon", [ring(0, 0, 320, 900, 40, rnd), ring(0, 0, 90, 200, 20, rnd)[::-1]], cover="woodland"),
        feature("lawns", "MultiPolygon", [[ring(-480, -380, 60, 80, 10, rnd)], [ring(480, 380, 60, 80, 10, rnd)]], cover="lawn"),
        feature("yard", "Polygon", [at((400, -400), (430, -400), (430, -370), (400, -400))], cover="paving"),
    ]
    road = feature("road", "LineString", at((-590, 440), (580, 455), (590, -440)), kind="road", highway="residential")
    collection = lambda features: dict(type="FeatureCollection", features=features)
    return dict(
        version=1, title="Wide", bbox=bbox, sources=[],
        terrain=dict(bbox=bbox, rows=rows, columns=columns, datum="Local metres", source="Synthetic", elevations=heights),
        land_cover=collection(parcels), geography=collection([road]), buildings=collection([]), vegetation=collection([]),
        architecture=[],
    )  # fmt: skip


def tile(directory, scene, **options):
    return export([Source(copy.deepcopy(scene), 0, "wide")], directory, ORIGIN, size=SIZE, **options)


class Parcels(unittest.TestCase):
    def pieces(self):
        """The wood over a grid of tiles east and west, north and south of the origin."""
        whole = dict(wide_scene()["land_cover"]["features"][0], order=0)
        cells = [(c, r) for c in range(-4, 4) for r in range(-4, 4)]
        tiles = {cell: [copy.deepcopy(whole)] for cell in cells}
        windows = {(c, r): [c * SIZE - 100, r * SIZE - 100, (c + 1) * SIZE + 100, (r + 1) * SIZE + 100] for c, r in cells}
        return whole, tiles, windows

    def test_each_window_shows_the_same_and_the_pieces_make_the_whole(self):
        whole, tiles, windows = self.pieces()
        before, after = tile_trim.trim_parcels(tiles, windows, FRAME.project)
        self.assertLess(after, before / 2)
        metric = lambda geometry: shape(
            dict(type="Polygon", coordinates=[[FRAME.project(*p) for p in r] for r in geometry["coordinates"]])
        )
        full, joined = metric(whole["geometry"]), None
        for cell, (piece,) in tiles.items():
            self.assertTrue(tile_trim.piece_of(piece, whole))
            window = box(*windows[cell])
            seen = metric(piece["geometry"]).buffer(0).intersection(window)
            self.assertLess(seen.symmetric_difference(full.intersection(window)).area, 1e-6, cell)
            joined = piece if joined is None else tile_trim.join(joined, piece)
        self.assertEqual(joined, whole)

    def test_what_no_window_shows_stays_in_the_first_tile(self):
        whole, tiles, windows = self.pieces()
        tiles = {cell: tiles[cell] for cell in ((2, 0), (3, 0))}
        tile_trim.trim_parcels(tiles, windows, FRAME.project)
        self.assertEqual(tile_trim.join(tiles[2, 0][0], tiles[3, 0][0]), whole)

    def test_pieces_of_different_parcels_are_refused(self):
        whole, tiles, windows = self.pieces()
        tile_trim.trim_parcels(tiles, windows, FRAME.project)
        a, b = tiles[2, 0][0], copy.deepcopy(tiles[2, 1][0])
        here = [tile_trim.indices_of(p["kept"][0], len(p["geometry"]["coordinates"][0]) - 1) for p in (a, b)]
        shared = next(i for i in here[1] if i in here[0])
        b["geometry"]["coordinates"][0][here[1].index(shared)][0] += 1e-6
        self.assertFalse(tile_trim.piece_of(b, whole))
        with self.assertRaisesRegex(ValueError, "different parcels"):
            tile_trim.join(a, b)

    def test_runs(self):
        rnd = random.Random(1)
        for _ in range(200):
            whole = rnd.randint(1, 60)
            here = sorted({0, *(rnd.randrange(whole) for _ in range(rnd.randint(0, whole)))})
            runs = tile_trim.runs_of(whole, here)
            self.assertEqual(tile_trim.indices_of(json.loads(json.dumps(runs)), len(here)), here)
        for runs, count in (([5], 0), ([5, 0], 0), ([5, 6], 6), ([5, 2, 1], 2), ([5, 2, -1, 1], 3), ([5, 2, 1, 1], 4), ([5, 2.0], 2)):
            with self.assertRaisesRegex(ValueError, "Bad runs"):
                tile_trim.indices_of(runs, count)


class Terrain(unittest.TestCase):
    def test_the_road_and_the_square_keep_their_ground(self):
        with tempfile.TemporaryDirectory() as plain, tempfile.TemporaryDirectory() as cut:
            tile(plain, wide_scene())
            tile(cut, wide_scene(), trim_tiles=True)
            whole = {(t["column"], t["row"]): t["terrain"] for _, t, _ in load_bundle(plain)[1]}
            absent = 0
            for entry, render, _ in load_bundle(cut)[1]:
                terrain, source = render["terrain"], whole[render["column"], render["row"]]
                absent += terrain.get("absent", 0)
                for value, original in zip(terrain["elevations"], source["elevations"], strict=True):
                    self.assertIn(value, (None, original))
                self.assertEqual(terrain["elevations"].count(None), terrain.get("absent", 0))
                w, s, e, n = terrain["bbox"]
                points = [(x, z) for x in np.linspace(0, SIZE, 9) for z in np.linspace(0, SIZE, 9)]
                points = [(x + entry["column"] * SIZE, z + entry["row"] * SIZE) for x, z in points]
                for road in render["geography"]:
                    a, b, c = (np.array(FRAME.project(*p)) for p in road["geometry"]["coordinates"])
                    points += [p + (q - p) * t for p, q in ((a, b), (b, c)) for t in np.linspace(0, 1, 60)]
                for lon, lat in (FRAME.unproject(*p) for p in points):
                    c = min(max(round((lon - w) / (e - w) * (terrain["columns"] - 1)), 0), terrain["columns"] - 1)
                    r = min(max(round((n - lat) / (n - s) * (terrain["rows"] - 1)), 0), terrain["rows"] - 1)
                    self.assertIsNotNone(terrain["elevations"][r * terrain["columns"] + c])
            self.assertGreater(absent, 2000)
            self.assertEqual(audit(cut)["max_tile_seam_m"], audit(plain)["max_tile_seam_m"])

    def test_what_a_file_leaves_out_comes_back_as_none(self):
        with tempfile.TemporaryDirectory() as cut:
            manifest = tile(cut, wide_scene(), trim_tiles=True)
            files = [json.loads((Path(cut) / t["file"]).read_text()) for t in manifest["tiles"]]
            written = next(f for f in files if f["terrain"].get("absent"))
            self.assertNotIn(None, written["terrain"]["elevations"])
            record = tile_files.loads(encode(written))
            self.assertEqual(tile_trim.compact(record), written)
            for change in (dict(blocks=[1, 2]), dict(blocks=written["terrain"]["blocks"][::-1]), dict(absent=1), dict(rows=-3),
                           dict(elevations=written["terrain"]["elevations"][:-1]), dict(blocks=[-1, *written["terrain"]["blocks"]])):  # fmt: skip
                with self.assertRaisesRegex(ValueError, "Bad terrain", msg=str(change)[:60]):
                    tile_trim.expand(dict(written, terrain=written["terrain"] | change))

    def test_a_window_with_missing_ground_stays_whole(self):
        scene = wide_scene()
        with tempfile.TemporaryDirectory() as cut:
            manifest = tile(cut, scene, trim_tiles=True)
            render = tile_files.load(next(Path(cut) / t["file"] for t in manifest["tiles"] if t["counts"]["geography"]))
        whole = dict(render, terrain={k: v for k, v in render["terrain"].items() if k != "absent"})
        whole["terrain"]["elevations"] = [v if v is not None else 1.5 for v in whole["terrain"]["elevations"]]
        self.assertIn("absent", tile_trim.trim_terrain(whole)["terrain"])
        whole["terrain"]["elevations"][0] = None
        self.assertIs(tile_trim.trim_terrain(whole), whole)

    def test_new_content_beyond_the_present_ground_is_refused(self):
        with tempfile.TemporaryDirectory() as cut:
            manifest = tile(cut, wide_scene(), trim_tiles=True)
            render = tile_files.load(next(Path(cut) / t["file"] for t in manifest["tiles"] if t["counts"]["geography"]))
        self.assertIs(tile_trim.check_terrain(render), render)
        w, s, e, n = render["terrain"]["bbox"]
        far = feature("new", "LineString", [[w, n], [e, s]], 9, kind="path")
        with self.assertRaisesRegex(ValueError, "without trim_tiles"):
            tile_trim.check_terrain(dict(render, geography=[*render["geography"], far]))


class Bundle(unittest.TestCase):
    def test_the_tiles_join_back_to_the_scene_and_nothing_else_changes(self):
        scene = wide_scene()
        with tempfile.TemporaryDirectory() as plain, tempfile.TemporaryDirectory() as cut:
            tile(plain, scene)
            tile(cut, scene, trim_tiles=True)
            verify(cut, scene)
            size = lambda folder: sum(p.stat().st_size for p in Path(folder).glob("tile-*"))
            self.assertLess(size(cut), size(plain) * 0.6)
            (_, a), (_, b) = load_bundle(plain), load_bundle(cut)
            for (_, whole, props), (_, render, trimmed) in zip(a, b, strict=True):
                self.assertEqual(props, trimmed)
                for name in whole.keys() | render.keys():
                    if name not in ("land_cover", "terrain"):
                        self.assertEqual(whole[name], render[name])
                for parcel, piece in zip(whole["land_cover"], render["land_cover"], strict=True):
                    self.assertTrue(tile_trim.piece_of(piece, parcel))
            files = lambda: {p.name: p.read_bytes() for p in Path(cut).iterdir()}
            before = files()
            tile(cut, scene, trim_tiles=True)
            self.assertEqual(files(), before, "the same scene gives the same bytes")
            tile_packs.pack(cut, True)
            verify(cut, scene)
            tile_packs.unpack(cut)
            self.assertEqual(files(), before)

    def test_a_lost_piece_is_caught(self):
        scene = wide_scene()
        with tempfile.TemporaryDirectory() as cut:
            tile(cut, scene, trim_tiles=True)
            path = Path(cut) / "scene.json"
            manifest = json.loads(path.read_text())
            manifest["tiles"] = [t for t in manifest["tiles"] if t["counts"]["geography"] or t["column"] >= 0]
            path.write_text(json.dumps(manifest))
            with self.assertRaisesRegex(ValueError, "changed land_cover"):
                verify(cut, scene)

    def test_an_opening_package_is_the_same_from_trimmed_tiles(self):
        with tempfile.TemporaryDirectory() as plain, tempfile.TemporaryDirectory() as cut:
            tile(plain, wide_scene())
            tile(cut, wide_scene(), trim_tiles=True)
            a, b = Tiles(plain), Tiles(cut)
            lon, lat = FRAME.unproject(-300, 451)
            corner = lambda x, z: [float(v) for v in FRAME.unproject(x, z)]
            around = [*corner(-520, 620), *corner(-80, 280)]
            found = [t.terrain(t.at(lon, lat), around) for t in (a, b)]
            self.assertEqual(*found)
            covers = [[f for f in t.parcels(t.at(lon, lat), around)] for t in (a, b)]
            self.assertEqual([f["id"] for f in covers[0]], [f["id"] for f in covers[1]])
            for whole, joined in zip(*covers):
                self.assertNotIn("kept", joined)
                metric = lambda f: shape(f["geometry"]).buffer(0).intersection(box(*around))
                self.assertLess(metric(whole).symmetric_difference(metric(joined)).area, 1e-15)


class Build(CityCommands):
    def test_a_build_with_the_option_on_repeated_and_off_again(self):
        project = self.root / "orchard"
        shutil.copytree(ROOT / "examples" / "orchard", project)
        config = project / "area.json"
        options = json.loads(config.read_text())
        # A wider area with a wood of 80 vertices and a road around two sides of it, on a 5 m grid.
        west, south, east, north = -2.004, 38.997, -1.996, 39.003
        wood = [(-2 + 0.0035 * math.cos(k * math.tau / 80), 39 + 0.0025 * math.sin(k * math.tau / 80)) for k in range(80)]
        road = [(west + 1e-4, south + 1e-4), (east - 1e-4, south + 1e-4), (east - 1e-4, north - 1e-4)]
        nodes = "".join(f'<node id="{9000 + k}" lon="{x:.7f}" lat="{y:.7f}"/>' for k, (x, y) in enumerate(wood + road))
        way = lambda i, refs, k, v: f'<way id="{i}">{"".join(f"<nd ref='{r}'/>" for r in refs)}<tag k="{k}" v="{v}"/></way>'
        ways = way(9500, [*range(9000, 9080), 9000], "natural", "wood") + way(9501, range(9080, 9083), "highway", "residential")
        osm = project / options["osm_file"]
        text = osm.read_text()
        osm.write_text(text[: text.rindex("</osm>")] + nodes + ways + "</osm>")
        columns, rows = 141, 135
        (project / "terrain.json").write_text(
            json.dumps(dict(bbox=[west, south, east, north], columns=columns, rows=rows, source="Synthetic", datum="Local metres",
                            elevations=[round(9 + math.sin(i / 50), 2) for i in range(columns * rows)]))
        )  # fmt: skip
        options.update(bbox=[west, south, east, north], terrain_file="terrain.json", tile_size_m=125)
        config.write_text(json.dumps(options))
        self.build(config, "--tiles")
        folder = self.output / "orchard-tiles"
        files = lambda: {p.name: p.read_bytes() for p in folder.iterdir() if p.is_file()}
        plain, whole = files(), reassemble(folder)[1:]
        config.write_text(json.dumps(options | {"trim_tiles": True}))
        out = self.build(config, "--tiles")
        self.assertIn("Verified", out)
        self.assertNotIn("did not read the profile key 'trim_tiles'", out)
        self.assertEqual(reassemble(folder)[1:], whole)
        trimmed = files()
        written = [json.loads(v)["terrain"].get("absent") for k, v in trimmed.items() if k.startswith("tile-")]
        self.assertTrue(any(written))
        self.assertLess(sum(map(len, trimmed.values())), 0.8 * sum(map(len, plain.values())))
        count = len(json.loads(trimmed["scene.json"])["tiles"])
        self.assertIn(f"{count}/{count} tile pairs reused", self.build(config, "--tiles"))
        # New pieces next to reused ones are checked too.
        next(folder.glob("tile-*.json")).unlink()
        self.assertIn(f"{count - 1}/{count} tile pairs reused", self.build(config, "--tiles"))
        self.assertEqual(files(), trimmed)
        config.write_text(json.dumps(options))
        self.build(config, "--tiles")
        self.assertEqual(files(), plain)
        config.write_text(json.dumps(options | {"trim_tiles": "yes"}))
        self.assertIn("trim_tiles", self.build(config, "--tiles", success=False))


if __name__ == "__main__":
    unittest.main()
