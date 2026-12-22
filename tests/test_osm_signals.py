# SPDX-License-Identifier: GPL-3.0-or-later
"""Signal heads estimated from OpenStreetMap controls, on fictional streets near the equator (1e-5 degree ~ 1.11 m)."""

import unittest

from shapely.geometry import box

from harness.osm_signals import estimate_heads
from harness.street_space import StreetIndex
from harness.traffic_network import _connect_heads

M = 1 / 111132
BOUNDS = box(-0.01, -0.01, 0.01, 0.01)


class Town:
    def __init__(self, nodes, roads, signals):
        self.nodes = nodes
        ways = [
            (way, tags, [(x * M, y * M) for x, y in (nodes[n] for n in refs)], refs)
            for way, refs, tags in roads
        ]
        self.heads, self.report = estimate_heads(ways, signals, BOUNDS)

    def rows(self, purpose):
        """node -> [(x, y, bearing)] in metres."""
        out = {}
        for f in self.heads:
            p = f["properties"]
            if p["purpose"] == purpose:
                x, y = f["geometry"]["coordinates"]
                out.setdefault(p["osmId"], []).append((x / M, y / M, p["bearing"]))
        return {k: sorted(v) for k, v in out.items()}


# A cross of two 6 m streets with 100 m arms: 1 is the junction; 2 east, 3 north, 4 west, 5 south.
CROSS = {1: (0, 0), 2: (100, 0), 3: (0, 100), 4: (-100, 0), 5: (0, -100)}
STREET = dict(highway="tertiary", width="6")
LIGHTS = dict(highway="traffic_signals")
ZEBRA = dict(highway="crossing", crossing="traffic_signals")


