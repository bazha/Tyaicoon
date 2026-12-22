# SPDX-License-Identifier: GPL-3.0-or-later
"""Binary tiles: one compact file per render tile instead of JSON. Opt-in, off by default.

The weight of a detailed tile is numbers: mesh vertices, ground parcels, terrain samples and trees. JSON writes each as
decimal text, which is slow to download and to parse. With the area option

    "binary_tiles": true                 # or {"mesh_units_per_m": n}, whole units per metre (10000 = 0.1 mm)

the export writes render files as `tile-<column>-<row>-<hash>.ctb`: a small JSON head with everything irregular, then
streams of whole numbers for the rest. Properties files stay JSON. Readers use tile_files.loads(data), which takes either
form; the browser reads the same format in game/src/tile-binary.js. docs/TILE-FORMAT.md is the byte-level description.

    "CTIL"  version (1)  number of streams                 the last two as bytes, then two zero bytes
    per stream: tag (4 ASCII bytes), byte length, number of values      both unsigned 32-bit little endian
    the streams, one after the other, to the end of the file

HEAD is UTF-8 JSON (its value count is 0). Every other stream is a run of unsigned LEB128 numbers below 2^32; signed
ones are zigzag coded, and differences wrap at 32 bits. The order of the streams is fixed (STREAMS).

A value goes into a stream only if it comes back as the same double; anything else stays in the head as it was. Two things
are rounded so that they fit. The export puts ground parcels and trees on the 1e-7 degree grid of the source map (11 mm
north, less east; `round_records`) before it cuts the parcels for the tiles, so a border shared by two tiles or two parcels
stays shared. And coordinates of mesh parts are rounded to 1 / mesh_units_per_m metres. `quantise_feature` and `quantise_spec` say what a
bundle gives back for a source record.
"""

import json
import struct

import numpy as np
from shapely import make_valid
from shapely.geometry import shape

from .tile_trim import (
    TERRAIN_LIMIT,
    block_runs,
    compact,
    expand,
    indices_of,
    present_samples,
    rings_of,
    whole_number,
    window_bytes,
    window_size,
)

MAGIC = b"CTIL"
VERSION = 1
SUFFIX = ".ctb"
# 0.1 mm. Models are authored to 0.1 mm, and trims, frames and boards often stand 1 mm proud of a wall: rounding to 1 mm
# moved such faces into the wall on rotated models (speckled pilasters in a test render).
DEFAULT_MESH_UNITS = 10000
DEGREE_UNITS = 10_000_000
LIMIT = 2**31 - 1

# tag -> signed. The fixed order of the streams after the head.
STREAMS = {
    "MESH": False,  # per mesh part: vertices, face code, sample code (and fan sizes)
    "FACE": True,  # face indices that are not fans, each minus the one before
    "VREF": False,  # per vertex: 0 = a new position, n = the n-th last new position of the part
    "VERX": True,  # new positions, minus the predicted one
    "VERY": True,
    "VERZ": True,
    "SREF": False,  # the same for per-vertex samples
    "SAMP": True,  # x, y, z of new sample points, minus the one before
    "TBLK": False,  # runs of absent and present terrain blocks, starting with absent
    "TERR": True,  # terrain samples, minus the predicted one
    "GEOM": False,  # per geometry: type, counts
    "GPOS": True,  # longitude, latitude of its positions, minus the one before
    "LAND": False,  # the same two for ground parcels
    "LPOS": True,
    "TREE": False,  # per tree: template, then one stream per column
    "TNUM": True,
}
HEAD = struct.Struct("<4sBBH")
ENTRY = struct.Struct("<4sII")

TYPES = ("Point", "LineString", "Polygon", "MultiPolygon", "MultiPoint", "MultiLineString")
# Added to the type of a ground parcel with left-out vertices.
TRIMMED = 8
# Sections whose features give their geometry to GEOM/GPOS where it is exact on the 1e-7 degree grid, in stream order.
GEOMETRY_SECTIONS = (
    "buildings",
    "geography",
    "street_lighting",
    "outdoor_advertising",
    "context",
    "street_lighting_context",
)
TERRAIN_SCALES = (100, 1000)
# Samples lie within this many units of zero, so that a prediction fits 32 bits.
SAMPLE_LIMIT = LIMIT // 16
MAX_MESH_UNITS = 1_000_000


def settings(option):
    """The area option as {mesh_units_per_m}, or None when tiles stay JSON."""
    if not option:
        return None
    if option is True:
        option = {}
    if not isinstance(option, dict) or set(option) - {"mesh_units_per_m"}:
        raise ValueError('binary_tiles: use true or {"mesh_units_per_m": n}')
    units = option.get("mesh_units_per_m", DEFAULT_MESH_UNITS)
    if not isinstance(units, int) or isinstance(units, bool) or not 1 <= units <= MAX_MESH_UNITS:
        raise ValueError("binary_tiles.mesh_units_per_m must be a whole number from 1 to 1000000")
    return dict(mesh_units_per_m=units)


# ---------------------------------------------------------------------------------------------- number streams


def zigzag(values):
    """Signed 32-bit values (differences wrap at 32 bits) as unsigned ones, small magnitudes first."""
    v = np.asarray(values, dtype=np.int64).astype(np.uint32).astype(np.int32).astype(np.int64)
    return (v << 1) ^ (v >> 63)


