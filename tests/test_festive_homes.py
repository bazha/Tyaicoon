# SPDX-License-Identifier: GPL-3.0-or-later
import json
import math
import unittest

from shapely.geometry import Polygon

from harness import festive_homes as homes
from harness.context import ROOT

METRE = 1 / 111320
FIXTURE = ROOT / "game/tests/fixtures/festive-roofs.json"


def house(number, x, y, w=11, d=8.5, hole=(), **changes):
    ring = [(0, 0), (w, 0), (w, d), (0, d), (0, 0)]
    props = dict(use="residential", height_m=6.4, floors=2, fabric=dict(family="plaster", roof="gabled"))
    return dict(type="Feature", id=f"house-{number}", properties={**props, **changes},
                geometry=dict(type="Polygon", coordinates=[[[(x + dx) * METRE, (y + dy) * METRE] for dx, dy in r] for r in (ring, *hole)]))


def scene(features, **more):
    street = dict(properties=dict(kind="road"), geometry=dict(type="LineString", coordinates=[[-400 * METRE, 0], [400 * METRE, 0]]))
    return dict(bbox=[-500 * METRE, -500 * METRE, 500 * METRE, 500 * METRE], terrain=None, buildings=dict(features=features),
                geography=dict(features=[street]), **more)


ROW = [house(k, -390 + 19 * k, 12) for k in range(40)]


def strings(spec, features, **more):
    """{(x, y, z, way, ...)} of all strings, in centimetres."""
    _, files, _ = homes.compile_homes(spec, scene(features, **more), "homes")
    rows = [tuple(content["strings"][i:i + 9]) for _, content in files for i in range(0, len(content["strings"]), 9)]
    return set(rows)