class OsmSignalTests(unittest.TestCase):
    def assertHeads(self, rows, expected):
        """Positions to 5 cm: the coordinates are rounded to a centimetre."""
        self.assertEqual({k: len(v) for k, v in rows.items()}, {k: len(v) for k, v in expected.items()})
        for node, heads in expected.items():
            for got, want in zip(rows[node], sorted(heads)):
                for a, b in zip(got, want):
                    self.assertAlmostEqual(a, b, delta=0.05)

    def test_a_signalled_junction_has_one_head_on_every_approach(self):
        town = Town(CROSS, [(10, [4, 1, 2], STREET), (11, [5, 1, 3], STREET)], {1: LIGHTS})
        # 3 m to the edge of the crossing street and the setback; 3 m to the own kerb and 0.75 m beyond it.
        self.assertHeads(
            town.rows("Vehicle"),
            {1: [(-5.6, -3.75, 270), (-3.75, 5.6, 0), (3.75, -5.6, 180), (5.6, 3.75, 90)]},
        )
        for f in town.heads:
            p = f["properties"]
            self.assertEqual(
                (p["kind"], p["evidence"], p["appearance"]), ("signal", "Estimated", "Synthetic")
            )
            self.assertEqual(p["regulation"], "osm-node-1-regulation")

    def test_a_oneway_street_has_no_head_for_traffic_that_cannot_come(self):
        town = Town(
            CROSS, [(10, [4, 1, 2], STREET | dict(oneway="yes")), (11, [5, 1, 3], STREET)], {1: LIGHTS}
        )
        self.assertEqual([b for _, _, b in town.rows("Vehicle")[1]], [270, 0, 180])

    def test_the_stop_line_mapped_before_the_junction_takes_the_head(self):
        nodes = CROSS | {6: (-12, 0)}
        town = Town(
            nodes,
            [(10, [4, 6, 1, 2], STREET), (11, [5, 1, 3], STREET)],
            {1: LIGHTS, 6: LIGHTS | {"traffic_signals:direction": "forward"}},
        )
        rows = town.rows("Vehicle")
        self.assertHeads({6: rows[6]}, {6: [(-13.0, -3.75, 270)]})
        self.assertEqual([b for _, _, b in rows[1]], [0, 180, 90])

    def test_crossings_on_the_arms_stop_arriving_traffic_only(self):
        # The junction itself is not mapped as signalled, the crossings on two arms are.
        nodes = CROSS | {6: (-10, 0), 7: (0, 10)}
        town = Town(nodes, [(10, [4, 6, 1, 2], STREET), (11, [5, 1, 7, 3], STREET)], {6: ZEBRA, 7: ZEBRA})
        self.assertHeads(town.rows("Vehicle"), {6: [(-12.6, -3.75, 270)], 7: [(-3.75, 12.6, 0)]})
        # Two heads at each crossing, facing each other over the road, clear of the zebra and of the vehicle head.
        self.assertHeads(
            town.rows("Pedestrian"),
            {6: [(-12.1, 3.75, 180), (-7.9, -3.75, 0)], 7: [(-3.75, 7.9, 90), (3.75, 12.1, 270)]},
        )

    def test_a_crossing_between_junctions_stops_both_directions(self):
        nodes = CROSS | {6: (-60, 0)}
        town = Town(nodes, [(10, [4, 6, 1, 2], STREET), (11, [5, 1, 3], STREET)], {6: ZEBRA})
        self.assertEqual([b for _, _, b in town.rows("Vehicle")[6]], [270, 90])

    def test_a_foot_and_a_cycle_crossing_side_by_side_share_their_poles(self):
        nodes = CROSS | {6: (-60, 0), 7: (-55, 0)}
        town = Town(nodes, [(10, [4, 6, 7, 1, 2], STREET), (11, [5, 1, 3], STREET)], {6: ZEBRA, 7: ZEBRA})
        self.assertEqual({k: len(v) for k, v in town.rows("Pedestrian").items()}, {6: 2})
        self.assertEqual(
            {k: [b for *_, b in v] for k, v in town.rows("Vehicle").items()}, {6: [270], 7: [90]}
        )

    def test_a_bus_street_has_signals_and_a_driveway_has_none(self):
        bus = STREET | dict(motor_vehicle="no", bus="yes")
        nodes = CROSS | {8: (30, 40)}
        town = Town(
            nodes,
            [(10, [4, 1, 2], STREET), (11, [5, 1, 3], bus), (12, [1, 8], dict(highway="service"))],
            {1: LIGHTS},
        )
        self.assertEqual(len(town.rows("Vehicle")[1]), 4)
        self.assertNotIn(12, {f["properties"]["roadId"] for f in town.heads})

    def test_a_street_mapped_together_with_its_tram_track_keeps_its_heads(self):
        shared = STREET | dict(railway="tram", width="10")
        town = Town(CROSS, [(10, [4, 1, 2], STREET), (11, [5, 1, 3], shared)], {1: LIGHTS})
        # 5 m to the edge of the shared street, so every pole stands clear of its 10 m carriageway.
        self.assertHeads(
            town.rows("Vehicle"),
            {1: [(-7.6, -3.75, 270), (-5.75, 5.6, 0), (5.75, -5.6, 180), (7.6, 3.75, 90)]},
        )

    def test_a_tram_track_alone_is_no_street(self):
        track = dict(railway="tram")
        for tags in (track, track | dict(highway="footway")):
            town = Town(CROSS, [(10, [4, 1, 2], STREET), (11, [5, 1, 3], tags)], {1: LIGHTS})
            heads = town.rows("Vehicle")[1]
            self.assertEqual([b for *_, b in heads], [270, 90])
            for x, y, _ in heads:
                self.assertGreater(abs(x), 1.4, (x, y))

    def test_a_driveway_at_a_t_has_no_head(self):
        driveway = dict(highway="service", service="driveway")
        street = (10, [4, 1, 2], STREET)
        town = Town(CROSS, [street, (11, [5, 1], driveway)], {1: LIGHTS})
        self.assertEqual({k: [b for *_, b in v] for k, v in town.rows("Vehicle").items()}, {1: [270, 90]})
        self.assertEqual({f["properties"]["roadId"] for f in town.heads}, {10})
        # Nor does it turn the pedestrian heads of a crossing at its mouth, whichever way comes first.
        lane = (11, [5, 1], driveway | dict(width="3"))
        for roads in ([street, lane], [lane, street]):
            heads = Town(CROSS, roads, {1: ZEBRA}).rows("Pedestrian")
            self.assertHeads(heads, {1: [(-2.1, 3.75, 180), (2.1, -3.75, 0)]})

    def test_a_control_on_a_service_road_keeps_its_heads(self):
        # The exit of a depot, and a street that goes on as a service road.
        yard = dict(highway="service")
        for roads in ([(10, [4, 1, 2], yard)], [(10, [4, 1], STREET), (11, [1, 2], yard)]):
            town = Town(CROSS, roads, {1: LIGHTS})
            self.assertEqual([b for *_, b in town.rows("Vehicle")[1]], [270, 90])

    def test_no_pole_stands_on_a_carriageway(self):
        # A slip lane runs where the kerb of the western approach would be.
        nodes = CROSS | {8: (-100, -6), 9: (-1, -6)}
        slip = dict(highway="tertiary_link", width="4", oneway="yes")
        town = Town(
            nodes, [(10, [4, 1, 2], STREET), (11, [5, 1, 3], STREET), (12, [8, 9], slip)], {1: LIGHTS}
        )
        for x, y, _ in town.rows("Vehicle")[1]:
            self.assertFalse(-100 < x < -1 and abs(y + 6) < 2, (x, y))

    def test_the_network_binds_a_head_to_the_control_it_was_estimated_for(self):
        # The nearer control belongs to the other carriageway; proximity alone would be ambiguous or wrong.
        index = StreetIndex([-0.01, -0.01, 0.01, 0.01])
        a = dict(id="osm-node-1-regulation", kind="signal", xy=(0, 0))
        b = dict(id="osm-node-2-regulation", kind="signal", xy=(12 * M, 0))
        head = dict(id="h", kind="signalHead", xy=(8 * M, 0), regulation=a["id"])
        _connect_heads([a, b, head], index)
        self.assertEqual((head["control"], a["heads"]), (a["id"], ["h"]))
        self.assertNotIn("heads", b)

    def test_a_pedestrian_head_names_its_crossing_in_the_compiled_network(self):
        from harness.traffic_network import compile_network

        nodes = {4: (-100, 0), 6: (-60, 0), 7: (-54, 0), 1: (0, 0), 2: (100, 0)}
        town = Town(nodes, [(10, [4, 6, 7, 1, 2], STREET)], {6: ZEBRA})
        at = {n: (x * M, y * M) for n, (x, y) in nodes.items()}
        point = lambda key, n, **p: dict(  # noqa: E731
            id=key, geometry=dict(type="Point", coordinates=at[n]), properties=dict(osmId=n, **p)
        )
        features = [
            dict(
                id="road-10",
                geometry=dict(type="LineString", coordinates=[at[n] for n in (4, 6, 7, 1, 2)]),
                properties=dict(kind="road", osmId=10, highway="tertiary", motorDirections=[True, True]),
            ),
            point("osm-node-6-regulation", 6, kind="regulated"),
            point("osm-node-6-crossing-0", 6, kind="crossing"),
            point("osm-node-7-crossing-0", 7, kind="crossing"),
            *town.heads,
        ]
        network = compile_network(
            list(BOUNDS.bounds), at, [[10, 4, 4, [4, 6, 7, 1, 2]]], [], {}, features, edge_metadata={}
        )
        heads = [c for c in network["controls"] if c["kind"] == "signalHead"]
        self.assertEqual(
            sorted((h["purpose"], h["control"], h.get("crossing")) for h in heads),
            [("Pedestrian", "osm-node-6-regulation", "osm-node-6-crossing-0")] * 2
            + [("Vehicle", "osm-node-6-regulation", None)] * 2,
        )


if __name__ == "__main__":
    unittest.main()
