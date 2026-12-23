# SPDX-License-Identifier: GPL-3.0-or-later
"""The fictional station survives normal builds, tiling and cache changes."""

import copy
import json
import shutil
import unittest
from types import SimpleNamespace

from test_cli import CityCommands
from harness.context import ROOT
from harness.rail_station import validate_rail_station
from harness.scene_tiles import merged_manifest


class RailStationValidationTests(unittest.TestCase):
    def setUp(self):
        self.station = json.loads((ROOT / "examples/harbor/rail-station.json").read_text())

    def test_invalid_profiles_are_rejected(self):
        changes = [
            ("version", True),
            ("track", [[0, 0], [0, 0]]),
            ("stop", [181, 0]),
            ("side", 0),
            ("platformWidth", -1),
            ("color", "red"),
            ("date", "2026-02-30"),
            ("crowd", -1),
        ]
        for key, value in changes:
            with self.subTest(key=key), self.assertRaises(ValueError):
                validate_rail_station(dict(self.station, **{key: value}))

    def test_platform_geometry_and_camera_are_safe(self):
        for changes in (
            {"stop": [0, 0.00060]},
            {"track": [[-0.0002, 0.00055], [0.0014, 0.00055]]},
            {"track": [[-0.0014, 0.00055], [0.0002, 0.00055]]},
            {"platformWidth": 0.99},
            {"crowd": 37},
            {"cameraOffset": [1, 0, 3]},
            {"cameraOffset": [1, 2]},
            {"cameraOffset": [1, float("nan"), 3]},
            {"cameraOffset": [True, 2, 3]},
        ):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                validate_rail_station(dict(self.station, **changes))
        validate_rail_station(dict(self.station, cameraOffset=[1, 2, 3], crowd=36, platformWidth=1))

    def test_train_occupancy_includes_approach_and_departure(self):
        station = copy.deepcopy(self.station)
        station["calls"][1].update(arrival="15:31:09", departure="15:32:09")
        with self.assertRaises(ValueError):
            validate_rail_station(station)
        station["calls"][1].update(arrival="15:31:10", departure="15:32:10")
        validate_rail_station(station)

    def test_joined_scenes_keep_distinct_stations_and_reject_conflicts(self):
        def source(key, station):
            return SimpleNamespace(key=key, scene=dict(
                bbox=[-0.002, -0.002, 0.002, 0.002], rail_station=station
            ))

        other = dict(self.station, id="other")
        merged = merged_manifest([source("a", self.station), source("b", other)])
        self.assertEqual([s["id"] for s in merged["rail_stations"]], ["alder-harbor", "other"])
        single = merged_manifest([source("a", self.station), source("b", self.station)])
        self.assertEqual(single["rail_station"], self.station)
        with self.assertRaises(ValueError):
            merged_manifest([source("a", self.station), source("b", dict(self.station, crowd=1))])

    def test_consist_and_passenger_roles(self):
        spec = {"style": "dmu", "cars": 1, "length_m": 26.4}
        validate_rail_station(dict(self.station, consist=spec))
        for changes in ({"cars": True}, {"style": "bus"}, {"width_m": -1}, {"roof": "blue"}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                validate_rail_station(dict(self.station, consist=dict(spec, **changes)))
        for kind in ("unknown", "terminal"):
            call = dict(self.station["calls"][0], kind=kind)
            with self.subTest(kind=kind), self.assertRaises(ValueError):
                validate_rail_station(dict(self.station, calls=[call]))

    def test_calls_require_dwell_flags_and_shared_track_availability(self):
        for changes in ({"departure": "15:28:30"}, {"estimatedArrival": 1},
                        {"direction": 0}, {"arrival": "25:00:00"}):
            station = copy.deepcopy(self.station)
            station["calls"][0].update(changes)
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                validate_rail_station(station)
        station = copy.deepcopy(self.station)
        station["calls"][1].update(arrival="15:28:30", departure="15:30:00")
        with self.assertRaises(ValueError):
            validate_rail_station(station)


class RailStationPipelineTests(CityCommands):
    def test_profile_is_optional_and_invalidates_warm_build(self):
        profile_dir = self.root / "harbor-profile"
        shutil.copytree(ROOT / "examples" / "harbor", profile_dir)
        profile = profile_dir / "area.json"
        config = json.loads(profile.read_text())
        self.build(profile, "--tiles")
        scene = self.output / "harbor" / "scene.json"
        tiles = self.output / "harbor-tiles" / "scene.json"
        features = json.loads(scene.read_text())["geography"]["features"]
        rails = [f for f in features if f["properties"]["kind"] == "rail"]
        self.assertTrue(any(f["properties"]["gauge_mm"] == 1435 for f in rails))
        self.assertEqual(json.loads(scene.read_text())["rail_station"],
                         json.loads(tiles.read_text())["rail_station"])
        self.build(profile, "--tiles")
        stages = json.loads((scene.parent / "stages.json").read_text())["stages"]
        self.assertTrue(all(row["hit"] for row in stages))

        station_file = profile_dir / config["rail_station_file"]
        station = json.loads(station_file.read_text())
        station["crowd"] += 1
        station_file.write_text(json.dumps(station))
        self.build(profile, "--tiles")
        self.assertEqual(json.loads(scene.read_text())["rail_station"]["crowd"], station["crowd"])
        self.assertEqual(json.loads(tiles.read_text())["rail_station"]["crowd"], station["crowd"])

        del config["rail_station_file"]
        profile.write_text(json.dumps(config))
        self.build(profile, "--tiles")
        self.assertNotIn("rail_station", json.loads(scene.read_text()))
        self.assertNotIn("rail_station", json.loads(tiles.read_text()))


if __name__ == "__main__":
    unittest.main()
