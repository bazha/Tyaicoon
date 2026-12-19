# SPDX-License-Identifier: GPL-3.0-or-later
import math
import unittest

from shapely.geometry import Polygon

from harness.geo import (
    METRES_PER_DEGREE_LAT,
    METRES_PER_DEGREE_LON_EQUATOR,
    cumulative,
    metres_per_degree_lon,
    polygon_rings,
)
from harness.scene_tiles import METRES_LAT, METRES_LON_EQUATOR


class GeoTest(unittest.TestCase):
    def test_the_tile_frame_uses_the_shared_constants(self):
        self.assertEqual((METRES_LAT, METRES_LON_EQUATOR), (METRES_PER_DEGREE_LAT, METRES_PER_DEGREE_LON_EQUATOR))

    def test_a_degree_of_longitude_shrinks_with_latitude(self):
        self.assertEqual(metres_per_degree_lon(0), METRES_PER_DEGREE_LON_EQUATOR)
        self.assertEqual(metres_per_degree_lon(60), 111320 * math.cos(math.radians(60)))

    def test_cumulative_distance_along_a_polyline(self):
        self.assertEqual(cumulative([(0, 0), (3, 4), (3, 10)]), [0.0, 5.0, 11.0])

    def test_rings_run_counter_clockwise_outside_and_clockwise_in_holes(self):
        # A fictional courtyard block, drawn clockwise, with a square courtyard.
        block = Polygon([(0, 0), (0, 10), (10, 10), (10, 0)], [[(4, 4), (6, 4), (6, 6), (4, 6)]])
        outside, hole = list(polygon_rings(block))
        self.assertGreater(Polygon(outside).exterior.is_ccw, 0)
        self.assertFalse(Polygon(hole).exterior.is_ccw)


if __name__ == "__main__":
    unittest.main()