def unzigzag(values):
    v = np.asarray(values, dtype=np.int64)
    return (v >> 1) ^ -(v & 1)


def wrap(values):
    """The signed 32-bit value of a running sum of wrapped differences."""
    return np.asarray(values, dtype=np.int64).astype(np.uint32).astype(np.int32).astype(np.int64)


def pack_varints(values):
    v = np.asarray(values, dtype=np.int64).ravel()
    if not len(v):
        return b""
    if v.min() < 0 or v.max() >= 2**32:
        raise ValueError("Binary tile: a value does not fit 32 bits")
    size = np.ones(len(v), dtype=np.int64)
    for shift in (7, 14, 21, 28):
        size += v >= (1 << shift)
    out = np.zeros(int(size.sum()), dtype=np.uint8)
    at = np.cumsum(size) - size
    for k in range(5):
        more = size > k
        if not more.any():
            break
        out[at[more] + k] = ((v[more] >> (7 * k)) & 127) | np.where(size[more] > k + 1, 128, 0)
    return out.tobytes()


def unpack_varints(data, count, tag):
    raw = np.frombuffer(data, dtype=np.uint8)
    last = np.flatnonzero(raw < 128)
    if len(last) != count or (len(raw) and raw[-1] >= 128):
        raise ValueError(f"Binary tile: damaged stream {tag}")
    if not count:
        return np.zeros(0, dtype=np.int64)
    first = np.concatenate([[0], last[:-1] + 1])
    size = last - first + 1
    if size.max() > 5:
        raise ValueError(f"Binary tile: damaged stream {tag}")
    out = np.zeros(count, dtype=np.int64)
    for k in range(int(size.max())):
        more = size > k
        out[more] |= (raw[first[more] + k].astype(np.int64) & 127) << (7 * k)
    if out.max() >= 2**32:
        raise ValueError(f"Binary tile: damaged stream {tag}")
    return out


class Writer:
    def __init__(self):
        self.parts = {tag: [] for tag in STREAMS}

    def add(self, tag, values):
        self.parts[tag].append(np.atleast_1d(np.asarray(values, dtype=np.int64)))

    def bytes(self, head):
        text = json.dumps(head, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(",", ":")).encode()
        streams = [(b"HEAD", text, 0)]
        for tag, signed in STREAMS.items():
            if self.parts[tag]:
                values = np.concatenate(self.parts[tag])
                if len(values):
                    data = pack_varints(zigzag(values) if signed else values)
                    streams.append((tag.encode(), data, len(values)))
        out = [HEAD.pack(MAGIC, VERSION, len(streams), 0)]
        out += [ENTRY.pack(tag, len(data), count) for tag, data, count in streams]
        out += [data for _, data, _ in streams]
        return b"".join(out)


def _parse(text):
    """JSON as a browser takes it: UTF-8 without a mark, and no NaN or Infinity."""

    def refuse(name):
        raise ValueError(f"Binary tile: {name} in the head")

    return json.loads(bytes(text).decode("utf-8"), parse_constant=refuse)


class Cursor:
    """The decoded streams, each read from front to back."""

    def __init__(self, data):
        if len(data) < HEAD.size:
            raise ValueError("Binary tile: truncated")
        magic, version, count, zero = HEAD.unpack_from(data)
        if magic != MAGIC:
            raise ValueError("Binary tile: not a binary tile")
        if version != VERSION:
            raise ValueError(f"Binary tile: version {version} is not supported (this reader knows {VERSION})")
        offset = HEAD.size + count * ENTRY.size
        if zero or not count or offset > len(data):
            raise ValueError("Binary tile: truncated")
        self.values, self.at, self.head = {}, {}, None
        order = ["HEAD", *STREAMS]
        previous = -1
        for n in range(count):
            tag, size, values = ENTRY.unpack_from(data, HEAD.size + n * ENTRY.size)
            tag = tag.decode("ascii", "replace")
            if tag not in order or order.index(tag) <= previous or offset + size > len(data):
                raise ValueError("Binary tile: truncated or damaged directory")
            previous = order.index(tag)
            body = data[offset : offset + size]
            offset += size
            if tag == "HEAD":
                self.head = _parse(body)
            else:
                numbers = unpack_varints(body, values, tag)
                self.values[tag] = unzigzag(numbers) if STREAMS[tag] else numbers
        if offset != len(data) or not isinstance(self.head, dict):
            raise ValueError("Binary tile: truncated or damaged directory")

    def take(self, tag, count=1):
        at = self.at.get(tag, 0)
        values = self.values.get(tag)
        if count < 0 or values is None or at + count > len(values):
            if count == 0:
                return np.zeros(0, dtype=np.int64)
            raise ValueError(f"Binary tile: stream {tag} ends early")
        self.at[tag] = at + count
        return values[at : at + count]

    def one(self, tag):
        return int(self.take(tag)[0])

    def left(self, tag):
        """How many values of the stream have not been taken."""
        return len(self.values.get(tag, ())) - self.at.get(tag, 0)

    def finish(self):
        if any(self.at.get(tag, 0) != len(values) for tag, values in self.values.items()):
            raise ValueError("Binary tile: numbers left over")


# ---------------------------------------------------------------------------------------------- meshes


