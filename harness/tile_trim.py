# SPDX-License-Identifier: GPL-3.0-or-later
"""Tiles cut to what they can show. The area option `"trim_tiles": true`, off by default.

Two things reach far beyond a tile's square and weigh most of an ordinary render file:

- **Ground parcels.** Every tile carries the whole outline of every parcel near it, so a forest of two thousand vertices
  is written into each of the tiles it touches. The tile paints only its own window (its square and a margin). A run of
  vertices that all lie beyond one side of the window can go: the line from the first to the last of the run stays beyond
  that side too, so the fill inside the window is exactly the same. Vertices are only left out, never moved or added. A
  trimmed parcel has `kept`, one item per ring: null for a whole ring, else `[number of vertices of the whole ring, kept,
  left out, kept, ...]` as run lengths, without the closing vertex. Every vertex stays in at least one tile, so `join`
  gives the whole parcel back. Parents of the level-of-detail tree join their leaves' pieces the same way
  (game/src/parcel-pieces.js).
- **Terrain.** The window of a tile covers everything the tile owns, so one long road stretches it over kilometres. In a
  large window, blocks of 16 x 16 samples far from the tile square and from everything the tile draws or looks at are left
  out. `terrain.absent` counts their samples, `terrain.blocks` lists the runs of absent and present blocks, absent first,
  and `elevations` holds the present blocks' samples in the usual order. A record in memory (`expand`) has None for an
  absent sample; the viewer repeats the sample to the west (game/src/terrain-blocks.js).
"""

import math
from collections import defaultdict

import numpy as np

from .geo import METRES_PER_DEGREE_LAT, METRES_PER_DEGREE_LON_EQUATOR

# Rings up to this size are left whole: there is little to win.
SMALL_RING = 8
TERRAIN_BLOCK = 16
# Absent blocks lie at least this far, and two samples, from the tile square and everything the tile draws or looks at.
TERRAIN_REACH_M = 80
# Windows with fewer samples are written whole.
TERRAIN_SPARSE_FROM = 4096
# A file can be far smaller than the window it stands for, so a reader refuses one over this many samples before it takes
# memory (game/src/terrain-blocks.js has the same number, though it keeps only the present blocks). The largest window is the whole terrain grid, for a tile with a
# street or river across the area: 20 x 20 km at 5 m fit. A larger window is written whole, as plain JSON samples.
TERRAIN_LIMIT = 1 << 24


def settings(option):
    """The area option as a boolean."""
    if option not in (None, True, False):
        raise ValueError("trim_tiles: use true or false")
    return bool(option)


# ---------------------------------------------------------------------------------------------- parcels


def rings_of(geometry):
    """The rings of a Polygon or MultiPolygon, in order."""
    kind = (geometry or {}).get("type")
    if kind == "Polygon":
        return list(geometry["coordinates"])
    return [ring for polygon in geometry["coordinates"] for ring in polygon] if kind == "MultiPolygon" else []


def with_rings(geometry, rings):
    """The geometry with other rings in the places of its own."""
    rings = iter(rings)
    if geometry["type"] == "Polygon":
        return dict(geometry, coordinates=[next(rings) for _ in geometry["coordinates"]])
    return dict(geometry, coordinates=[[next(rings) for _ in polygon] for polygon in geometry["coordinates"]])


def runs_of(whole, here):
    """Indices of kept vertices as run lengths: kept, left out, kept, ..., ending with the last kept run."""
    here = np.asarray(here, dtype=np.int64)
    breaks = np.flatnonzero(np.diff(here) > 1)
    takes = np.diff(np.concatenate([[-1], breaks, [len(here) - 1]]))
    skips = here[breaks + 1] - here[breaks] - 1
    out = np.empty(len(takes) + len(skips), dtype=np.int64)
    out[0::2], out[1::2] = takes, skips
    return [int(whole), *out.tolist()]


def indices_of(runs, count):
    """The indices back, checked against the number of vertices that are here."""
    whole, *lengths = runs
    if not lengths or not all(type(n) is int and n > 0 for n in runs) or len(lengths) % 2 == 0:
        raise ValueError("Bad runs of kept vertices")
    if sum(lengths[::2]) != count or sum(lengths) > whole:  # before a list of that length is made
        raise ValueError("Bad runs of kept vertices")
    here, at = [], 0
    for i, n in enumerate(lengths):
        if i % 2 == 0:
            here.extend(range(at, at + n))
        at += n
    return here


