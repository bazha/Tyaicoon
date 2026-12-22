# SPDX-License-Identifier: GPL-3.0-or-later
import unittest

from shapely.geometry import Polygon

from harness.city_roofs import roof_mesh
from harness.landmark_generic import massing_proxy

# A 40 m by 16 m nave about (1000, 2000) in a city frame where 1e-4 degrees is 10 m both ways.
NAVE = Polygon([(980, 1992), (1020, 1992), (1020, 2008), (980, 2008)])
project = lambda lon, lat: (lon * 1e5, -lat * 1e5)  # noqa: E731  (x east, z south)
TIERS = [
    {"plan": "square", "width_m": 6, "height_m": 14, "color": "#e7d3c4"},
    {"plan": "octagon", "width_m": 4.4, "height_m": 6, "color": "#e7d3c4"},
]
SPEC = {
    "target": "building-test",
    "recipe": "domed_drum",
    "anchors": {
        "north_tower": [0.0098, -0.01995],
        "south_tower": [0.0098, -0.02005],
        "crossing": [0.01008, -0.02],
    },
    "params": {
        "body": {
            "height_m": 16,
            "color": "#e7d3c4",
            "roof": {"kind": "gable", "height_m": 7, "color": "#8a4b3a"},
        },
        "towers": [{"at": "north_tower"}, {"at": "south_tower"}],
        "tiers": TIERS,
        "cap": {"kind": "spire", "height_m": 9, "color": "#3f5a4c"},
        "finial": {"height_m": 2, "color": "#c9a54a", "cross": True},
        "domes": [
            {
                "at": "crossing",
                "base_m": 16,
                "drum": {"plan": "round", "width_m": 10, "height_m": 4, "color": "#e9e1d0"},
                "dome": {"profile": "hemisphere", "height_m": 6, "color": "#5f7d6b"},
                "lantern": {"width_m": 2.4, "height_m": 2, "color": "#e9e1d0"},
                "finial": {"height_m": 1.5, "color": "#c9a54a"},
            }
        ],
    },
}


class MassingProxyTest(unittest.TestCase):
    def test_body_and_verticals_not_the_top_height(self):
        pieces = massing_proxy(SPEC, NAVE, project)
        body, *verticals = pieces
        self.assertEqual(body["roof"], "gabled")
        self.assertAlmostEqual(body["height"], 16 + 7)
        self.assertTrue(body["polygon"].equals(NAVE))
        towers = [p for p in verticals if p["roof"] == "pyramidal"]
        domes = [p for p in verticals if p["roof"] == "dome"]
        self.assertEqual((len(towers), len(domes)), (2, 1))
        for tower in towers:
            self.assertAlmostEqual(tower["height"], 14 + 6 + 9)  # tiers and spire; the finial is left out
            self.assertEqual(len(tower["polygon"].exterior.coords) - 1, 4)
            self.assertAlmostEqual(tower["polygon"].area, 36, places=3)  # the bottom tier's square plan
            self.assertAlmostEqual(tower["polygon"].centroid.x, 980, delta=0.01)
        self.assertAlmostEqual(domes[0]["height"], 16 + 4 + 6 + 2)  # drum, dome and lantern
        self.assertAlmostEqual(domes[0]["polygon"].centroid.x, 1008, delta=0.01)
        self.assertEqual(len(domes[0]["polygon"].exterior.coords) - 1, 12)

    def test_cost_is_a_few_dozen_vertices(self):
        total = 0
        for piece in massing_proxy(SPEC, NAVE, project):
            _, vertices, _, _ = roof_mesh(piece["polygon"], piece["polygon"], piece["roof"], piece["height"])
            total += len(vertices)
        self.assertLess(total, 80)

    def test_other_recipes_and_freestanding_towers(self):
        self.assertIsNone(massing_proxy(dict(SPEC, recipe="twin_tower_church"), NAVE, project))
        belfry = dict(
            SPEC,
            recipe="tiered_tower",
            params={"tiers": TIERS, "cap": {"kind": "dome", "height_m": 3, "color": "#000000"}},
        )
        pieces = massing_proxy(belfry, NAVE, project)
        self.assertEqual(len(pieces), 1)  # no body: the tower alone, on the footprint centroid
        self.assertAlmostEqual(pieces[0]["height"], 14 + 6 + 3)
        self.assertAlmostEqual(pieces[0]["polygon"].centroid.x, 1000, delta=0.01)
        self.assertEqual(pieces[0]["roof"], "dome")

    def test_every_proxy_roof_meshes(self):
        octagon = massing_proxy(
            dict(
                SPEC,
                recipe="tiered_tower",
                params={"tiers": TIERS[1:], "cap": {"kind": "flat", "height_m": 1, "color": "#000000"}},
            ),
            NAVE,
            project,
        )[0]["polygon"]
        for roof in ("pyramidal", "conical", "dome", "onion", "flat", "gabled", "hipped"):
            rings, vertices, faces, eave = roof_mesh(octagon, octagon, roof, 30)
            self.assertTrue(faces, roof)
            self.assertLessEqual(eave, 30)


class FlatRoofColourTest(unittest.TestCase):
    def test_only_a_valid_hex_tints_an_unmapped_flat_roof(self):
        from harness.city_classify import roof_color

        def result(tint, roof="flat", **props):
            return roof_color(dict(props, fabric=dict(roof_color=tint)), "panel", roof, "sample")

        self.assertEqual(result("#5B646D"), ("#5b646d", "felt", "Derived"))
        self.assertEqual(result(None)[2], "Synthetic")
        for invalid in ("#ddd", "grey", "#aabbccff", "529200", "#12345z", 12345, ["#abcdef"]):
            self.assertEqual(result(invalid), result(None))
        for props in (dict(roof="gabled"), dict(roof_plan={"runs": []}), dict(finish={"roof_material": "metal"})):
            self.assertEqual(result("#5b646d", **props), result(None, **props))
        plan = dict(color="#fedcba")
        self.assertEqual(result("#5b646d", roof_plan=plan), ("#fedcba", "felt", "Derived"))
        self.assertEqual(result("#5b646d", roof_plan=plan, finish=dict(roof_color="#13579b")),
                         ("#13579b", "felt", "Observed"))


if __name__ == "__main__":
    unittest.main()


class FarToneTest(unittest.TestCase):
    def test_observed_black_is_not_a_void(self):
        from harness.city_classify import ROOF_FELT, ROOF_SHEET, ROOF_TILE, WALL_PALETTES, far_tone, rgb

        self.assertEqual(far_tone("#000000"), "#333333")  # a dark curtain wall reads dark grey, not black
        self.assertGreaterEqual(max(rgb(far_tone("#101010"))), 51)
        self.assertEqual(far_tone("#ffffff"), "#ffffff")
        self.assertEqual(far_tone("#f5deb3"), "#f5deb3")  # wheat, the common mapped wall colour, is kept
        self.assertEqual(far_tone("#ff0000"), "#e61919")  # signal red is softened, its hue kept
        for palette in [*WALL_PALETTES.values(), ROOF_FELT, ROOF_TILE, ROOF_SHEET]:
            for colour in palette:
                self.assertEqual(far_tone(colour), colour.lower())  # synthetic palettes pass unchanged
