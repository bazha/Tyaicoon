# SPDX-License-Identifier: GPL-3.0-or-later
import unittest

from shapely.geometry import MultiPolygon, Polygon, box

from harness.footprint_geometry import _as_polygon


class RepairTests(unittest.TestCase):
    collapsed = Polygon([(0, 0)] * 4)  # a ring whose vertices all fell on one point

    def test_a_ring_collapsed_to_a_point_does_not_stop_the_repair(self):
        field = box(5, 0, 9, 4)
        self.assertTrue(_as_polygon(MultiPolygon([self.collapsed, field])).equals(field))

    def test_the_remaining_parts_are_still_repaired(self):
        crossed = Polygon([(5, 0), (9, 4), (9, 0), (5, 4)])  # a bow tie: two triangles of 4 m2
        repaired = _as_polygon(MultiPolygon([self.collapsed, crossed]))
        self.assertTrue(repaired.is_valid)
        self.assertAlmostEqual(repaired.area, 8)

    def test_nothing_but_collapsed_rings_is_no_polygon(self):
        self.assertIsNone(_as_polygon(MultiPolygon([self.collapsed, Polygon([(3, 3)] * 4)])))
