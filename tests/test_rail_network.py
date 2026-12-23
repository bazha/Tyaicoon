# SPDX-License-Identifier: GPL-3.0-or-later
"""A joined city can replay the same mapped track in both directions."""
from copy import deepcopy
import json
from pathlib import Path
import unittest

from harness.rail_network import attach, compile_network


class RailNetworkTest(unittest.TestCase):
    def setUp(self):
        base = Path(__file__).resolve().parents[1] / "examples/harbor/rail-station.json"
        a = json.loads(base.read_text())
        b = deepcopy(a)
        b.update(id="east", name="East Quay", stop=[0.009874, -.000461])
        b["track"] = [[x + .01, y] for x, y in b["track"]]
        b["calls"][0].update(arrival="15:32:00", departure="15:33:00")
        b["calls"][1].update(arrival="16:06:00", departure="16:07:00")
        self.network = dict(version=1, stations=[a, b], gaugeMm=1435,
                            tracks={"quay": [a["stop"], [.004, .0001], b["stop"]]},
                            services=[dict(number=call["number"], date=a["date"], line="quay",
                                           stations=[a["id"], b["id"]][::call["direction"]])
                                      for call in a["calls"]])

    def test_daily_repeat_requires_one_source_day_and_boolean(self):
        spec = {**self.network, "repeatDaily": True}
        network = compile_network(spec)["rail_network"]
        self.assertIs(network["repeatDaily"], True)
        self.assertEqual(network["journeys"][0]["date"], self.network["stations"][0]["date"])
        self.assertNotIn("repeatDaily", compile_network(self.network)["rail_network"])
        with self.assertRaises(ValueError):
            compile_network({**spec, "repeatDaily": "true"})
        spec = deepcopy(spec)
        spec["stations"][1]["date"] = "2026-03-04"
        with self.assertRaises(ValueError):
            compile_network(spec)

    def test_both_directions(self):
        scene = attach({"bbox": [-.01, -.01, .02, .01]}, self.network)
        trips = scene["rail_network"]["journeys"]
        self.assertEqual([x["reverse"] for x in trips], [False, True])
        self.assertEqual([s["at"] for s in trips[1]["stops"]], [0, 2])
        self.assertEqual(attach(deepcopy(scene), self.network), scene)

    def test_no_missing_segments_or_unpaired_calls(self):
        with self.assertRaises(ValueError):
            attach({"bbox": [-.01, -.01, .002, .01]}, self.network)
        for key in ("services", "stations"):
            spec = deepcopy(self.network)
            spec[key].pop()
            with self.assertRaises(ValueError):
                compile_network(spec)
        self.network["tracks"]["quay"].pop()
        with self.assertRaises(ValueError):
            compile_network(self.network)

    def test_out_of_order(self):
        self.network["services"][0]["stations"].reverse()
        with self.assertRaises(ValueError):
            compile_network(self.network)

    def test_level_crossings_are_validated_and_preserved(self):
        point = self.network["tracks"]["quay"][1]
        crossing = dict(id="quay-road", name="Quay Road", grade="level", line="quay",
                        point=point, road=[[.004, -.001], point, [.004, .001]],
                        width=6.5, barrier="half", walkers=4, walkSide=1,
                        source="https://www.openstreetmap.org/node/123")
        self.network["crossings"] = [crossing]
        network = compile_network(self.network)["rail_network"]
        self.assertEqual(network["crossings"], [crossing])
        invalid = {
            "id": "", "name": "", "grade": "bridge", "bridge": True, "tunnel": "yes",
            "line": "missing", "point": [0, 0], "road": [point, [.004, .001]],
            "width": float("nan"), "barrier": "full", "walkers": 13,
            "walkSide": True, "source": "invalid", "alignments": [{"runningOffset": 2, "point": [1, 2]}],
            "tags": {"bridge": "yes"},
        }
        for field, value in invalid.items():
            with self.subTest(field=field), self.assertRaises(ValueError):
                compile_network({**self.network, "crossings": [{**crossing, field: value}]})
        with self.assertRaises(ValueError):
            compile_network({**self.network, "crossings": [crossing, crossing]})
        with self.assertRaises(ValueError):
            compile_network({**self.network, "crossings": None})

    def test_platform_reservations_and_invalid_running_offsets(self):
        for station in self.network["stations"]:
            station["tracks"] = [0, -12]
            other = deepcopy(station["calls"][0])
            other.update(number="parallel", trackIndex=1)
            station["calls"].append(other)
        service = dict(self.network["services"][0], number="parallel", family="730ml", runningOffset=-8)
        self.network["services"].append(service)
        journey = compile_network(self.network)["rail_network"]["journeys"][-1]
        self.assertEqual(journey["consist"]["cars"], 3)
        self.assertEqual(journey["runningOffset"], -8)
        station = self.network["stations"][0]
        for index in (0, -1, 2, True):
            station["calls"][-1]["trackIndex"] = index
            with self.assertRaises(ValueError):
                compile_network(self.network)
        station["calls"][-1]["trackIndex"] = 1
        for key, value in (("family", "other"), ("runningOffset", float("nan"))):
            with self.assertRaises(ValueError):
                compile_network({**self.network, "services": self.network["services"][:-1] + [dict(service, **{key: value})]})
        station["tracks"] = [0, 3]
        with self.assertRaises(ValueError):
            compile_network(self.network)

    def test_demonstrations_cannot_change_public_calls_or_leave_the_map(self):
        day = self.network["stations"][0]["date"]
        demo = dict(id="port-demo", label="Container freight", route="Quay to Dock",
                    kind="freight", date=day, start="14:00:00", duration=80,
                    cars=5, line="quay", end=2)
        original = compile_network(self.network)
        self.network["demonstrations"] = [demo]
        updated = compile_network(self.network)
        self.assertEqual(original["rail_stations"], updated["rail_stations"])
        self.assertEqual(original["rail_network"]["journeys"], updated["rail_network"]["journeys"])
        for field, value in (("id", self.network["services"][0]["number"]), ("kind", "other"),
                             ("line", "unknown"), ("start", "23:59:55"), ("cars", 0),
                             ("cars", 25), ("duration", 0), ("end", 3), ("date", "1998-01-01")):
            with self.subTest(field=field), self.assertRaises(ValueError):
                compile_network({**self.network, "demonstrations": [{**demo, field: value}]})
        with self.assertRaises(ValueError):
            compile_network({**self.network, "demonstrations": [demo, demo]})

        with self.assertRaises(ValueError):
            compile_network({**self.network, "demonstrations": [{**demo, "cars": 24, "end": 1}]})
        with self.assertRaises(ValueError):
            compile_network({**self.network, "decks": [{"ends": [[0, 0], [1, 1]], "lift": 1}]})