def _points(values, units):
    """`values` ([[x, y, z], ...]) in whole units, or None when it is not a list of finite points that fit."""
    if not isinstance(values, list) or not values:
        return None
    try:
        array = np.asarray(values, dtype=float)
    except (TypeError, ValueError):
        return None
    if array.ndim != 2 or array.shape[1] != 3 or not np.isfinite(array).all():
        return None
    q = np.rint(array * units)
    return None if np.abs(q).max() > LIMIT // 4 else q.astype(np.int64)


def _faces(faces, count):
    if not isinstance(faces, list) or not faces:
        return None
    try:
        array = np.asarray(faces)
    except (TypeError, ValueError):
        return None
    if array.dtype.kind not in "iu" or array.ndim != 2 or array.shape[1] != 3:
        return None
    return array.astype(np.int64) if array.min() >= 0 and array.max() < count else None


def fan_faces(sizes):
    """The triangles of consecutive fans: vertices b, b+1, ... b+n-1 as [b, b+1, b+2], [b, b+2, b+3], ..."""
    sizes = np.asarray(sizes, dtype=np.int64)
    triangles = sizes - 2
    fan = np.repeat(np.arange(len(sizes)), triangles)
    first = (np.cumsum(sizes) - sizes)[fan]
    step = np.arange(len(fan)) - (np.cumsum(triangles) - triangles)[fan]
    return np.stack([first, first + step + 1, first + step + 2], axis=1)


def _fans(faces, count):
    """The sizes of the fans the faces make when they use the vertices once and in order, or None."""
    starts = np.flatnonzero(np.diff(faces[:, 0], prepend=-1))
    first = faces[starts, 0]
    sizes = np.diff(first, append=count)
    if first[0] != 0 or sizes.min() < 3 or int((sizes - 2).sum()) != len(faces):
        return None
    return sizes if np.array_equal(fan_faces(sizes), faces) else None


def _references(points):
    """(reference of every point, indices of the new points): 0 for a position not seen before, else how many new
    positions back it was."""
    _, first, inverse = np.unique(points, axis=0, return_index=True, return_inverse=True)
    inverse = inverse.ravel()
    is_new = np.zeros(len(points), dtype=bool)
    is_new[first] = True
    rank = np.empty(len(first), dtype=np.int64)
    rank[np.argsort(first)] = np.arange(len(first))
    seen = np.cumsum(is_new)
    return np.where(is_new, 0, seen - rank[inverse]), np.flatnonzero(is_new)


def _fourths(sizes):
    """Indices of the fourth vertices of four-vertex fans (their parallelogram is predicted)."""
    start = np.cumsum(sizes) - sizes
    return start[sizes == 4] + 3


def _mesh(part, units):
    """(vertices, faces, samples or None) of a mesh part that fits the streams, else None."""
    if not isinstance(part, dict) or part.get("kind") != "mesh" or "mesh" in part:
        return None
    vertices = _points(part.get("vertices"), units)
    faces = None if vertices is None else _faces(part.get("faces"), len(vertices))
    if faces is None:
        return None
    samples = None
    if "samples" in part:
        samples = _points(part["samples"], units)
        if samples is None or len(samples) != len(vertices):
            return None
    return vertices, faces, samples


def _write_mesh(out, vertices, faces, samples):
    count = len(vertices)
    sizes = _fans(faces, count)
    predicted = np.zeros_like(vertices)
    predicted[1:] = vertices[:-1]
    references, new = _references(vertices)
    if sizes is None:
        code = [len(faces) << 1]
        out.add("FACE", np.diff(faces.ravel(), prepend=0))
    else:
        code = [1] if (sizes == 4).all() else [len(sizes) << 1 | 1, *sizes]
        # A new fan starts from the last new position, the fourth corner of a quad closes a parallelogram.
        starts = np.cumsum(sizes) - sizes
        before = np.cumsum(references == 0) - (references == 0)
        later = starts[1:]
        predicted[later] = vertices[new[before[later] - 1]]
        fourth = _fourths(sizes)
        predicted[fourth] = vertices[fourth - 3] + vertices[fourth - 1] - vertices[fourth - 2]
    out.add("MESH", [count, *code, 0 if samples is None else 1])
    out.add("VREF", references)
    residual = (vertices - predicted)[new]
    for axis, tag in enumerate(("VERX", "VERY", "VERZ")):
        out.add(tag, residual[:, axis])
    if samples is not None:
        references, new = _references(samples)
        out.add("SREF", references)
        out.add("SAMP", np.diff(samples[new], axis=0, prepend=0).ravel())


