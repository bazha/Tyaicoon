# SPDX-License-Identifier: GPL-3.0-or-later
"""Mapped car parks on a small fictional extract."""
import json
import tempfile
import unittest
from pathlib import Path
from xml.sax.saxutils import quoteattr

from harness.area_pipeline import AREA
from harness.context import BuildContext
from harness.parking import area_parking, capacity

BBOX = [5.0, 53.0, 5.01, 53.01]


class Extract:
    """OSM XML with square ways; one unit is 0.0001 degree from the south-west corner."""

    def __init__(self):
        self.nodes, self.ways, self.relations, self.next = [], [], [], 1000

    @staticmethod
    def tags(tags):
        return "".join(f"<tag k={quoteattr(k)} v={quoteattr(v)}/>" for k, v in tags.items())

    def node(self, x, y, key=None, **tags):
        key = key or self.next
        self.next += 1
        self.nodes.append(f'<node id="{key}" lon="{5 + x / 1e4:.7f}" lat="{53 + y / 1e4:.7f}">{self.tags(tags)}</node>')
        return key

    def square(self, key, x, y, size, tags=None):
        refs = [self.node(x + dx * size, y + dy * size) for dx, dy in ((0, 0), (1, 0), (1, 1), (0, 1))]
        nds = "".join(f'<nd ref="{r}"/>' for r in [*refs, refs[0]])
        self.ways.append(f'<way id="{key}">{nds}{self.tags(tags or {})}</way>')

    def relation(self, key, members, tags):
        rows = "".join(f'<member type="way" ref="{r}" role="{role}"/>' for r, role in members)
        self.relations.append(f'<relation id="{key}">{rows}{self.tags(dict(tags, type="multipolygon"))}</relation>')

    def text(self):
        return f'<osm version="0.6">{"".join(self.nodes + self.ways + self.relations)}</osm>'


LOT = {"amenity": "parking"}


class ParkingTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.osm = Extract()

    def context(self, **config):
        (self.root / "area.osm").write_text(self.osm.text())
        config = dict(id="toy", bbox=BBOX, osm_file="area.osm", _directory=str(self.root), **config)
        return BuildContext(config, self.root / "cache", offline=True)

    def read(self):
        return area_parking(self.context())

    def test_capacity_needs_a_plain_positive_number(self):
        for value, expected in (("40", 40), (" 8 ", 8), ("0", None), ("yes", None), ("20-30", None), ("5;6", None),
                                ("-4", None), ("²", None)):
            self.assertEqual(capacity({"capacity": value}), expected, value)
        self.assertIsNone(capacity({}))

    def test_lot_records_area_form_access_and_mapped_capacity(self):
        self.osm.square(1, 10, 10, 5, dict(LOT, parking="surface", access="customers", capacity="40"))
        lot = self.read()["lots"][0]
        self.assertEqual(
            {k: lot[k] for k in ("id", "form", "access", "capacity", "capacity_status")},
            dict(id="parking-osm-way-1", form="surface", access="customers", capacity=40, capacity_status="Observed"),
        )
        # 0.0005 degree is about 55.7 m north and 33.5 m east at latitude 53.
        self.assertAlmostEqual(lot["area_m2"], 55.7 * 33.5, delta=20)

    def test_unknown_capacity_stays_absent_and_is_reported(self):
        self.osm.square(1, 10, 10, 5, LOT)
        self.osm.square(2, 20, 10, 5, dict(LOT, capacity="many"))
        result = self.read()
        self.assertFalse(any("capacity" in lot for lot in result["lots"]))
        self.assertEqual(result["report"]["unreadable_capacity"], ["parking-osm-way-2"])
        self.assertEqual(result["report"]["with_capacity"], 0)

    def test_parking_building_uses_the_storeys_of_its_own_side_of_the_ground(self):
        levels = {"building:levels": "5", "building:levels:underground": "2"}
        self.osm.square(1, 10, 10, 5, {"building": "parking", **levels})
        self.osm.square(2, 20, 10, 5, {**LOT, "parking": "underground", **levels})
        self.osm.square(3, 30, 10, 5, {"building": "office", **levels})
        self.assertEqual([(l["form"], l["levels"]) for l in self.read()["lots"]], [("multi-storey", 5), ("underground", 2)])

    def test_garage_entrance_keeps_its_own_capacity(self):
        self.osm.node(50, 50, 7, amenity="parking_entrance", parking="underground", capacity="800")
        result = self.read()
        self.assertEqual(result["lots"], [])
        self.assertEqual([(e["id"], e["capacity"]) for e in result["entrances"]], [("parking-osm-node-7", 800)])

    def test_point_inside_a_lot_is_the_same_car_park(self):
        self.osm.square(1, 10, 10, 5, LOT)
        self.osm.node(12, 12, 7, **LOT)
        self.osm.node(60, 60, 8, **LOT)
        self.assertEqual([p["id"] for p in self.read()["points"]], ["parking-osm-node-8"])

    def test_a_point_gives_its_capacity_to_the_building_around_it(self):
        self.osm.square(1, 10, 10, 5, {"building": "parking"})
        self.osm.node(12, 12, 7, **LOT, capacity="300")
        result = self.read()
        lot = result["lots"][0]
        self.assertEqual((lot["capacity"], lot["capacity_status"]), (300, "Observed"))
        self.assertTrue(lot["capacity_source"].endswith("/node/7"))
        self.assertEqual((result["points"], result["report"]["with_capacity"]), ([], 1))

    def test_a_lot_keeps_its_own_capacity(self):
        self.osm.square(1, 10, 10, 5, dict(LOT, capacity="40"))
        self.osm.node(12, 12, 7, **LOT, capacity="300")
        result = self.read()
        lot = result["lots"][0]
        self.assertEqual(lot["capacity"], 40)
        self.assertTrue(lot["capacity_source"].endswith("/way/1"))
        self.assertEqual(result["report"]["unassigned_capacity"], [])

    def test_an_unclear_capacity_is_reported_and_not_assigned(self):
        self.osm.square(1, 10, 10, 10, LOT)
        self.osm.square(2, 15, 10, 10, LOT)
        self.osm.node(17, 12, 7, **LOT, capacity="300")  # inside both lots
        self.osm.square(3, 50, 10, 10, LOT)
        self.osm.node(52, 12, 8, **LOT, capacity="20")  # two numbers for one lot
        self.osm.node(55, 15, 9, **LOT, capacity="30")
        result = self.read()
        self.assertFalse(any("capacity" in lot for lot in result["lots"]))
        self.assertEqual(result["report"]["unassigned_capacity"], [f"parking-osm-node-{n}" for n in (7, 8, 9)])

    def test_multipolygon_counts_once_and_leaves_out_its_hole(self):
        self.osm.square(1, 10, 10, 10, LOT)
        self.osm.square(2, 12, 12, 5)
        self.osm.relation(9, [(1, "outer"), (2, "inner")], LOT)
        self.osm.square(3, 40, 10, 10, LOT)
        lots = {lot["id"]: lot["area_m2"] for lot in self.read()["lots"]}
        self.assertEqual(set(lots), {"parking-osm-relation-9", "parking-osm-way-3"})
        self.assertAlmostEqual(lots["parking-osm-relation-9"] / lots["parking-osm-way-3"], 0.75, places=2)

    def test_relation_cut_by_the_extract_is_reported_without_an_area(self):
        self.osm.square(1, 10, 10, 10, LOT)
        self.osm.relation(9, [(1, "outer"), (99, "outer")], LOT)
        result = self.read()
        self.assertEqual(result["lots"], [])
        self.assertEqual(result["report"]["incomplete_relations"], ["9"])

    def test_bounds_keep_a_crossing_lot_whole_and_drop_the_rest(self):
        self.osm.square(1, 95, 10, 10, LOT)
        self.osm.square(2, 40, 10, 10, LOT)
        self.osm.square(3, 120, 10, 10, LOT)
        self.osm.node(120, 50, 7, amenity="parking_entrance")
        result = self.read()
        lots = {lot["id"]: lot["area_m2"] for lot in result["lots"]}
        self.assertEqual(set(lots), {"parking-osm-way-1", "parking-osm-way-2"})
        self.assertAlmostEqual(lots["parking-osm-way-1"], lots["parking-osm-way-2"], delta=1)
        self.assertEqual(result["entrances"], [])

    def test_disused_car_parks_and_open_ways_are_left_out(self):
        self.osm.square(1, 10, 10, 5, dict(LOT, disused="yes"))
        a, b = self.osm.node(30, 30), self.osm.node(35, 30)
        self.osm.ways.append(f'<way id="2"><nd ref="{a}"/><nd ref="{b}"/>{Extract.tags(LOT)}</way>')
        self.assertEqual(self.read()["lots"], [])

    def test_stage_is_opt_in_and_its_slot_is_plain_json(self):
        self.osm.square(1, 10, 10, 5, LOT)
        for config, expected in (({}, None), (dict(access_sites=True), 1)):
            state = {}
            AREA.run(self.context(**config), state, only={"parking"})
            if expected is None:
                self.assertNotIn("_parking", state)
            else:
                self.assertEqual(state["_parking"]["report"]["lots"], expected)
                json.dumps(state["_parking"], allow_nan=False)


if __name__ == "__main__":
    unittest.main()
