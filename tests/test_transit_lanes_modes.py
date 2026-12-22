# SPDX-License-Identifier: GPL-3.0-or-later
"""Which timetable shapes get a path on road lanes, and how mapped stops name their GTFS stop (fictional)."""

import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from harness.geography_osm import build_vectors
from harness.transit_lanes import railed_shapes

STOPS = """<osm version="0.6">
<node id="1" lon="0.001" lat="0.001"><tag k="highway" v="bus_stop"/><tag k="name" v="Mill 01"/>
<tag k="ref" v="4401"/></node>
<node id="2" lon="0.002" lat="0.001"><tag k="highway" v="bus_stop"/><tag k="name" v="Quay 02"/></node>
</osm>"""


class ModeTests(unittest.TestCase):
    def test_only_shapes_without_a_road_vehicle_leave_the_lanes(self):
        shapes = ["tram", "bus", "shared", "extended-tram", "extended-bus", "unused"]
        runs = [("tram", 0), ("bus", 1), ("tram", 2), ("bus", 2), ("gtfs-900", 3), ("gtfs-700", 4)]
        transit = dict(
            patterns=[dict(shape=s) for s in shapes],
            trips=[[f"t{i}", "1", mode, "Mill", pattern, []] for i, (mode, pattern) in enumerate(runs)],
        )
        self.assertEqual(railed_shapes(transit), {"tram", "extended-tram"})


class PlatformReferenceTests(unittest.TestCase):
    def platforms(self, **config):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "stops.osm"
            path.write_text(STOPS)
            context = SimpleNamespace(
                bbox=[0, 0, 0.01, 0.01], config=dict(osm_file="stops.osm", **config), reference=lambda _: path
            )
            features = build_vectors(context)[0]["features"]
        return {f["properties"]["osmId"]: f["properties"] for f in features if f["properties"]["kind"] == "platform"}

    def test_a_named_tag_links_a_mapped_stop_to_the_feed(self):
        rows = self.platforms(transit=dict(platform_ref_tag="ref"))
        self.assertEqual(rows[1]["gtfsId"], "4401")
        self.assertNotIn("gtfsId", rows[2])

    def test_without_the_option_nothing_is_added(self):
        self.assertNotIn("gtfsId", self.platforms()[1])
        self.assertNotIn("gtfsId", self.platforms(transit=dict(file="feed.zip"))[1])


if __name__ == "__main__":
    unittest.main()
