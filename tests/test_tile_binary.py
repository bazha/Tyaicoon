# SPDX-License-Identifier: GPL-3.0-or-later
"""Binary tiles (harness/tile_binary.py)."""

import copy
import hashlib
import json
import math
import random
import shutil
import sys
import tempfile
import tracemalloc
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
from shapely.geometry import shape

sys.path.insert(0, str(Path(__file__).parent))
from test_cli import CityCommands
from test_tile_trim import FRAME, ORIGIN, SIZE, wide_scene
from test_tile_trim import tile as export_tiles

from harness import tile_binary, tile_files, tile_packs, tile_trim
from harness.context import ROOT
from harness.package import runtime_files
from harness.scene_tiles import Source, export, load_bundle, reassemble, store
from harness.scene_tiles import encode as encode_json
from harness.tile_memory import Ground, memory_bytes
from harness.validation import validate_scene, verify

FIXTURES = ROOT / "game" / "tests" / "fixtures"


def point(lon, lat):
    return dict(type="Point", coordinates=[lon, lat])


def feature(identifier, geometry, order=0, **properties):
    return dict(type="Feature", id=identifier, order=order, geometry=geometry, properties=properties)


def box_mesh(x, y, z, a, b, c, turn=0.3, **more):
    """A rotated box as six quads with their own vertices, at 0.1 mm."""
    s, t = math.sin(turn), math.cos(turn)
    corner = lambda i, j, k: [round(x + t * a * i - s * c * k, 4), round(y + b * j, 4), round(z + s * a * i + t * c * k, 4)]
    quads = [
        [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0)], [(1, 0, 1), (0, 0, 1), (0, 1, 1), (1, 1, 1)],
        [(0, 0, 1), (0, 0, 0), (0, 1, 0), (0, 1, 1)], [(1, 0, 0), (1, 0, 1), (1, 1, 1), (1, 1, 0)],
        [(0, 1, 0), (1, 1, 0), (1, 1, 1), (0, 1, 1)], [(0, 0, 1), (1, 0, 1), (1, 0, 0), (0, 0, 0)],
    ]
    vertices = [corner(*v) for quad in quads for v in quad]
    faces = [f for q in range(0, 24, 4) for f in ([q, q + 1, q + 2], [q, q + 2, q + 3])]
    return dict(kind="mesh", color="#ecd8a4", vertices=vertices, faces=faces, **more)


