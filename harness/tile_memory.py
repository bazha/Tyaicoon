# SPDX-License-Identifier: GPL-3.0-or-later
"""What a leaf tile will cost a phone in memory once it is built, estimated from what is in it.

Phones start a tile only while its cost fits under a ceiling (game/src/tiles.js), so they need the cost before the tile is
loaded. The size of its file is a poor guide. A model's vertices are long as text and small as buffers, a wood is a few
bytes of file per tree and two kilobytes of memory, and any change of the file format moves the whole scale. The build
knows the content, so it writes the estimate into the manifest: `memory_bytes` of a tile entry. The viewer adds its margin
and, for a parent tile, sums its leaves (leafCost, parentEnvelope). A bundle without the number keeps the old rule.

The cost is what the viewer counts for a built tile on the phone profile: the larger of its GPU buffers and textures
(estimateBytes) and its heap (heapBytes, and the parsed record: three bytes per byte of a JSON file, and what is in it for a
binary one or a trimmed terrain window). Both are sums of content times the weights below. The ground texture's weight follows from its format, RGBA with mipmaps on the GPU and
without on the heap. The others were fitted (non-negative least squares on the relative error, each bundle with the same
weight) to 2,025 leaves measured in Chrome with the viewer's own code on the phone profile: a city centre from
OpenStreetMap at 125, 250, 500 and 1000 m tiles, a synthetic city at 125 and 500 m with and without models, and a town with
hand-made models at 125 m. The estimates were within 1 to 6% there at the median, and at worst 1.38 times too low (1.26
times for tiles over 2 MB). The same town at 500 m, left out of the fit, gave 4% and 1.22 times.

No city has tiles that push one kind of content to the extreme, so those are synthetic (tests/test_tile_memory.py): the two
weights for what is `extra` come from them.

When the viewer builds more or less from the same content, measure again: `memory_bytes` over the cost of built leaves
(`__viewer.debug.streaming.manager.records`, `peakBytes`), and game/scripts/check-parent-costs.mjs for the parents.
"""

import math

from . import tile_binary, tile_trim

# (GPU bytes, heap bytes) of one of each.
WEIGHTS = {
    "texels": (16 / 3, 4),  # the tile's window of the ground texture
    "ground_cells": (12, 40),  # terrain cells in the square
    "mesh_vertices": (65, 74),  # of hand-made models
    "extra_faces": (12, 29),  # beyond two per vertex: their indices and picking tree
    "other_parts": (1350, 1570),  # boxes, beams, cylinders ... of models
    "buildings": (3300, 2300),  # without a model of their own
    "outline_points": (1500, 2000),
    "street_metres": (70, 85),  # roads and paths
    "street_points": (440, 510),
    "other_features": (990, 760),
    "extra_points": (32, 40),  # of those features, beyond the first few
    "trees": (270, 2350),
    "tree_forms": (68000, 54000),  # one texture per form in the tile
}
# What the weight of a feature covers.
FEATURE_POINTS = 16
HEAP_PER_FILE_BYTE = 3
TEXELS_PER_METRE = 1.6
TEXEL_BLOCK = 16  # game/src/hlod.js GROUND_BLOCK


class Ground:
    """The one ground texture of a bundle, which every tile cuts its window from (game/src/tile-build.js tileInfo)."""

    def __init__(self, frame, bbox, merged):
        self.frame = frame
        self.x0, self.z0, x1, z1 = frame.metric(bbox)
        self.width, self.depth = x1 - self.x0, z1 - self.z0
        self.scale = TEXELS_PER_METRE if merged else min(TEXELS_PER_METRE, 2048 / max(self.width, self.depth))

    @classmethod
    def of(cls, manifest):
        from .scene_tiles import Frame

        terrain = manifest.get("terrain") or {}
        merged = bool((terrain.get("city_lattice") or {}).get("step_m")) or len(terrain.get("lattices") or []) > 1
        return cls(Frame(manifest["origin"], manifest["tile_size_m"]), manifest["bbox"], merged)

    def clip(self, square):
        """The part of a tile square inside the bundle, metres from its north-west corner."""
        x0, z0, x1, z1 = square
        return max(0, x0 - self.x0), max(0, z0 - self.z0), min(self.width, x1 - self.x0), min(self.depth, z1 - self.z0)

    def window(self, square):
        """Width and height in texels of the window under a tile, widened and aligned as in game/src/hlod.js groundWindow."""

        def side(a, b, length):
            size = math.ceil(length * self.scale)
            start = max(0, math.floor(a / length * size / TEXEL_BLOCK + 1e-6) - 1) * TEXEL_BLOCK
            return min(size, (math.ceil(b / length * size / TEXEL_BLOCK - 1e-6) + 1) * TEXEL_BLOCK) - start

        x0, z0, x1, z1 = self.clip(square)
        return (side(x0, x1, self.width), side(z0, z1, self.depth)) if x1 - x0 > 1e-6 and z1 - z0 > 1e-6 else (0, 0)

    def texels(self, square):
        return math.prod(self.window(square))