def kept_vertices(x, z, window):
    """Mask of the vertices of a ring that a window [x0, z0, x1, z1] needs."""
    x0, z0, x1, z1 = window
    side = (x < x0) * 1 | (x > x1) * 2 | (z < z0) * 4 | (z > z1) * 8
    keep = side == 0
    if keep.all():
        return keep
    edges = np.flatnonzero(np.diff(side)) + 1
    starts, ends = [0, *edges.tolist()], [*edges.tolist(), len(side)]
    first = last = common = 0
    for start, end in zip(starts, ends):
        code = int(side[start])
        if common & code:
            common &= code
            last = end - 1
            continue
        if common:
            keep[first] = keep[last] = True
        first, last, common = start, end - 1, code
    if common:
        keep[first] = keep[last] = True
    keep[0] = True
    missing = 3 - int(keep.sum())
    if missing > 0:  # a ring stays a ring
        keep[np.flatnonzero(~keep)[:missing]] = True
    return keep


def trim_parcels(records_by_tile, windows, project):
    """Trim the parcel records of all tiles in place. records_by_tile: {cell: [render record, ...]}, windows: {cell:
    [x0, z0, x1, z1]} in the metres of `project` (lon and lat arrays -> x and z arrays). Returns (vertices before, after)."""
    copies = defaultdict(list)
    for cell in sorted(records_by_tile):
        for record in records_by_tile[cell]:
            if rings_of(record.get("geometry")):
                copies[record["id"]].append((cell, record))
    before = after = 0
    for records in copies.values():
        geometry = records[0][1]["geometry"]
        cut = [[] for _ in records]
        for ring in rings_of(geometry):
            count = len(ring) - 1
            before += count * len(records)
            if count <= SMALL_RING or ring[0] != ring[-1]:
                for piece in cut:
                    piece.append((ring, None))
                after += count * len(records)
                continue
            points = np.asarray([p[:2] for p in ring[:-1]], dtype=float)
            x, z = project(points[:, 0], points[:, 1])
            masks = [kept_vertices(x, z, windows[cell]) for cell, _ in records]
            masks[0] |= ~np.logical_or.reduce(masks)  # what no tile shows stays in the first
            for piece, mask in zip(cut, masks):
                here = np.flatnonzero(mask)
                after += len(here)
                if len(here) == count:
                    piece.append((ring, None))
                else:
                    piece.append(([ring[i] for i in here.tolist()] + [ring[0]], runs_of(count, here)))
        for (_, record), piece in zip(records, cut):
            if any(kept for _, kept in piece):
                record["geometry"] = with_rings(geometry, [ring for ring, _ in piece])
                record["kept"] = [kept for _, kept in piece]
    return before, after


def join(a, b):
    """Two pieces of one parcel as one piece, with `kept` only while vertices are missing."""
    if "kept" not in a or "kept" not in b:
        return a if "kept" not in a else b
    rings, kept = [], []
    for ring_a, ring_b, runs_a, runs_b in zip(
        rings_of(a["geometry"]), rings_of(b["geometry"]), a["kept"], b["kept"], strict=True
    ):
        if runs_a is None or runs_b is None:
            rings.append(ring_a if runs_a is None else ring_b)
            kept.append(None)
            continue
        points = dict(zip(indices_of(runs_a, len(ring_a) - 1), ring_a))
        here_b = indices_of(runs_b, len(ring_b) - 1)
        if runs_a[0] != runs_b[0] or any(points.setdefault(i, p) != p for i, p in zip(here_b, ring_b)):
            raise ValueError(f"Pieces of different parcels: {a.get('id')}")
        order = sorted(points)
        rings.append([points[i] for i in order] + [points[0]])
        kept.append(None if len(order) == runs_a[0] else runs_of(runs_a[0], order))
    out = {k: v for k, v in a.items() if k != "kept"}
    out["geometry"] = with_rings(a["geometry"], rings)
    if any(kept):
        out["kept"] = kept
    return out


def piece_of(piece, whole):
    """Whether a record is the whole parcel or a piece of it with nothing moved."""
    if "kept" not in piece:
        return piece == whole
    rest = lambda record: {k: v for k, v in record.items() if k not in ("geometry", "kept")}
    rings, here = rings_of(whole.get("geometry")), rings_of(piece["geometry"])
    if rest(piece) != rest(whole) or not len(rings) == len(here) == len(piece["kept"]):
        return False
    for ring, part, runs in zip(rings, here, piece["kept"]):
        if runs is None:
            if part != ring:
                return False
        elif runs[0] != len(ring) - 1 or part != [ring[i] for i in indices_of(runs, len(part) - 1)] + [ring[0]]:
            return False
    return piece["geometry"] == with_rings(whole["geometry"], here)


# ---------------------------------------------------------------------------------------------- terrain