def sample_tile():
    """A small tile with one of everything the format treats on its own."""
    lon, lat = -2.0, 39.0
    square = [lon, lat, lon + 0.0019, lat + 0.0011]
    pane = box_mesh(2, 1, 0, 0.8, 1.2, 0.05, illumination="window")
    pane["samples"] = [[2.4, 1.6, 0.0]] * 12 + [[2.5, 1.6, 0.025]] * 12
    # A pentagon and a triangle as fans, then a shared-vertex strip that is no fan.
    fan = dict(kind="mesh", color="#fff", pattern="timber",
               vertices=[[0, 0, 0], [2, 0, 0], [2.5, 1.0001, 0], [1, 2, 0], [-0.5, 1, 0], [0, 0, 1], [1, 0, 1], [0, 1, 1]],
               faces=[[0, 1, 2], [0, 2, 3], [0, 3, 4], [5, 6, 7]])
    strip = dict(kind="mesh", color="#fff", vertices=[[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 2, 0.5]],
                 faces=[[0, 1, 2], [2, 3, 0], [3, 2, 4]])
    unfit = dict(kind="mesh", color="#fff", vertices=[[0, 0, 0], [1, 0, 0], [1, 1, 0]], faces=[[0, 1, 9]])
    architecture = [
        dict(target="house", origin=[lon + 0.0005, lat + 0.0005],
             parts=[box_mesh(0, 0, 0, 10, 3, 8), dict(kind="box", size=[1, 2, 3], center=[0, 1, 0], color="#000"), pane, fan, strip, unfit]),
        dict(target="fence", origin=[lon, lat],
             parts=[dict(kind="instances", placements=[[0, 0, 0, 1, 1, 1, 0], [3, 40, 0, 1, 1, 1, 0]], parts=[box_mesh(0, 0, 0, 1, 1, 0.1)])]),
        dict(target="empty", origin=[lon, lat], parts=[]),
    ]
    trees = [
        feature(f"survey-tree-{round(x * 1e6)}-{round(y * 1e6)}", point(x, y), order, kind="tree", form="broadleaf",
                height_m=h, crown_diameter_m=4.6, trunk_diameter_m=0.204)
        for x, y, order, h in ((-1.999524, 39.000174, 40, 8.2), (-1.999487, 39.000606, 41, 12.25), (-1.9989, 39.0007, 60, 9.0))
    ] + [feature("osm-node-1", point(-1.9987655, 39.0001234), 61, kind="tree", leaf_type="needle")]
    ring = [[lon, lat], [lon + 0.0021, lat], [lon + 0.0021, lat + 0.0012], [lon, lat + 0.0012], [lon, lat]]
    hole = [[lon + 0.0005, lat + 0.0005], [lon + 0.0006, lat + 0.0005], [lon + 0.0006, lat + 0.0006], [lon + 0.0005, lat + 0.0005]]
    clipped = [[lon + 0.01 / 3, lat], [lon + 0.02 / 3, lat + 1 / 700], [lon + 0.005, lat - 1 / 900], [lon + 0.01 / 3, lat]]
    onto = lambda points: [[round(x, 7), round(y, 7)] for x, y in points]
    ring, hole = onto(ring), onto(hole)
    trimmed = dict(feature("forest", dict(type="Polygon", coordinates=[ring, hole]), 3, cover="woodland"), kept=[[9, 2, 2, 2], None])
    # The window reaches four kilometres east, the road in it only one and a half: the rest of the terrain is absent.
    rows, columns = 24, 240
    heights = [round(120 + 3 * math.sin(c / 9) + r / 50, 2) for r in range(rows) for c in range(columns)]
    return tile_trim.trim_terrain(dict(
        version=3, column=-3, row=4, bbox=square, content_bounds=[lon, lat, lon + 0.06, lat + 0.0011],
        architecture=architecture, buildings=[feature("b", dict(type="Polygon", coordinates=[ring]), 1, height_m=7)],
        geography=[feature("road", dict(type="LineString", coordinates=[[lon, lat], [lon + 0.015, lat + 0.0006], [lon + 0.0212345, lat]]), 2, kind="road"),
                   feature("odd", dict(type="LineString", coordinates=[[lon + 1 / 300, lat], [lon, lat]]), 4, kind="path"),
                   dict(type="Feature", id="none", order=5, geometry=None, properties={})],
        vegetation=trees, street_lighting=[], outdoor_advertising=[], street_lighting_context=[],
        context=[dict(feature("near", dict(type="LineString", coordinates=[[lon, lat - 0.0001], [lon + 0.001, lat - 0.0001]]), 0, kind="road"), context=True)],
        land_cover=[feature("lawn", dict(type="MultiPolygon", coordinates=[[ring, hole], [clipped]]), 2, cover="lawn"), trimmed],
        shorelines=[dict(type="Polygon", coordinates=[ring]), dict(type="Polygon", coordinates=[clipped])],
        terrain=dict(bbox=[lon - 0.0002, lat - 0.0002, lon + 0.0618, lat + 0.0013], rows=rows, columns=columns, elevations=heights,
                     datum_m=122.87, lattice=dict(index=0, column=5, row=6)),
    ))  # fmt: skip


def off_grid_tile():
    """The same tile with heights that need more than three decimals."""
    tile = sample_tile()
    terrain = tile["terrain"]
    return dict(tile, terrain=dict(terrain, elevations=[None if z is None else z + 1 / 3 for z in terrain["elevations"]]))


