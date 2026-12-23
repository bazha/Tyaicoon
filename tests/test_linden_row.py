# SPDX-License-Identifier: GPL-3.0-or-later
"""Linden Row: an invented district where each driveway leads to a different kind of place (#45, part 1)."""
import json
import tempfile
import unittest
from pathlib import Path

from harness.access_sites import review
from harness.area_pipeline import AREA, scene_of
from harness.context import ROOT, BuildContext, area

PROFILE = ROOT / "tests/fixtures/linden-row/area.json"
HOTEL, OFFICE, COURTYARD, DEAD_END, GARAGE, SHOP, EMERGENCY, PRIVATE = 110, 111, 113, 114, 115, 116, 117, 118


class LindenRow(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with tempfile.TemporaryDirectory() as folder:
            config, state = area(str(PROFILE)), {}
            AREA.run(BuildContext(config, Path(folder) / "cache", offline=True), state)
            cls.network = scene_of(state, config)[1]
        cls.sites = {s["ways"][0]: s for s in cls.network["accessSites"]["sites"]}

    def test_each_place_is_decided_by_the_expected_rule(self):
        self.assertEqual(
            {way: s["rule"] for way, s in self.sites.items()},
            {HOTEL: "buildings", OFFICE: "parking-capacity", COURTYARD: "buildings", DEAD_END: "fallback",
             GARAGE: "parking-capacity", SHOP: "parking-area", EMERGENCY: "emergency"},
        )
        self.assertNotIn(PRIVATE, self.sites)

    def test_each_place_has_its_own_use(self):
        self.assertEqual({w: self.sites[w]["uses"] for w in (HOTEL, OFFICE, COURTYARD, SHOP)},
                         {HOTEL: {"hotel": 1}, OFFICE: {"work": 1}, COURTYARD: {"housing": 1}, SHOP: {"shop": 1}})
        garage = self.sites[GARAGE]
        self.assertEqual(set(garage["uses"]), {"hotel", "work", "housing"})
        self.assertIn("use-of-neighbours", garage["assumptions"])

    def test_the_car_parks_are_busy_and_the_driveways_quiet(self):
        order = sorted(self.sites, key=lambda way: -self.sites[way]["arrivalsPerDay"])
        self.assertEqual(order, [SHOP, GARAGE, OFFICE, HOTEL, COURTYARD, DEAD_END, EMERGENCY])
        self.assertEqual(self.sites[OFFICE]["arrivalsPerDay"], 102)
        self.assertLess(self.sites[DEAD_END]["arrivalsPerDay"], 2)

    def test_the_yard_has_two_gates_and_opposite_drives_stay_apart(self):
        self.assertEqual({w: len(s["gates"]) for w, s in self.sites.items() if len(s["gates"]) != 1}, {COURTYARD: 2})
        self.assertEqual(self.sites[GARAGE]["gates"], self.sites[SHOP]["gates"])

    def test_every_access_lane_points_to_its_site(self):
        ids = {s["id"] for s in self.sites.values()}
        for lane in self.network["lanes"]:
            self.assertEqual("site" in lane, lane["trafficRole"] == "local-access", lane["id"])
            self.assertTrue(lane.get("site") is None or lane["site"] in ids)

    def test_the_review_starts_with_the_dead_end_and_the_guess(self):
        self.assertEqual([(s["review"], s["ways"][0]) for s in review(self.network)["sites"][:2]],
                         [("fallback", DEAD_END), ("guess", COURTYARD)])

    def test_the_district_is_the_same_without_the_option(self):
        config = json.loads(PROFILE.read_text()) | {"_directory": str(PROFILE.parent)}
        del config["access_sites"]
        with tempfile.TemporaryDirectory() as folder:
            state = {}
            AREA.run(BuildContext(config, Path(folder) / "cache", offline=True), state)
            plain = scene_of(state, config)[1]
        stripped = dict(self.network, lanes=[{k: v for k, v in l.items() if k != "site"} for l in self.network["lanes"]])
        del stripped["accessSites"]
        stripped["stats"] = {k: v for k, v in stripped["stats"].items() if k != "accessSites"}
        self.assertEqual(stripped, plain)


if __name__ == "__main__":
    unittest.main()