def content_boxes(render):
    """lon/lat boxes [w, s, e, n] of everything of a tile that may ask for a ground height: its square, every segment
    of its features and of the neighbours' it looks at, its models."""
    boxes = [np.asarray([render["bbox"]], dtype=float)]

    def lines(value):
        if value and isinstance(value[0], (int, float)):
            yield [value]
        elif value and value[0] and isinstance(value[0][0], (int, float)):
            yield value
        else:
            for item in value:
                yield from lines(item)

    def add(geometry):
        if geometry.get("type") == "GeometryCollection":
            for part in geometry.get("geometries") or []:
                add(part)
            return
        for line in lines(geometry.get("coordinates") or []):
            p = np.asarray([q[:2] for q in line], dtype=float)
            a, b = (p[:-1], p[1:]) if len(p) > 1 else (p, p)
            boxes.append(np.concatenate([np.minimum(a, b), np.maximum(a, b)], axis=1))

    for section, records in render.items():
        if section == "land_cover" or not isinstance(records, list):
            continue  # parcels are painted on the tile's own ground
        for record in records:
            if isinstance(record, dict) and isinstance(record.get("geometry"), dict):
                add(record["geometry"])
            elif section == "shorelines" and isinstance(record, dict):
                add(record)
            elif section in ("airfield_lights", "airfield_objects"):
                boxes.append(np.asarray([[record[1], record[2], record[1], record[2]]], dtype=float))
    lat = math.radians((render["bbox"][1] + render["bbox"][3]) / 2)
    east, north = 1 / (METRES_PER_DEGREE_LON_EQUATOR * math.cos(lat)), 1 / METRES_PER_DEGREE_LAT

    def reach_of(part):
        """x0, z0, x1, z1 of a part around its model's origin, generously."""
        points = [part[k] for k in ("center", "start", "end") if part.get(k)] + list(part.get("vertices") or [])
        points = np.asarray([p[:3] for p in points] or [[0, 0, 0]], dtype=float)
        sizes = [abs(v) for v in part.get("size") or []]
        sizes += [abs(part[k]) for k in ("radius", "top", "bottom", "height") if isinstance(part.get(k), (int, float))]
        reach = max(sizes, default=0)
        return (
            points[:, 0].min() - reach,
            points[:, 2].min() - reach,
            points[:, 0].max() + reach,
            points[:, 2].max() + reach,
        )

    for spec in render.get("architecture") or []:
        if not isinstance(spec.get("origin"), list):
            continue
        lon, lat = spec["origin"][:2]
        for part in spec.get("parts") or []:
            x0, z0, x1, z1 = reach_of(part)
            boxes.append(np.asarray([[lon + x0 * east, lat - z1 * north, lon + x1 * east, lat - z0 * north]]))
    return np.concatenate(boxes)