class RoundTrip(unittest.TestCase):
    maxDiff = 2000

    def test_everything_comes_back(self):
        tile = sample_tile()
        source = copy.deepcopy(tile)
        data = tile_binary.encode(tile)
        self.assertEqual(tile, source, "the encoder changed its input")
        self.assertEqual(tile_files.loads(data), tile)
        self.assertGreater(tile["terrain"]["absent"], 2000)
        self.assertLess(len(data), len(encode_json(tile_trim.compact(tile))) / 3)
        self.assertEqual(data, tile_binary.encode(tile), "the same tile gives the same bytes")
        # Nothing here is on the grid of the format, so everything stays in the head, exactly.
        for name, value in (("coordinates", [0.1 + 1e-9, 1 / 3]), ("coordinates", [1, 2, 3])):
            odd = dict(bbox=[0, 0, 1, 1], buildings=[feature("b", dict(type="Point", **{name: value}))])
            self.assertEqual(tile_binary.decode(tile_binary.encode(odd)), odd)

    def test_tiles_with_little_or_nothing_in_them(self):
        whole = sample_tile()
        for tile in ({}, dict(bbox=[0, 0, 1, 1]), {k: [] for k in whole if isinstance(whole[k], list)}, dict(terrain=None, land_cover=[], vegetation=[]),
                     *({name: whole[name]} for name in whole)):  # fmt: skip
            self.assertEqual(tile_binary.decode(tile_binary.encode(tile)), tile, list(tile)[:3])

    def test_what_a_later_version_may_add_passes_through(self):
        tile = sample_tile()
        tile.update(aliens=[dict(id=1, geometry=point(1, 2))], weather=dict(rain=0.1), mood=None)
        tile["architecture"].append(dict(target="new", origin=[-2.0, 39.0], parts=[dict(kind="torus", vertices=[[1, 2, 3]], twist=[1]), dict(kind="mesh", vertices=[[0, 0, 0]], faces=[])]))
        tile["geography"][0].update(note="x")
        tile["vegetation"][0]["properties"].update(nested=dict(a=[1]), flag=True)
        self.assertEqual(tile_binary.decode(tile_binary.encode(tile)), tile)

    def test_names_the_format_uses_itself_are_refused(self):
        good = sample_tile()
        part = dict(good["architecture"][0]["parts"][1], mesh=1)
        for change in (dict(mesh_units_per_m=5), dict(terrain=dict(good["terrain"], scale=1)), dict(buildings=[dict(id="x")]),
                       dict(architecture=[dict(target="a", origin=[0, 0], parts=[part])]),
                       dict(architecture=[dict(target="a", origin=[0, 0], parts=[dict(kind="set", parts=[part])])])):  # fmt: skip
            with self.assertRaisesRegex(ValueError, "uses itself"):
                tile_binary.encode(good | change)

    def test_numbers_that_are_none_are_refused(self):
        for change in (dict(buildings=[feature("b", point(float("nan"), 1))]), dict(bbox=[0, 0, 1, float("inf")]),
                       dict(architecture=[dict(target="a", origin=[0, 0], parts=[dict(kind="mesh", vertices=[[0, 0, float("inf")]] * 3, faces=[[0, 1, 2]])])])):  # fmt: skip
            with self.assertRaises(ValueError):
                tile_binary.encode(dict(bbox=[0, 0, 1, 1]) | change)

    def test_the_committed_fixture_is_what_the_encoder_writes(self):
        # game/tests/tile-binary.test.js decodes it, so the two readers cannot drift apart. TILE_FIXTURES=write renews it.
        import os

        for name, tile in (("tile", sample_tile()), ("tile-decimals", off_grid_tile())):
            data = tile_binary.encode(tile)
            if os.environ.get("TILE_FIXTURES") == "write":
                (FIXTURES / f"{name}.ctb").write_bytes(data)
                (FIXTURES / f"{name}.json").write_text(encode_json(tile_trim.compact(tile)).decode())
            self.assertEqual((FIXTURES / f"{name}.ctb").read_bytes(), data)
            self.assertEqual(tile_files.load(FIXTURES / f"{name}.json"), tile_binary.decode(data))

    def test_a_parcel_is_rounded_once_for_all_its_tiles(self):
        random.seed(1)
        angles = sorted(random.random() * math.tau for _ in range(60))
        ring = [[-2 + math.cos(a) * r, 39 + math.sin(a) * r] for a in angles for r in [0.01 + random.random() / 900]]
        parcel = lambda name, ring: feature(name, dict(type="Polygon", coordinates=[[*ring, ring[0]]]), 0, cover="lawn")
        tree = feature("tree", point(-1 / 3, 1 / 7))
        first, second = [parcel("a", ring), parcel("b", ring[::-1])], [parcel("a", ring)]
        tile_binary.round_records([dict(land_cover=first, vegetation=[tree]), dict(land_cover=second, vegetation=[])])
        self.assertEqual(tree["geometry"], point(-0.3333333, 0.1428571))
        rounded = first[0]["geometry"]["coordinates"][0]
        self.assertLessEqual(np.abs(np.array(rounded[:-1]) - np.array(ring)).max(), 0.5e-7 + 1e-14)
        self.assertEqual(rounded, [[round(x, 7), round(y, 7)] for x, y in [*ring, ring[0]]])
        self.assertEqual(rounded[:-1], first[1]["geometry"]["coordinates"][0][-2::-1])
        self.assertIs(second[0]["geometry"], first[0]["geometry"])

    def test_a_neck_may_close_and_a_speck_stays_as_it_is(self):
        neck = [[0, 0], [1e-3, 0], [1e-3, 1e-3], [5e-4, 1e-3], [5e-4, 2e-8], [4e-4, 1e-3], [0, 1e-3], [0, 0]]
        square = lambda x, y, d: [[x, y], [x + d, y], [x + d, y + d], [x, y + d], [x, y]]
        speck, hole = square(0.1, 0.1, 2e-8), square(5e-4, 5e-4, 3e-8)[::-1]
        for rings, moves in (([[neck]], True), ([[square(0, 0, 1e-3), hole]], True), ([[square(1 / 7, 0, 1e-3)], [speck]], True), ([[speck]], False)):
            geometry = dict(type="MultiPolygon", coordinates=rings)
            self.assertTrue(shape(geometry).is_valid)
            rounded = tile_binary.round_geometry("land_cover", geometry)
            self.assertEqual(rounded is not geometry, moves)
            self.assertIs(tile_binary.round_geometry("land_cover", rounded), rounded)
            parcel = lambda geometry: feature("p", geometry, 0, cover="lawn", unit=1)
            tile = dict(bbox=[0, 0, 1, 1], land_cover=[parcel(rounded), sample_tile()["land_cover"][1]])
            self.assertEqual(tile_binary.decode(tile_binary.encode(tile)), tile)
            # Packaging draws the staged tiles and accepts such an outline there, and only there.
            scene = dict(version=1, land_cover=dict(features=[parcel(rounded)]))
            validate_scene(scene, rounded=("land_cover",))
            if not shape(rounded).is_valid:
                with self.assertRaisesRegex(ValueError, "Invalid geometry for p"):
                    validate_scene(scene)

    def test_mesh_unit(self):
        part = dict(kind="mesh", vertices=[[0.00014, 0, 0], [1.23456, 0, 0], [1, 1, 0]], faces=[[0, 1, 2]])
        tile = dict(architecture=[dict(target="a", origin=[0, 0], parts=[part])])
        for units, x in ((10000, 1.2346), (100, 1.23)):
            back = tile_binary.decode(tile_binary.encode(tile, units))["architecture"][0]["parts"][0]
            self.assertEqual(back["vertices"][1], [x, 0, 0])
            self.assertEqual(back, tile_binary.quantise_spec(tile["architecture"][0], units)["parts"][0])

    def test_geometry_types_and_far_apart_positions(self):
        lines = [[[-179.9999999, -89.5], [179.9999999, 89.5]], [[0, 0], [1, 1]]]
        shapes = [dict(type="MultiLineString", coordinates=lines), dict(type="MultiPoint", coordinates=lines[0]), point(-180, 90),
                  dict(type="LineString", coordinates=lines[0][::-1]), dict(type="GeometryCollection", geometries=[point(1, 2)]),
                  dict(type="Point", coordinates=[1, 2, 3]), dict(type="Polygon", coordinates=[[[0, 0], [1, 0], [1, 1]]])]
        tile = dict(bbox=[0, 0, 1, 1], geography=[feature(str(i), g, i) for i, g in enumerate(shapes)])
        self.assertEqual(tile_binary.decode(tile_binary.encode(tile)), tile)

    def test_tree_identifiers(self):
        # Positions whose millionths end in a half, near zero and on both sides of the meridian.
        random.seed(4)
        places = [[-2.0000005, 39.0000015], [-0.0000005, 0.0000004], [2.5e-6, -3.5e-6], [180, -90]]
        places += [[round(random.uniform(-180, 180), 7), round(random.uniform(-90, 90), 7)] for _ in range(400)]
        trees = [feature(tile_binary._tree_id("survey-tree", *p), point(*p), i, kind="tree", height_m=i / 10) for i, p in enumerate(places)]
        tile = dict(bbox=[0, 0, 1, 1], vegetation=trees)
        data = tile_binary.encode(tile)
        self.assertEqual(tile_binary.decode(data), tile)
        self.assertEqual(tile_binary.Cursor(data).head["vegetation"]["ids"], [])

    def test_trimmed_terrain_of_more_decimals_is_written_as_in_a_json_tile(self):
        # Heights that are no whole number of millimetres have no stream, so the head has them: only the present blocks,
        # with their runs, never the gaps of the record in memory.
        tile = off_grid_tile()
        self.assertGreater(tile["terrain"]["absent"], 2000)
        data = tile_binary.encode(tile)
        head = tile_binary.Cursor(data).head["terrain"]
        self.assertEqual(head, tile_trim.compact(tile)["terrain"])
        self.assertNotIn(None, head["elevations"])
        self.assertEqual(tile_binary.decode(data), tile)
        self.assertEqual(tile_files.loads(data), tile_files.loads(encode_json(tile_trim.compact(tile))))

    def test_random_meshes(self):
        random.seed(2)
        for _ in range(60):
            count = random.randint(3, 40)
            pool = [[random.randint(-10**6, 10**6) / 1e4 for _ in range(3)] for _ in range(random.randint(1, count))]
            part = dict(kind="mesh", vertices=[random.choice(pool) for _ in range(count)],
                        faces=[random.sample(range(count), 3) for _ in range(random.randint(1, 30))])
            tile = dict(architecture=[dict(target="a", origin=[0, 0], parts=[part, part])])
            self.assertEqual(tile_binary.decode(tile_binary.encode(tile)), tile)

    def test_terrain_it_cannot_hold_stays_in_the_head(self):
        for heights in ([1.0, 2.0, None, 3.0], [1.00001, 2.0, 3.0, 4.0]):
            tile = dict(bbox=[0, 0, 1, 1], terrain=dict(bbox=[0, 0, 1, 1], rows=2, columns=2, elevations=heights))
            self.assertEqual(tile_binary.decode(tile_binary.encode(tile)), tile)



