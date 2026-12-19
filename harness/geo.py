# SPDX-License-Identifier: GPL-3.0-or-later
"""Shared local-metre helpers for longitude/latitude geometry.

The harness and the game measure small areas in an equirectangular frame: a degree of latitude is
METRES_PER_DEGREE_LAT and a degree of longitude METRES_PER_DEGREE_LON_EQUATOR times the cosine of the
latitude (the frame's own, or the bbox middle's). scene_tiles.Frame and the game use the same numbers.
"""

import math

from shapely.geometry.polygon import orient

METRES_PER_DEGREE_LAT = 111132
METRES_PER_DEGREE_LON_EQUATOR = 111320


def metres_per_degree_lon(latitude):
    """Metres in one degree of longitude at `latitude` (degrees)."""
    return METRES_PER_DEGREE_LON_EQUATOR * math.cos(math.radians(latitude))


def cumulative(points):
    """Running distance along a polyline, starting at 0 (same units as the points)."""
    out = [0.0]
    for a, b in zip(points, points[1:]):
        out.append(out[-1] + math.dist(a, b))
    return out


def polygon_rings(polygon):
    """A shapely polygon's rings as coordinate lists: the exterior counter-clockwise, then the holes."""
    polygon = orient(polygon, sign=1)
    yield list(polygon.exterior.coords)
    for hole in polygon.interiors:
        yield list(hole.coords)