def _lines(geometry):
    kind, value = geometry.get("type"), geometry.get("coordinates") or []
    if kind == "Point":
        return [[value]]
    if kind in ("LineString", "MultiPoint"):
        return [value]
    return [ring for polygon in value for ring in polygon] if kind == "MultiPolygon" else value


def content(render, ground):
    """What the weights apply to, counted in a render record."""
    frame, square = ground.frame, ground.frame.square(render["column"], render["row"])
    counts = dict.fromkeys(WEIGHTS, 0)
    counts["texels"] = ground.texels(square)
    if terrain := render.get("terrain"):
        x0, z0, x1, z1 = ground.clip(square)
        west, north, east, south = frame.metric(terrain["bbox"])
        cell = (east - west) / max(1, terrain["columns"] - 1) * (south - north) / max(1, terrain["rows"] - 1)
        counts["ground_cells"] = max(0, x1 - x0) * max(0, z1 - z0) / cell if cell > 0 else 0
    modelled = set()
    for spec in render.get("architecture") or []:
        modelled.add(spec.get("target"))
        for part in spec.get("parts") or []:
            if part.get("kind") == "mesh":
                vertices = len(part.get("vertices") or [])
                counts["mesh_vertices"] += vertices
                counts["extra_faces"] += max(0, len(part.get("faces") or []) - 2 * vertices)
            else:
                counts["other_parts"] += 1
    for building in render.get("buildings") or []:
        if building.get("geometry") and building.get("id") not in modelled:
            counts["buildings"] += 1
            counts["outline_points"] += sum(len(line) - 1 for line in _lines(building["geometry"]))
    for feature in render.get("geography") or []:
        geometry = feature.get("geometry")
        if not geometry:
            continue
        if geometry["type"] == "LineString" and feature["properties"].get("kind") in ("road", "path"):
            points = [frame.project(*p[:2]) for p in geometry["coordinates"]]
            counts["street_metres"] += sum(math.dist(a, b) for a, b in zip(points, points[1:]))
            counts["street_points"] += len(points)
        else:
            counts["other_features"] += 1
            counts["extra_points"] += max(0, sum(map(len, _lines(geometry))) - FEATURE_POINTS)
    counts["other_features"] += len(render.get("context") or [])
    trees = render.get("vegetation") or []
    counts["trees"] = len(trees)
    kinds = {(tree["properties"].get("form"), tree["properties"].get("leaf_type")) for tree in trees}
    counts["tree_forms"] = len({form or ("conifer" if leaf == "needleleaved" else "broadleaf") for form, leaf in kinds})
    return counts


def parsed_bytes(render, data):
    """What reading a render file takes: its record, and beside it what the reader allocates on the way.

    The size of the file does not say it. In a trimmed window a run of absent blocks is a byte or two whatever its length, and
    in a binary file (tile_binary.py) a repeated corner or a flat height is one byte."""
    if tile_binary.is_binary(data):
        return sum(tile_binary.decoded_bytes(data))
    terrain = render.get("terrain") or {}
    window = tile_trim.window_bytes(tile_trim.block_runs(terrain), 8) if terrain.get("absent") else 0
    return HEAP_PER_FILE_BYTE * len(data) + window


def memory_bytes(render, data, ground):
    """The estimate for the tile entry of a render record whose file is `data`."""
    counts = content(render, ground)
    gpu, heap = (sum(WEIGHTS[name][side] * count for name, count in counts.items()) for side in (0, 1))
    return round(max(gpu, heap + parsed_bytes(render, data)))