def case_file(case):
    """The bytes of a case in game/tests/fixtures/tile-cases.json, which says what its head and streams hold. A pair
    [value, times] in a stream is that many of the value."""
    head = case["head"] if isinstance(case["head"], str) else json.dumps(case["head"], separators=(",", ":"))
    spread = {
        tag: [n for item in values for n in (item[:1] * item[1] if isinstance(item, list) else [item])]
        for tag, values in case["streams"].items()
    }
    streams = [(b"HEAD", head.encode(), 0)] + [
        (tag.encode(), tile_binary.pack_varints(spread[tag]), len(spread[tag]))
        for tag in tile_binary.STREAMS
        if tag in spread
    ]
    return b"".join(
        [
            tile_binary.HEAD.pack(tile_binary.MAGIC, tile_binary.VERSION, len(streams), 0),
            *(tile_binary.ENTRY.pack(tag, len(body), count) for tag, body, count in streams),
            *(body for _, body, _ in streams),
        ]
    )


class Cases(unittest.TestCase):
    """What a reader takes and what it refuses, the same cases as in game/tests/tile-binary.test.js."""

    def test_shared_cases(self):
        cases = json.loads((FIXTURES / "tile-cases.json").read_text())
        for case in cases["valid"]:
            with self.subTest(case["name"]):
                self.assertEqual(tile_files.loads(case_file(case)), case["record"])
        for case in cases["invalid"]:
            with self.subTest(case["name"]), self.assertRaises(ValueError):
                tile_files.loads(case_file(case))

    def test_the_memory_of_tiles_that_grow_most_when_read(self):
        # Tiles of one extreme each. The numbers are what the viewer's reader is held to in tile-binary.test.js, so a
        # change here is one there.
        cases = json.loads((FIXTURES / "tile-cases.json").read_text())["extreme"]
        ground = Ground(FRAME, FRAME.geographic([-600, -500, 600, 500]), False)
        for case in cases:
            with self.subTest(case["name"]):
                data = case_file(case)
                self.assertEqual(list(tile_binary.decoded_bytes(data)), case["memory"])
                render = dict(tile_files.loads(data), column=0, row=0)
                self.assertGreaterEqual(memory_bytes(render, data, ground), sum(case["memory"]))

    def test_a_small_file_takes_no_large_memory(self):
        cases = json.loads((FIXTURES / "tile-cases.json").read_text())["invalid"]
        for case in [c for c in cases if "limit" in c["name"] or "than the file has" in c["name"]]:
            data = case_file(case)
            tracemalloc.start()
            try:
                with self.subTest(case["name"]):
                    self.assertRaises(ValueError, tile_files.loads, data)
                    self.assertLess(tracemalloc.get_traced_memory()[1], 1_000_000)
            finally:
                tracemalloc.stop()

    def test_a_terrain_window_over_the_limit_is_written_whole(self):
        # A tile with a street across a very large area: its samples stay in the head, where they are as long as the file.
        tile = sample_tile()
        window = {k: v for k, v in tile["terrain"].items() if k != "absent"}
        size = window["rows"] * window["columns"]
        tile = dict(tile, terrain=dict(window, elevations=[122.5] * size))
        for limit, streamed in ((size, True), (size - 1, False)):
            with self.subTest(limit), patch.object(tile_trim, "TERRAIN_LIMIT", limit), patch.object(tile_binary, "TERRAIN_LIMIT", limit):
                self.assertEqual("absent" in tile_trim.trim_terrain(tile)["terrain"], streamed)
                data = tile_binary.encode(tile_trim.trim_terrain(tile))
                self.assertEqual("elevations" not in tile_binary.Cursor(data).head["terrain"], streamed)
                self.assertEqual(tile_binary.decode(data), tile_trim.trim_terrain(tile))

    def test_a_record_the_readers_refuse_is_not_written(self):
        for bad in (dict(geography={}), dict(shorelines=[None]), dict(terrain=[]), dict(vegetation=[1]), dict(architecture=[dict(parts=5)])):
            with self.subTest(bad), self.assertRaises((ValueError, TypeError, AttributeError)):
                tile_binary.encode(bad)