def _read_mesh(cursor, units):
    count = cursor.one("MESH")
    code = cursor.one("MESH")
    if not count:
        raise ValueError("Binary tile: empty mesh")
    if count > cursor.left("VREF"):
        raise ValueError("Binary tile: stream VREF ends early")
    sizes = None
    if code == 1:
        if count % 4:
            raise ValueError("Binary tile: quads need a multiple of 4 vertices")
        sizes = np.full(count // 4, 4, dtype=np.int64)
    elif code & 1:
        sizes = cursor.take("MESH", code >> 1)
        if not len(sizes) or sizes.min() < 3 or sizes.sum() != count:
            raise ValueError("Binary tile: fans do not match the vertices")
    if sizes is None:
        flat = wrap(np.cumsum(cursor.take("FACE", 3 * (code >> 1))))
        if not len(flat) or flat.min() < 0 or flat.max() >= count:
            raise ValueError("Binary tile: faces out of range")
        faces = flat.reshape(-1, 3)
    else:
        faces = fan_faces(sizes)
    samples = cursor.one("MESH")
    if samples not in (0, 1):
        raise ValueError("Binary tile: unknown sample code")
    references = cursor.take("VREF", count).tolist()
    new = references.count(0)
    residual = np.stack([cursor.take(tag, new) for tag in ("VERX", "VERY", "VERZ")], axis=1).tolist()
    start = set() if sizes is None else set((np.cumsum(sizes) - sizes).tolist())
    fourth = set() if sizes is None else set(_fourths(sizes).tolist())
    table, points = [], []
    for i, back in enumerate(references):
        if back:
            if back > len(table):
                raise ValueError("Binary tile: vertex reference out of range")
            points.append(table[-back])
            continue
        if i in fourth:
            a, b, c = points[-3:]
            p = (a[0] + c[0] - b[0], a[1] + c[1] - b[1], a[2] + c[2] - b[2])
        elif i == 0:
            p = (0, 0, 0)
        else:
            p = table[-1] if i in start else points[-1]
        r = residual[len(table)]
        table.append((p[0] + r[0], p[1] + r[1], p[2] + r[2]))
        points.append(table[-1])
    result = dict(vertices=(wrap(points) / units).tolist(), faces=faces.tolist())
    if samples:
        references = cursor.take("SREF", count)
        new = np.flatnonzero(references == 0)
        table = wrap(np.cumsum(cursor.take("SAMP", 3 * len(new)).reshape(-1, 3), axis=0))
        seen = np.cumsum(references == 0)
        at = seen - np.where(references == 0, 1, references)
        if len(at) and (at.min() < 0 or not len(table)):
            raise ValueError("Binary tile: sample reference out of range")
        result["samples"] = (table[at] / units).tolist()
    return result


def _pack_parts(out, parts, units):
    packed = []
    for part in parts:
        if isinstance(part, dict) and isinstance(part.get("parts"), list):  # instances of a small model
            part = dict(part, parts=_pack_parts(out, part["parts"], units))
        elif found := _mesh(part, units):
            _write_mesh(out, *found)
            part = {k: v for k, v in part.items() if k not in ("vertices", "faces", "samples")} | {"mesh": 1}
        packed.append(part)
    return packed


def _unpack_parts(cursor, parts, units):
    for part in parts:
        if isinstance(part.get("parts"), list):
            _unpack_parts(cursor, part["parts"], units)
        elif "mesh" in part:
            if whole_number(part.pop("mesh")) != 1:
                raise ValueError("Binary tile: unknown mesh code")
            part.update(_read_mesh(cursor, units))
    return parts


# ---------------------------------------------------------------------------------------------- geometry


def _lines(geometry):
    """(counts, positions, closed) of a GeoJSON geometry, or None for one the streams do not hold. A ring is written
    without its last position, which repeats the first."""
    kind, value = geometry.get("type"), geometry.get("coordinates")
    if kind not in TYPES or set(geometry) != {"type", "coordinates"} or not isinstance(value, (list, tuple)) or not value:
        return None
    counts, lines, closed = [], [], kind in ("Polygon", "MultiPolygon")
    if kind == "Point":
        lines = [[value]]
    elif kind in ("LineString", "MultiPoint"):
        lines, counts = [value], [len(value)]
    elif kind in ("Polygon", "MultiLineString"):
        lines = value
        counts = [len(value), *(len(v) - closed for v in value)]
    else:
        counts = [len(value)]
        for polygon in value:
            counts.append(len(polygon))
            counts += [len(ring) - 1 for ring in polygon]
            lines = [*lines, *polygon]
    if any(not line or (closed and (len(line) < 2 or line[0] != line[-1])) for line in lines):
        return None
    return counts, [p for line in lines for p in (line[:-1] if closed else line)]


def _grid(points):
    """Positions in 1e-7 degrees as an (n, 2) array; None when they are not plain [lon, lat] pairs on that grid."""
    if not all(isinstance(p, (list, tuple)) and len(p) == 2 for p in points):
        return None
    try:
        array = np.asarray(points, dtype=float)
    except (TypeError, ValueError):
        return None
    if not np.isfinite(array).all() or np.abs(array).max(initial=0) > 200:
        return None
    q = np.rint(array * DEGREE_UNITS)
    return q.astype(np.int64) if np.array_equal(q / DEGREE_UNITS, array) else None


class Positions:
    """Writes geometries to a pair of streams; positions run on from one geometry to the next."""

    def __init__(self, out, counts, positions):
        self.out, self.tags, self.last = out, (counts, positions), np.zeros((1, 2), dtype=np.int64)

    def write(self, geometry, kept=None):
        """False when the geometry does not fit the streams. `kept`: per ring as tile_trim.py gives it."""
        found = _lines(geometry) if isinstance(geometry, dict) else None
        grid = None if found is None else _grid(found[1])
        if grid is None:
            return False
        self.out.add(self.tags[0], [TYPES.index(geometry["type"]) | (TRIMMED if kept else 0), *found[0]])
        for runs in kept or ():
            self.out.add(self.tags[0], [0] if runs is None else runs)
        self.out.add(self.tags[1], np.diff(grid, axis=0, prepend=self.last).ravel())
        self.last = grid[-1:]
        return True


class PositionReader:
    def __init__(self, cursor, counts, positions):
        self.cursor, self.tags = cursor, (counts, positions)
        flat = cursor.values.get(positions, np.zeros(0, dtype=np.int64))
        if len(flat) % 2:
            raise ValueError("Binary tile: odd number of coordinates")
        cursor.take(positions, len(flat))
        self.points = (wrap(np.cumsum(flat.reshape(-1, 2), axis=0)) / DEGREE_UNITS).tolist()
        self.at = 0

    def line(self, count, closed=False):
        if count < 1 or self.at + count > len(self.points):
            raise ValueError("Binary tile: coordinates end early")
        line = self.points[self.at : self.at + count]
        self.at += count
        return line + [list(line[0])] if closed else line

    def read_kept(self, rings):
        """The `kept` lists after a trimmed geometry."""
        kept = []
        for ring in rings:
            whole, here = self.cursor.one(self.tags[0]), 0
            if not whole:
                kept.append(None)
                continue
            runs = [whole, self.cursor.one(self.tags[0])]
            here = runs[1]
            while runs[-1] and here < len(ring) - 1:
                runs += self.cursor.take(self.tags[0], 2).tolist()
                here += runs[-1]
            if here != len(ring) - 1:
                raise ValueError("Binary tile: bad runs of kept vertices")
            indices_of(runs, len(ring) - 1)
            kept.append(runs)
        return kept

    def read_parcel(self):
        """{geometry, kept?} of a ground parcel."""
        trimmed = self.peek() & TRIMMED
        geometry = self.read(TRIMMED)
        if not trimmed:
            return dict(geometry=geometry)
        if geometry["type"] not in ("Polygon", "MultiPolygon"):
            raise ValueError("Binary tile: only areas are trimmed")
        return dict(geometry=geometry, kept=self.read_kept(rings_of(geometry)))

    def peek(self):
        kind = self.cursor.one(self.tags[0])
        self.cursor.at[self.tags[0]] -= 1
        return kind

    def read(self, flags=0):
        one = lambda: self.cursor.one(self.tags[0])
        kind = one() & ~flags
        if kind >= len(TYPES):
            raise ValueError("Binary tile: unknown geometry type")
        kind = TYPES[kind]
        if kind == "Point":
            value = self.line(1)[0]
        elif kind in ("LineString", "MultiPoint"):
            value = self.line(one())
        elif kind == "MultiPolygon":
            value = [[self.line(one(), True) for _ in range(one())] for _ in range(one())]
        else:
            value = [self.line(one(), kind == "Polygon") for _ in range(one())]
        return dict(type=kind, coordinates=value)

    def finish(self):
        if self.at != len(self.points):
            raise ValueError("Binary tile: coordinates left over")


def _without_geometry(feature):
    return {k: v for k, v in feature.items() if k not in ("geometry", "kept")}


# ---------------------------------------------------------------------------------------------- trees


TREE_SCALES = (1, 10, 100, 1000, 10000)


def _tree_id(prefix, lon, lat):
    # The identifiers of surveyed trees (harness/tree_inventory.py) are made from their position.
    return f"{prefix}-{round(lon * 1e6)}-{round(lat * 1e6)}"


def _write_trees(out, trees, positions):
    """Trees (points with a few numbers each) as columns: the head keeps templates of what is not a number and the
    identifiers that do not follow from the position. None when one does not fit; nothing is written then."""
    templates, index, rows, ids = [], {}, [], []
    for tree in trees:
        if set(tree) != {"type", "id", "order", "geometry", "properties"} or not isinstance(tree["id"], str):
            return None
        geometry, properties, order = tree["geometry"], tree["properties"], tree["order"]
        if (geometry or {}).get("type") != "Point" or type(order) is not int or not 0 <= order <= LIMIT:
            return None
        if tree["type"] != "Feature" or _grid([geometry["coordinates"]]) is None:
            return None
        numbers = sorted(k for k, v in properties.items() if type(v) in (int, float))
        same = {k: v for k, v in properties.items() if k not in numbers}
        lon, lat = geometry["coordinates"]
        place = _tree_id("", lon, lat)
        prefix = tree["id"].removesuffix(place)
        if prefix == tree["id"]:
            prefix = None
            ids.append(tree["id"])
        template = dict(properties=same, numbers=numbers, id=prefix)
        key = json.dumps(template, sort_keys=True)
        if key not in index:
            index[key] = len(templates)
            templates.append(template)
        rows.append((index[key], order, [properties[k] for k in numbers]))
    if len(templates) > 64:
        return None
    columns = []
    for t, template in enumerate(templates):
        values = [row[2] for row in rows if row[0] == t]
        scales = []
        for k in range(len(template["numbers"])):
            column = [v[k] for v in values]
            whole = all(type(v) is int for v in column)
            if not whole and any(type(v) is int for v in column):
                return None  # 5 and 5.0 are different in JSON; a column is one or the other
            array = np.asarray(column, dtype=float)
            for scale in (0,) if whole else TREE_SCALES[1:]:
                q = np.rint(array * (scale or 1))
                if np.abs(q).max() < LIMIT // 4 and np.array_equal(q / (scale or 1), array):
                    break
            else:
                return None
            scales.append(scale)
            columns.append(np.diff(q.astype(np.int64), prepend=0))
        template["scales"] = scales
    if not all(positions.write(tree["geometry"]) for tree in trees):
        raise ValueError("Binary tile: a tree without a position")
    out.add("TREE", [row[0] for row in rows])
    out.add("TNUM", np.diff([row[1] for row in rows], prepend=0))
    for column in columns:
        out.add("TNUM", column)
    return dict(count=len(trees), templates=templates, ids=ids)


def _is_template(template):
    numbers, scales, prefix = (template.get(k) for k in ("numbers", "scales", "id"))
    return (
        isinstance(template.get("properties"), dict)
        and isinstance(numbers, list)
        and isinstance(scales, list)
        and len(numbers) == len(scales)
        and all(isinstance(name, str) for name in numbers)
        and all(whole_number(scale) in (0, *TREE_SCALES[1:]) for scale in scales)
        and (prefix is None or isinstance(prefix, str))
        and "id" in template
    )


def _read_trees(cursor, table, positions):
    count, templates = whole_number(table["count"]), table["templates"]
    if count is None or not all(map(_is_template, templates)):
        raise ValueError("Binary tile: bad tree table")
    kinds = cursor.take("TREE", count).tolist()
    if kinds and max(kinds) >= len(templates):
        raise ValueError("Binary tile: unknown tree template")
    order = np.cumsum(cursor.take("TNUM", count)).tolist()
    columns = []
    for t, template in enumerate(templates):
        members = kinds.count(t)
        rows = []
        for scale in template["scales"]:
            q = np.cumsum(cursor.take("TNUM", members))
            rows.append((q / scale if scale else q).tolist())
        columns.append(iter(list(zip(*rows)) if rows else [()] * members))
    if len(table["ids"]) != sum(templates[kind]["id"] is None for kind in kinds):
        raise ValueError("Binary tile: tree identifiers do not match")
    ids = iter(table["ids"])
    trees = []
    for i, kind in enumerate(kinds):
        template, geometry = templates[kind], positions.read()
        if geometry["type"] != "Point":
            raise ValueError("Binary tile: a tree is not a point")
        identifier = _tree_id(template["id"], *geometry["coordinates"]) if template["id"] is not None else next(ids)
        properties = dict(template["properties"], **dict(zip(template["numbers"], next(columns[kind]))))
        trees.append(dict(type="Feature", id=identifier, order=order[i], geometry=geometry, properties=properties))
    return trees


# ---------------------------------------------------------------------------------------------- terrain


def _write_terrain(out, render):
    terrain = render.get("terrain")
    values = (terrain or {}).get("elevations")
    rows, columns = (terrain or {}).get("rows"), (terrain or {}).get("columns")
    if not isinstance(values, list) or len(values) != rows * columns or min(rows, columns) < 2:
        return None
    if len(values) > TERRAIN_LIMIT:
        return None
    runs = block_runs(terrain) if terrain.get("absent") else None
    if not all(type(v) in (int, float) or (v is None and runs) for v in values):
        return None
    mask = np.asarray([v is not None for v in values]).reshape(rows, columns)
    array = np.asarray([0 if v is None else v for v in values], dtype=float).reshape(rows, columns)
    for scale in TERRAIN_SCALES:
        q = np.rint(array * scale)
        if np.abs(q).max() < SAMPLE_LIMIT and np.array_equal(q / scale, array):
            break
    else:
        return None
    q = q.astype(np.int64)
    if runs:
        out.add("TBLK", runs)
        _hold(q, mask)
    out.add("TERR", (q - _predict(q))[mask])
    return {k: v for k, v in terrain.items() if k != "elevations"} | {"scale": scale}


def _hold(q, mask):
    """Absent samples repeat the last present one to the west, else the sample to the north, else 0."""
    for r in range(len(q)):
        if mask[r].all():
            continue
        q[r, 0] = q[r, 0] if mask[r, 0] else (q[r - 1, 0] if r else 0)
        last = np.maximum.accumulate(np.where(mask[r], np.arange(q.shape[1]), 0))
        q[r] = q[r, last]


def _predict(q):
    """The plane through the neighbours to the west, north and north-west, flattened: (3 w + 3 n - 2 nw) / 4."""
    p = np.zeros_like(q)
    p[1:, 1:] = (3 * q[1:, :-1] + 3 * q[:-1, 1:] - 2 * q[:-1, :-1] + 2) >> 2
    p[0, 1:] = q[0, :-1]
    p[1:, 0] = q[:-1, 0]
    return p


def _read_terrain(cursor, terrain):
    (rows, columns), scale = window_size(terrain), whole_number(terrain["scale"])
    if scale not in TERRAIN_SCALES or "blocks" in terrain or "elevations" in terrain:
        raise ValueError("Binary tile: bad terrain window")
    trimmed = whole_number(terrain.get("absent", 0)) != 0
    if trimmed:
        mask = present_samples(terrain, cursor.take("TBLK", cursor.left("TBLK")).tolist())
    else:
        mask = np.ones((rows, columns), dtype=bool)
    if cursor.left("TERR") != int(mask.sum()):
        raise ValueError("Binary tile: terrain ends early")
    residual = cursor.take("TERR", cursor.left("TERR")).tolist()
    residual.reverse()
    elevations, above = [], None
    for r in range(rows):
        here, row = mask[r].tolist(), []
        for c in range(columns):
            if here[c]:
                if above is None:
                    p = row[-1] if c else 0
                elif c:
                    p = (3 * row[-1] + 3 * above[c] - 2 * above[c - 1] + 2) >> 2
                else:
                    p = above[0]
                row.append(p + residual.pop())
                if not -SAMPLE_LIMIT < row[-1] < SAMPLE_LIMIT:
                    raise ValueError("Binary tile: terrain sample out of range")
            else:
                row.append(row[-1] if c else above[0] if above else 0)
        elevations += [v / scale if k else None for v, k in zip(row, here)]
        above = row
    return {k: v for k, v in terrain.items() if k != "scale"} | {"elevations": elevations}


# ---------------------------------------------------------------------------------------------- tiles


def _check_names(render):
    """Refuse a record that uses the format's own marks: it would be read back as something else."""

    def marked(parts):
        return any("mesh" in part or (isinstance(part.get("parts"), list) and marked(part["parts"])) for part in parts)

    if (
        "mesh_units_per_m" in render
        or "scale" in (render.get("terrain") or {})
        or any(marked(spec.get("parts") or []) for spec in render.get("architecture") or [])
        or any("geometry" not in f for name in (*GEOMETRY_SECTIONS, "land_cover") for f in render.get(name) or [])
        or not all(isinstance(g, dict) for g in render.get("shorelines") or [])
    ):
        raise ValueError(
            f"Tile {render.get('column')},{render.get('row')} has a feature or shoreline without geometry or a field named "
            "mesh_units_per_m, terrain.scale or parts[].mesh, which binary_tiles uses itself"
        )


def encode(render, mesh_units=DEFAULT_MESH_UNITS):
    """The bytes of a render tile record."""
    settings(dict(mesh_units_per_m=mesh_units))
    _check_names(render)
    out, head = Writer(), dict(render)
    if head.get("architecture"):
        head["architecture"] = [
            dict(spec, parts=_pack_parts(out, spec["parts"], mesh_units)) if spec.get("parts") else spec
            for spec in head["architecture"]
        ]
        head["mesh_units_per_m"] = mesh_units
    if (terrain := _write_terrain(out, render)) is None:
        terrain = compact(render).get("terrain")  # as in a JSON tile
    if "terrain" in head:
        head["terrain"] = terrain
    positions = Positions(out, "GEOM", "GPOS")
    if head.get("vegetation"):
        table = _write_trees(out, head["vegetation"], positions)
        if table is not None:
            head["vegetation"] = table
    for section in GEOMETRY_SECTIONS:
        if head.get(section):
            head[section] = [
                _without_geometry(f) if positions.write(f["geometry"]) else f for f in head[section]
            ]
    # Shorelines are bare geometries; 0 stands for one in the streams. Those cut at the tile window stay in the head: the
    # ground is cut along them, and rounding would move its edge.
    if head.get("shorelines"):
        head["shorelines"] = [0 if positions.write(g) else g for g in head["shorelines"]]
    if head.get("land_cover"):
        parcels = Positions(out, "LAND", "LPOS")
        head["land_cover"] = [
            _without_geometry(f) if parcels.write(f["geometry"], kept=f.get("kept")) else f
            for f in head["land_cover"]
        ]
    _check_head(head)  # nothing is written that the readers refuse
    return out.bytes(head)


def decode(data):
    """The render tile record of `encode`'s bytes, with everything as in a JSON tile. ValueError when it is damaged."""
    try:
        return _decode(data)
    except (KeyError, TypeError, AttributeError, IndexError, StopIteration, UnicodeDecodeError) as error:
        raise ValueError(f"Binary tile: damaged ({type(error).__name__}: {error})") from error


def _check_head(head):
    """The kinds of the sections the streams belong to (game/src/tile-binary.js checkHead)."""

    def records(value):
        return value is None or (isinstance(value, list) and all(isinstance(item, dict) for item in value))

    def parts(value):
        nested = (part.get("parts") for part in value or ()) if records(value) else [None]
        return records(value) and all(parts(item) for item in nested if isinstance(item, list))

    def is_table(value):
        return isinstance(value, dict) and isinstance(value.get("ids"), list) and value.get("templates")

    shorelines, trees = head.get("shorelines"), head.get("vegetation")
    if (
        not all(records(head.get(name)) for name in ("architecture", *GEOMETRY_SECTIONS, "land_cover"))
        or not all(parts(spec.get("parts")) for spec in head.get("architecture") or ())
        or not (shorelines is None or isinstance(shorelines, list))
        or not all(isinstance(shape, dict) or whole_number(shape) == 0 for shape in shorelines or ())
        or not (records(trees) or (is_table(trees) and records(trees["templates"])))
        or not (head.get("terrain") is None or isinstance(head["terrain"], dict))
    ):
        raise ValueError("Binary tile: a section of the head has another form")


def _decode(data):
    cursor = Cursor(data)
    render = cursor.head
    _check_head(render)
    units = whole_number(render.pop("mesh_units_per_m", None))
    if render.get("architecture"):
        if units is None or not 1 <= units <= MAX_MESH_UNITS:
            raise ValueError("Binary tile: bad mesh unit")
        for spec in render["architecture"]:
            _unpack_parts(cursor, spec.get("parts") or [], units)
    if "scale" in (render.get("terrain") or {}):
        render["terrain"] = _read_terrain(cursor, render["terrain"])
    else:
        render = expand(render)
    positions = PositionReader(cursor, "GEOM", "GPOS")
    if isinstance(render.get("vegetation"), dict):
        render["vegetation"] = _read_trees(cursor, render["vegetation"], positions)
    for section in GEOMETRY_SECTIONS:
        for feature in render.get(section) or []:
            if "geometry" not in feature:
                feature["geometry"] = positions.read()
    if render.get("shorelines"):
        render["shorelines"] = [g if isinstance(g, dict) else positions.read() for g in render["shorelines"]]
    positions.finish()
    parcels = PositionReader(cursor, "LAND", "LPOS")
    for feature in render.get("land_cover") or []:
        if "geometry" not in feature:
            feature.update(parcels.read_parcel())
    parcels.finish()
    cursor.finish()
    return render


# What the viewer's reader takes for a file, in bytes per number of a stream (game/src/tile-binary.js has the reasons and the
# same numbers): what stays in the record, and what it needs beside that while it reads, 4 where nothing else is said.
HEAD_RECORD = 3
RECORD_BYTES = {"GEOM": 60, "GPOS": 22, "LAND": 60, "LPOS": 22, "TREE": 160, "TNUM": 12}
WORK_BYTES = {"VERX": 8, "SAMP": 8, "TNUM": 12}


def decoded_bytes(data):
    """(record, work): the memory a binary file takes in the viewer once it is read, and what reading it takes beside that."""
    cursor = Cursor(data)
    lengths = {tag: len(values) for tag, values in cursor.values.items()}
    record = HEAD_RECORD * ENTRY.unpack_from(data, HEAD.size)[1]
    record += sum(RECORD_BYTES.get(tag, 0) * n for tag, n in lengths.items())
    work = sum(WORK_BYTES.get(tag, 4) * n for tag, n in lengths.items())
    while cursor.left("MESH"):  # as in _read_mesh
        count, code = cursor.one("MESH"), cursor.one("MESH")
        if code == 1:
            triangles = count // 2
        elif code & 1:
            triangles = count - 2 * len(cursor.take("MESH", code >> 1))
        else:
            triangles = code >> 1
        record += 12 * count * (1 + cursor.one("MESH")) + 3 * triangles * (4 if count > 65535 else 2)
    terrain = cursor.head.get("terrain") or {}
    if "scale" in terrain:
        work += 8 * terrain["columns"]
        if terrain.get("absent"):
            runs = cursor.take("TBLK", lengths["TBLK"]).tolist()
            record += window_bytes(runs, 4)
        else:
            record += 4 * lengths["TERR"]
    elif "blocks" in terrain:
        record += window_bytes(terrain["blocks"], 8)
    return record, work


def is_binary(data):
    return bytes(data[:4]) == MAGIC


# ---------------------------------------------------------------------------------------------- the round trip


def _on_grid(value):
    if isinstance(value, (list, tuple)):
        return [_on_grid(v) for v in value]
    return round(value * DEGREE_UNITS) / DEGREE_UNITS


def valid_area(geometry):
    """The area a polygon covers when its rings may touch or cross by a grid step, as a valid shape."""
    return geometry if geometry.is_valid else make_valid(geometry, method="structure", keep_collapsed=False)


def round_geometry(section, geometry):
    """A ground parcel's or a tree's geometry on the 1e-7 degree grid; that of anything else as it is. The neck or the hole
    of a parcel can close there. A parcel that would not cover what it covered, one of a few millimetres, stays as it is."""
    kinds = dict(land_cover=("Polygon", "MultiPolygon"), vegetation=("Point",)).get(section, ())
    found = _lines(geometry) if isinstance(geometry, dict) and geometry.get("type") in kinds else None
    if found is None or _grid(found[1]) is not None:
        return geometry
    try:
        rounded = dict(geometry, coordinates=_on_grid(geometry["coordinates"]))
        if _grid(_lines(rounded)[1]) is None:
            return geometry
        before, after = valid_area(shape(geometry)), valid_area(shape(rounded))
    except (TypeError, ValueError, OverflowError):
        return geometry
    # Each corner moves by half a step at most, so the area by less than a step along the outline.
    return rounded if not after.is_empty and abs(after.area - before.area) <= before.length / DEGREE_UNITS else geometry


def round_records(renders):
    """Put the parcels and trees of all tiles' records on the grid, in place, a parcel the same way in every tile."""
    parcels = {}
    for render in renders:
        for record in render["land_cover"]:
            if record["id"] not in parcels:
                parcels[record["id"]] = round_geometry("land_cover", record["geometry"])
            record["geometry"] = parcels[record["id"]]
        for record in render["vegetation"]:
            record["geometry"] = round_geometry("vegetation", record["geometry"])


def quantise_feature(section, feature):
    """What a binary bundle gives back for a source feature."""
    geometry = round_geometry(section, feature.get("geometry"))
    return feature if geometry is feature.get("geometry") else dict(feature, geometry=geometry)


def quantise_spec(spec, units):
    """The same for an architecture record: mesh vertices and samples rounded to the nearest unit."""

    def parts_of(parts):
        out = []
        for part in parts:
            if isinstance(part, dict) and isinstance(part.get("parts"), list):
                part = dict(part, parts=parts_of(part["parts"]))
            elif _mesh(part, units) is not None:
                part = dict(part)
                for key in ("vertices", "samples"):
                    if key in part:
                        part[key] = [[round(c * units) / units for c in point] for point in part[key]]
            out.append(part)
        return out

    return dict(spec, parts=parts_of(spec["parts"])) if spec.get("parts") else spec