class FestiveHomesTests(unittest.TestCase):
    def test_the_choice_depends_on_the_seed_and_the_id_only(self):
        # These numbers are the promise: the same homes on every machine and with every version of Python.
        self.assertEqual([round(homes.dice("alder", f"house-{k}", "lights"), 6) for k in range(3)], [0.507758, 0.664587, 0.691289])
        spec = dict(seed="a", share=0.5)
        before = strings(spec, ROW)
        self.assertEqual(before, strings(spec, ROW[::-1]))
        self.assertNotEqual(before, strings(dict(spec, seed="b"), ROW))
        self.assertLess(before, strings(spec, [*ROW, house(4, -380, -300)]) | strings(dict(spec, share=1), ROW))
        renamed = [house("new", -390, 12), *ROW[1:]]
        own = {r for r in before | strings(spec, renamed) if r[0] < -37500}
        self.assertEqual(before - own, strings(spec, renamed) - own)

    def test_a_larger_share_or_a_new_thing_keeps_the_homes_that_are_lit(self):
        lit = [strings(dict(share=share), ROW) for share in (0, 0.3, 0.7, 1)]
        self.assertEqual(lit[0], set())
        self.assertTrue(lit[1] < lit[2] < lit[3])
        self.assertEqual(homes.compile_homes(dict(share=1), scene(ROW), "homes")[2], 40)
        for k in range(200):
            roll = lambda name: homes.dice("s", k, name)  # noqa: B023, E731
            first, second = (homes.ranking(w, roll)[0] for w in (dict(eaves=2, gable=1), dict(wreath=1, gable=1, eaves=2)))
            self.assertIn(second, (first, "wreath"))

    def test_strings_follow_the_side_of_the_street(self):
        eave = 640 - min(6.4 * 0.36, 8.5 * 0.37) * 100
        [string] = strings(dict(share=1, things=dict(eaves=1)), [house(1, 0, 12)])
        self.assertAlmostEqual(string[1], eave - 2, delta=1)
        self.assertAlmostEqual(string[2], -1200 + 13, delta=5)                 # south, where the street is
        self.assertEqual([abs(v) for v in string[3:6]], [1100, 0, 0])
        self.assertEqual(len(strings(dict(share=1, things=dict(gable=1)), [house(1, 0, 12, 8, 11)])), 2)
        # A roof without a gable to the street takes another edge; the outline has two eaves and four slopes.
        self.assertEqual(strings(dict(share=1, things=dict(gable=1)), [house(1, 0, 12)]), set())
        self.assertEqual(len(strings(dict(share=1, things=dict(gable=1, eaves=1e-9)), [house(1, 0, 12)])), 1)
        self.assertEqual(len(strings(dict(share=1, things=dict(outline=1)), [house(1, 0, 12)])), 6)
        terrace = [house(k, 11 * k, 12) for k in range(3)]
        self.assertEqual(len(strings(dict(share=1, things=dict(outline=1)), terrace)), 6 + 4)

    def test_who_is_left_alone(self):
        one = lambda **changes: strings(dict(share=1), [house(1, 0, 12, **changes)])  # noqa: E731
        self.assertTrue(one())
        for changes in (dict(use="public"), dict(fabric=None), dict(fabric=dict(family="plaster")), dict(fabric=dict(family="plaster", roof="flat")),
                        dict(w=3, d=3), dict(w=40, d=30), dict(height_m=None), dict(height_m=2), dict(height_m=14), dict(floors=5),
                        dict(vacant_treatment="dormant")):
            with self.subTest(changes=changes):
                self.assertEqual(one(**changes), set())
        self.assertEqual(strings(dict(share=1), [house(1, 0, 12)], architecture=[dict(target="house-1")]), set())
        self.assertEqual(strings(dict(share=1, without=["house-1"]), [house(1, 0, 12)]), set())
        yard = [[(4, 4), (4, 11), (11, 11), (11, 4), (4, 4)]]
        self.assertEqual(len(strings(dict(share=1, things=dict(outline=1)), [house(1, 0, 12, 15, 15, yard, fabric=dict(family="brick", roof="hipped"))])), 4)

    def test_the_first_neighbourhood_that_holds_a_home_counts(self):
        square = lambda x0, x1: [[x * METRE, y * METRE] for x, y in ((x0, -99), (x1, -99), (x1, 99), (x0, 99))]  # noqa: E731
        spec = dict(share=1, neighbourhoods=[dict(polygon=square(-450, 0), share=0), dict(polygon=square(-450, 200), palettes=dict(cool=1))])
        rows = strings(spec, ROW)
        self.assertGreater(min(r[0] for r in rows), -2000)
        self.assertEqual({r[6] for r in rows if r[0] < 18000}, {list(homes.PALETTES).index("cool")})
        self.assertGreater(len({r[6] for r in rows if r[0] > 21000}), 1)

    def test_a_file_for_each_square_kilometre(self):
        far = scene([house(1, 0, 12), house(2, 1300, 12)])
        index, files, lit = homes.compile_homes(dict(share=1), far, "homes")
        self.assertEqual((index["status"], lit, [round(at[0] / METRE) for at, _ in files]), ("Synthetic", 2, [0, 1000]))
        self.assertTrue(all(abs(v) < 60000 for _, content in files for v in content["strings"]))
        self.assertEqual(homes.compile_homes({}, scene([]), "homes")[1:], ([], 0))

    def test_mistakes_are_named(self):
        bow = [[0, 0], [METRE, METRE], [METRE, 0], [0, METRE]]
        for spec, message in ((dict(shares=1), "unknown keys: shares"), (dict(share=1.1), "from 0 to 1"), (dict(share=-1), "at least 0"),
                              (dict(share=True), "finite"), (dict(things=dict(rocket=1)), "unknown keys: rocket"), (dict(palettes=["warm"]), "object"),
                              (dict(palettes=dict(warm=0)), "weight above 0"), (dict(palettes=dict(warm=1, cool=-1)), "at least 0"), (dict(seed=7), "text"), (dict(without=["house-x"]), "No building has the id house-x"),
                              (dict(neighbourhoods=[dict(share=1)]), "needs polygon"), (dict(neighbourhoods=[dict(polygon=bow)]), "crosses itself")):
            with self.subTest(message=message), self.assertRaisesRegex(ValueError, message):
                homes.compile_homes(spec, scene(ROW), "homes")

    def test_the_roof_edges_are_those_the_game_is_tested_with(self):
        for case in json.loads(FIXTURE.read_text()):
            edges = list(homes.roof_edges(Polygon(case["rings"][0], case["rings"][1:]), 6.4, case["roof"]))
            self.assertEqual(len(edges), len(case["edges"]), case["roof"])
            for (a, b, out, _), known in zip(edges, case["edges"]):
                self.assertLess(math.dist([*a, *b], known), 0.01, case["roof"])
                middle = (a[0] + b[0]) / 2 + 0.1 * out[0], (a[2] + b[2]) / 2 + 0.1 * out[1]
                self.assertFalse(Polygon(case["rings"][0]).covers(Polygon([middle, (middle[0] + 1e-3, middle[1]), (middle[0], middle[1] + 1e-3)])))


if __name__ == "__main__":
    unittest.main()