class Damage(unittest.TestCase):
    def test_every_cut_and_many_flipped_bytes_are_refused_or_harmless(self):
        data = tile_binary.encode(sample_tile())
        for end in [*range(0, 260), *range(260, len(data), 97)]:
            with self.assertRaises(ValueError):
                tile_binary.decode(data[:end])
        with self.assertRaises(ValueError):
            tile_binary.decode(data + b"\0")
        random.seed(3)
        for _ in range(400):
            broken = bytearray(data)
            broken[random.randrange(len(broken))] ^= 1 << random.randrange(8)
            try:
                tile_binary.decode(bytes(broken))
            except ValueError:
                pass  # json.JSONDecodeError is one too

    def test_another_version(self):
        data = bytearray(tile_binary.encode(dict(bbox=[0, 0, 1, 1])))
        data[4] = 2
        with self.assertRaisesRegex(ValueError, "version 2 is not supported"):
            tile_binary.decode(bytes(data))

    def test_ranges(self):
        head = dict(architecture=[dict(target="a", origin=[0, 0], parts=[dict(kind="mesh", mesh=1)])], mesh_units_per_m=10000)

        def tile(**streams):
            out = tile_binary.Writer()
            for tag, values in streams.items():
                out.add(tag, values)
            return out.bytes(head)

        good = dict(MESH=[3, 1 << 1, 0], FACE=[0, 1, 1], VREF=[0, 0, 0], VERX=[0, 1, 0], VERY=[0, 0, 1], VERZ=[0, 0, 0])
        self.assertEqual(tile_binary.decode(tile(**good))["architecture"][0]["parts"][0]["faces"], [[0, 1, 2]])
        for change in (dict(FACE=[0, 1, 2]), dict(FACE=[-1, 1, 1]), dict(VREF=[0, 2, 0]), dict(MESH=[3, 1, 0]), dict(MESH=[4, 2, 0]),
                       dict(MESH=[3, 2, 7]), dict(MESH=[3, 1 << 1 | 1, 2, 0]), dict(VERX=[0, 1]), dict(VERX=[0, 1, 2, 3])):
            with self.assertRaises(ValueError, msg=str(change)):
                tile_binary.decode(tile(**(good | change)))

    def test_option(self):
        self.assertIsNone(tile_binary.settings(None))
        self.assertEqual(tile_binary.settings(True), dict(mesh_units_per_m=10000))
        for bad in ({"units": 1}, {"mesh_units_per_m": 0}, {"mesh_units_per_m": True}, "yes"):
            with self.assertRaises(ValueError):
                tile_binary.settings(bad)