def blocks_of(rows, columns):
    return -(-rows // TERRAIN_BLOCK), -(-columns // TERRAIN_BLOCK)


def samples_of(present, rows, columns):
    """A block mask as a mask of samples."""
    return np.repeat(np.repeat(present, TERRAIN_BLOCK, axis=0), TERRAIN_BLOCK, axis=1)[:rows, :columns]


def needed_blocks(render):
    """Which blocks of the terrain window the tile needs, as a (rows, columns) mask of blocks."""
    terrain = render["terrain"]
    rows, columns = terrain["rows"], terrain["columns"]
    shape = blocks_of(rows, columns)
    west, south, east, north = terrain["bbox"]
    step_x, step_y = (east - west) / (columns - 1), (north - south) / (rows - 1)
    boxes = content_boxes(render)
    reach_y = TERRAIN_REACH_M / METRES_PER_DEGREE_LAT
    reach_x = TERRAIN_REACH_M / (METRES_PER_DEGREE_LON_EQUATOR * math.cos(math.radians((south + north) / 2)))
    reach_x, reach_y = max(reach_x, 2 * step_x), max(reach_y, 2 * step_y)
    block = lambda v, size: np.clip(np.floor(v / TERRAIN_BLOCK).astype(np.int64), 0, size - 1)
    c0 = block((boxes[:, 0] - reach_x - west) / step_x, shape[1])
    c1 = block((boxes[:, 2] + reach_x - west) / step_x + 1, shape[1])
    r0 = block((north - boxes[:, 3] - reach_y) / step_y, shape[0])
    r1 = block((north - boxes[:, 1] + reach_y) / step_y + 1, shape[0])
    needed = np.zeros(shape, dtype=bool)
    for a, b, c, d in np.unique(np.stack([r0, r1, c0, c1], axis=1), axis=0).tolist():
        needed[a : b + 1, c : d + 1] = True
    return needed


def trim_terrain(render):
    """The record without the terrain blocks it does not need (None for their samples)."""
    terrain = render.get("terrain")
    if not terrain or "absent" in terrain:
        return render
    if not TERRAIN_SPARSE_FROM <= terrain["rows"] * terrain["columns"] <= TERRAIN_LIMIT:
        return render
    values, rows, columns = terrain["elevations"], terrain["rows"], terrain["columns"]
    # A missing sample of the source is missing ground, which is something else: such a window stays whole.
    if min(rows, columns) < 2 or len(values) != rows * columns or not all(type(v) in (int, float) for v in values):
        return render
    needed = needed_blocks(render)
    if needed.all():
        return render
    here = samples_of(needed, rows, columns).ravel().tolist()
    return dict(
        render,
        terrain=dict(terrain, absent=here.count(False), elevations=[v if k else None for v, k in zip(values, here)]),
    )


def check_terrain(render):
    """Refuse a record whose content changed since its terrain was trimmed and now needs samples that are not there."""
    terrain = render.get("terrain") or {}
    if terrain.get("absent") and (needed_blocks(render) & ~_present(terrain)).any():
        raise ValueError(
            f"Tile {render.get('column')},{render.get('row')}: its new content needs terrain that trim_tiles left out. "
            "Build the source bundle without trim_tiles first."
        )
    return render


def _present(terrain):
    rows, columns = terrain["rows"], terrain["columns"]
    here = np.asarray([v is not None for v in terrain["elevations"]]).reshape(rows, columns)
    present = here[::TERRAIN_BLOCK, ::TERRAIN_BLOCK]
    if not np.array_equal(samples_of(present, rows, columns), here):
        raise ValueError("Absent terrain must be whole blocks")
    return present


def block_runs(terrain):
    """Runs of absent and present blocks, absent first, of a terrain window with absent samples."""
    flat = _present(terrain).ravel()
    edges = np.flatnonzero(np.diff(flat.astype(np.int8), prepend=0))
    return np.diff(np.concatenate([[0], edges, [len(flat)]])).tolist()


def whole_number(value):
    """A JSON number as an int when it is a whole one (JavaScript does not tell 5 from 5.0), else None."""
    if type(value) is float and value.is_integer():
        value = int(value)
    return value if type(value) is int else None


def window_size(terrain):
    """(rows, columns) of a terrain window in a file, checked before anything of that size is made."""
    rows, columns = whole_number(terrain.get("rows")), whole_number(terrain.get("columns"))
    if not rows or not columns or rows < 2 or columns < 2 or rows * columns > TERRAIN_LIMIT:
        raise ValueError("Bad terrain window")
    return rows, columns


def present_samples(terrain, runs):
    """The runs as a mask of samples, checked against the window."""
    (rows, columns), absent = window_size(terrain), whole_number(terrain.get("absent"))
    if not absent or absent < 0:
        raise ValueError("Bad terrain window")
    shape = blocks_of(rows, columns)
    runs = [whole_number(n) for n in runs] if isinstance(runs, list) else [None]
    if any(n is None or n < 0 for n in runs) or sum(runs) != shape[0] * shape[1]:
        raise ValueError("Bad terrain blocks")
    present = np.repeat(np.arange(len(runs)) % 2 == 1, runs).reshape(shape)
    here = samples_of(present, rows, columns)
    if int((~here).sum()) != absent:
        raise ValueError("Bad terrain blocks")
    return here


def window_bytes(runs, sample):
    """The memory of a trimmed window in the viewer: its present blocks, `sample` bytes per height, and which they are."""
    return sum(runs[1::2]) * TERRAIN_BLOCK**2 * sample + 4 * sum(runs)


def compact(render):
    """A record as it is written to JSON: only the samples of the present blocks."""
    terrain = render.get("terrain") if isinstance(render, dict) else None
    if not terrain or not terrain.get("absent"):
        return render
    written = dict(terrain, blocks=block_runs(terrain), elevations=[v for v in terrain["elevations"] if v is not None])
    return dict(render, terrain=written)


def expand(render):
    """The record of `compact`'s output: None for every absent sample."""
    terrain = render.get("terrain") if isinstance(render, dict) else None
    if not terrain or "blocks" not in terrain:
        if terrain and whole_number(terrain.get("absent", 0)) != 0:
            raise ValueError("Bad terrain blocks")  # samples are missing and nothing says where
        return render
    here = present_samples(terrain, terrain["blocks"]).ravel()
    values = terrain.get("elevations")
    if not isinstance(values, list) or len(values) != int(here.sum()) or not all(type(v) in (int, float) for v in values):
        raise ValueError("Bad terrain blocks")
    values, window = iter(values), {k: v for k, v in terrain.items() if k != "blocks"}
    return dict(render, terrain=dict(window, elevations=[next(values) if k else None for k in here.tolist()]))
