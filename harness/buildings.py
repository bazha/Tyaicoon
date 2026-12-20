# SPDX-License-Identifier: GPL-3.0-or-later
"""Small-area metric projection and footprint repair."""

import math

from .footprint_geometry import _as_polygon, _polygon_parts, projection


def _estimated_height(area, defaults=None):
    """(height_m, method) of a building with no mapped height or storeys, from its footprint in square metres. The
    steps are the built-in ones unless the city's `defaults.height_guess` (harness/ordinary_defaults.py) gives its own."""
    from .ordinary_defaults import BUILTIN

    return (defaults or BUILTIN).guess(area)