class Packs(unittest.TestCase):
    @staticmethod
    def bundle(directory, binary=lambda column: True):
        tiles, originals = [], {}
        for column in range(4):
            render = dict(sample_tile(), column=column, architecture=[], buildings=[])
            props = dict(vegetation={"t": dict(properties=dict(cell=column))})
            entry = dict(column=column, row=4, counts=dict(buildings=0, architecture=0))
            units = dict(mesh_units_per_m=10000) if binary(column) else None
            entry["file"], *_ = store(directory, f"tile-{column}-4", render, units)
            entry["props"], *_ = store(directory, f"props-{column}-4", props)
            originals.update({entry[k]: (directory / entry[k]).read_bytes() for k in ("file", "props")})
            tiles.append(entry)
        (directory / "scene.json").write_text(json.dumps(dict(version=3, tiles=tiles)))
        return originals

    def test_binary_leaves_make_a_binary_render_pack_and_a_json_properties_pack(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            originals = self.bundle(directory)
            tile_packs.pack(directory, True)
            manifest, read = load_bundle(directory)
            render_pack, props_pack = (manifest["tiles"][0]["pack"][k][0] for k in ("file", "props"))
            self.assertEqual({p.name for p in directory.iterdir()}, {"scene.json", render_pack, props_pack})
            files = [originals[t["file"]] for t in manifest["tiles"]]
            self.assertTrue(render_pack.endswith(".ctb") and props_pack.endswith(".json"))
            self.assertEqual((directory / render_pack).read_bytes(), b"CTPK\x01\0\0\0" + b"".join(files))
            self.assertEqual(len(json.loads((directory / props_pack).read_bytes())), 4)
            for entry, render, props in read:
                self.assertEqual((render["column"], props["vegetation"]["t"]["properties"]["cell"]), (entry["column"],) * 2)
            self.assertEqual({r["column"] for r in tile_packs.render_files(directory)}, {0, 1, 2, 3})
            tile_packs.unpack(directory)
            self.assertEqual({n: (directory / n).read_bytes() for n in originals}, originals)

    def test_the_byte_cap_counts_the_head_of_a_binary_pack(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            sizes = [len(v) for n, v in self.bundle(directory).items() if n.startswith("tile-")]
            report = tile_packs.pack(directory, dict(max_bytes=8 + sizes[0] + sizes[1]))
            self.assertEqual(report["bytes"], [8 + sizes[0] + sizes[1], 8 + sizes[2] + sizes[3]])
            tile_packs.unpack(directory)
            self.assertEqual(tile_packs.pack(directory, dict(max_bytes=7 + sizes[0] + sizes[1]))["packs"], 0)

    def test_a_pack_holds_tiles_of_one_form(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            originals = self.bundle(directory, binary=lambda column: column % 2)
            tile_packs.pack(directory, True)
            manifest, read = load_bundle(directory)
            for entry in manifest["tiles"]:
                self.assertEqual(Path(entry["pack"]["file"][0]).suffix, Path(entry["file"]).suffix)
            self.assertEqual([render["column"] for _, render, _ in read], [0, 1, 2, 3])
            tile_packs.unpack(directory)
            self.assertEqual({n: (directory / n).read_bytes() for n in originals}, originals)

    def test_a_padded_binary_pack_fails_verification(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            self.bundle(directory)
            tile_packs.pack(directory, True)
            manifest = json.loads((directory / "scene.json").read_text())
            raw = (directory / manifest["tiles"][0]["pack"]["file"][0]).read_bytes()
            for damaged in (raw + b"x", b"CTPX" + raw[4:]):
                name = f"pack-0-4-{hashlib.sha256(damaged).hexdigest()[:16]}.ctb"
                (directory / name).write_bytes(damaged)
                for entry in manifest["tiles"]:
                    entry["pack"]["file"][0] = name
                with self.assertRaisesRegex(ValueError, "does not list"):
                    tile_packs.verify(directory, manifest)


class Build(CityCommands):
    def test_a_bundle_is_the_scene_on_the_grid(self):
        scene = wide_scene()
        with tempfile.TemporaryDirectory() as temp:
            units = tile_binary.settings(True)
            for name, options in (("whole", dict(binary_tiles=units)), ("cut", dict(binary_tiles=units, trim_tiles=True)), ("json", {})):
                export_tiles(Path(temp) / name, scene, **options)
                verify(Path(temp) / name, scene)
            size = {name: sum(p.stat().st_size for p in (Path(temp) / name).glob("tile-*")) for name in ("whole", "cut", "json")}
            self.assertLess(size["cut"], size["whole"] / 2)
            self.assertLess(size["whole"], size["json"] / 3)
            manifest, tiles = load_bundle(Path(temp) / "cut")
            for entry, render, _ in tiles:
                self.assertEqual(entry["memory_bytes"], memory_bytes(render, (Path(temp) / "cut" / entry["file"]).read_bytes(), Ground.of(manifest)))
            moved = copy.deepcopy(scene)
            moved["land_cover"]["features"][0]["geometry"]["coordinates"][0][5][0] += 2e-7
            with self.assertRaisesRegex(ValueError, "changed land_cover"):
                verify(Path(temp) / "cut", moved)

    def test_two_joined_districts_and_a_twin_parcel(self):
        west = wide_scene()
        twin = dict(copy.deepcopy(west["land_cover"]["features"][0]), id="twin")
        west["land_cover"]["features"].append(twin)
        text = json.dumps(west)
        step = 1100 / FRAME.metres_lon
        east = json.loads(text)
        moved = lambda v: [moved(x) for x in v] if isinstance(v[0], list) else [v[0] + step, v[1]]
        for section in ("land_cover", "geography"):
            for item in east[section]["features"]:
                item["geometry"]["coordinates"] = moved(item["geometry"]["coordinates"])
                item["id"] += "-east"
        west_box, east_box = west["bbox"], [west["bbox"][0] + step, west["bbox"][1], west["bbox"][2] + step, west["bbox"][3]]
        east["bbox"] = east["terrain"]["bbox"] = east_box
        details = [dict(id=i, title=i, bbox=b, sha256=i) for i, b in (("west", west_box), ("east", east_box))]
        read = {}
        with tempfile.TemporaryDirectory() as temp:
            for name, options in (("json", {}), ("binary", dict(trim_tiles=True, binary_tiles=tile_binary.settings(True)))):
                sources = [Source(json.loads(json.dumps(scene)), i, k) for i, (k, scene) in enumerate((("west", west), ("east", east)))]
                export(sources, Path(temp) / name, ORIGIN, size=SIZE, origin_kind="city", title="Two",
                       bbox=[*west_box[:2], *east_box[2:]], details=details, **options)  # fmt: skip
                tile_packs.pack(Path(temp) / name, True)
                verify(Path(temp) / name)
                read[name] = reassemble(Path(temp) / name)[1]
        for section, features in read["json"].items():
            self.assertEqual(read["binary"][section], {k: tile_binary.quantise_feature(section, f) for k, f in features.items()})
        self.assertEqual(read["binary"]["land_cover"]["twin"]["geometry"], read["binary"]["land_cover"]["wood"]["geometry"])

    def test_build_verifies_against_the_scene_reuses_tiles_and_switches_back(self):
        project = self.root / "harbor"
        shutil.copytree(ROOT / "examples" / "harbor", project)
        config = project / "area.json"
        options = json.loads(config.read_text())
        self.build(config, "--tiles")
        folder = self.output / "harbor-tiles"
        plain, files = reassemble(folder), {p.name: p.read_bytes() for p in folder.iterdir() if p.is_file()}
        config.write_text(json.dumps(options | {"binary_tiles": True, "tile_packs": True}))
        out = self.build(config, "--tiles")
        self.assertIn("Verified", out)
        self.assertNotIn("did not read the profile key", out)
        manifest, sections, architecture = reassemble(folder)
        self.assertEqual(manifest["binary_tiles"], dict(version=1, mesh_units_per_m=10000))
        self.assertTrue(all(tile["file"].endswith(".ctb") for tile in manifest["tiles"]))
        self.assertFalse(list(folder.glob("tile-*.json")))
        for name, features in plain[1].items():
            self.assertEqual(sections[name], {k: tile_binary.quantise_feature(name, f) for k, f in features.items()}, name)
        self.assertEqual(architecture, {k: tile_binary.quantise_spec(r, 10000) for k, r in plain[2].items()})
        self.assertTrue(all((folder / name).is_file() for name in runtime_files(manifest)))
        verify(folder)
        # A second build takes every tile from its receipts; a changed one is written again next to reused ones.
        count = len(manifest["tiles"])
        self.assertIn(f"{count}/{count} tile pairs reused", self.build(config, "--tiles"))
        next(folder.glob("tile-*.ctb")).unlink()
        self.assertIn(f"{count - 1}/{count} tile pairs reused", self.build(config, "--tiles"))
        victim = next(folder.glob("tile-*.ctb"))
        victim.write_bytes(victim.read_bytes()[:-1])
        with self.assertRaisesRegex(ValueError, "Checksum mismatch"):
            verify(folder)
        config.write_text(json.dumps(options))
        self.build(config, "--tiles")
        self.assertEqual({p.name: p.read_bytes() for p in folder.iterdir() if p.is_file()}, files)


if __name__ == "__main__":
    unittest.main()
