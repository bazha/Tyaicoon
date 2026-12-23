# SPDX-License-Identifier: GPL-3.0-or-later
"""Settle faces of a model that lie in one plane, or a few millimetres apart, and would flicker. The area option
`"settle_overlaps": true`, off by default.

A depth buffer cannot tell apart two faces that are closer to each other than its step, so where they overlap the picture jumps
between their colours as the camera moves. Recipes and hand-laid blocks produce such pairs all the time: a course of brick
ends level with the window frame beside it, a plinth passes over the foot of a door frame, two boxes share a top. No offset
suits them all, and moving faces would open gaps. Instead `settle` sinks the hidden one by 15 mm, or a little more, where the
other covers it, so nothing is left to fight and nothing in view moves:

- of two faces up to REACH_M apart the one in front stays, as seen from the side that is open to a camera;
- of two faces in the same plane the smaller stays, for it is the detail laid on the larger; of two alike the later;
- the hollow stops a few millimetres short of the edge of the covering face, so that no chink shows at a slant;
- faces of one colour and finish, faces shut inside the model and pairs seen from both sides are left alone.

The hidden face keeps a floor there: far from the camera the viewer leaves small elements out
(architecture.js landmarkGeometry, `dropBelow` and `tiers`), and what they covered is then in view. The floor stays joined to
the rest of its part, so the viewer still takes them for one element. Boxes with a hollow become meshes. The back of a part
thinner than the hollow serves as its floor. Round primitives and boxes with a light (one for all of the box) cover others but
stay as they are.
"""

from collections import defaultdict
from math import cos, pi, radians, sin

import numpy as np
import shapely
from shapely import constrained_delaunay_triangles, get_parts
from shapely.geometry import MultiPolygon, Polygon
from shapely.geometry.polygon import orient

from .build_cache import fingerprint, load, save

REACH_M = 0.0105  # faces farther apart than this are told apart at any ordinary distance (a recipe's centimetre is included)
# Nearer than this they lie in the same plane: coordinates are rounded to a tenth of a millimetre.
LEVEL_M = 0.0003
# How deep a hidden face goes under the one that covers it, 15 to 60 mm: no deeper than it must to be clear of other faces.
SINK_M = tuple(k / 2000 for k in range(30, 121, 5))
# How far a face still runs under the one that covers it, by the distance between them: twice that distance, so that no
# chink opens beside a trim that stands off its wall for a camera looking down along it.
MARGINS = ((0.001, 0.002), (0.005, 0.01), (REACH_M, 0.021))
THIN_M = 0.004  # overlaps narrower than this are below a pixel wherever they could be noticed
RIM_M2 = 0.05  # overlaps in one plane from this size are settled even when no spot looked at is in view
SLIT = 0.25  # a side with fewer clear lines of sight than this share of the other's is taken for shut
PARALLEL = cos(radians(1))
_CLEAR_M = 0.003


def _sights():
    """Directions to a camera: it stands above the ground, so nothing looks up from below the horizon."""
    result = []
    for tilt, count in ((25, 8), (55, 4), (5, 4), (90, 1)):
        for k in range(count):
            up, turn = radians(tilt), (k + tilt / 90) * 2 * pi / count
            result.append((cos(up) * cos(turn), sin(up), cos(up) * sin(turn)))
    return np.array(result)


_SIGHTS = _sights()


def _turned(points, yaw, center):
    c, s = cos(yaw), sin(yaw)
    x, y, z = points.T
    return np.stack([x * c + z * s + center[0], y + center[1], z * c - x * s + center[2]], axis=1)


def _box_mesh(part):
    half = np.array(part["size"]) / 2
    corners = np.array([[x, y, z] for x in (-1, 1) for y in (-1, 1) for z in (-1, 1)]) * half
    # corner k = 4 * (x > 0) + 2 * (y > 0) + (z > 0)
    quads = [(4, 6, 7, 5), (0, 1, 3, 2), (2, 3, 7, 6), (0, 4, 5, 1), (1, 5, 7, 3), (0, 2, 6, 4)]
    corners = _turned(corners, part.get("yaw", 0), part["center"])
    vertices = np.concatenate([corners[list(q)] for q in quads])
    faces = np.array(
        [(4 * k + a, 4 * k + b, 4 * k + c) for k in range(6) for a, b, c in ((0, 1, 2), (0, 2, 3))]
    )
    return vertices, faces


def _drum_mesh(part):
    """The two ends of an upright cylinder and its flat sides, enough to see what they cover."""
    n, half = part["sides"], part["height"] / 2
    ring = [(sin(2 * pi * k / n), cos(2 * pi * k / n)) for k in range(n)]
    points = np.array(
        [(part[key] * x, y, part[key] * z) for key, y in (("bottom", -half), ("top", half)) for x, z in ring]
    )
    faces = []
    for k in range(n):
        m = (k + 1) % n
        faces += [(k, m, n + m), (k, n + m, n + k)]
    faces += [(0, k + 1, k) for k in range(1, n - 1)] + [(n, n + k, n + k + 1) for k in range(1, n - 1)]
    return _turned(points, part.get("yaw", 0), part["center"]), np.array(faces)


def _moved(part):
    return part["kind"] == "mesh" and bool(part.get("yaw") or part.get("center"))


def _whole(part):
    """Whether a part is left in one piece whatever covers it."""
    if part["kind"] == "box":
        return "illumination" in part
    return part["kind"] == "cylinder" or _moved(part) or "samples" in part  # samples: one per vertex


def _mesh_of(part):
    if part["kind"] == "mesh":
        vertices = np.array(part["vertices"], float)
        if _moved(part):
            vertices = _turned(vertices, part.get("yaw", 0), part.get("center", (0, 0, 0)))
        return vertices, np.array(part["faces"], int)
    if part["kind"] == "box":
        return _box_mesh(part)
    if part["kind"] == "cylinder" and part["sides"] >= 3:
        return _drum_mesh(part)
    return None


def _finish(part):
    return (
        part.get("street_finish"),
        part.get("illumination"),
        tuple(int(part["color"][k : k + 2], 16) for k in (1, 3, 5)),
    )


def _alike(a, b):
    return a[:2] == b[:2] and all(abs(p - q) <= 8 for p, q in zip(a[2], b[2]))


class _Facet:
    """One flat face of a part: its triangles, and its outline in its own plane."""

    __slots__ = (
        "part",
        "triangles",
        "origin",
        "u",
        "v",
        "n",
        "shape",
        "area",
        "full",
        "view",
        "clear",
        "order",
    )

    def flat(self, points):
        rel = points - self.origin
        return np.stack([rel @ self.u, rel @ self.v], axis=-1)

    def solid(self, flat):
        return self.origin + flat[:, :1] * self.u + flat[:, 1:] * self.v


def _facets(meshes):
    """Join the triangles of each part that lie in one plane and touch."""
    facets = []
    for index, (vertices, faces) in meshes.items():
        a, b, c = (vertices[faces[:, k]] for k in range(3))
        normal = np.cross(b - a, c - a)
        size = np.linalg.norm(normal, axis=1)
        solid = size > 2e-6
        normal[solid] /= size[solid, None]
        level = np.einsum("ij,ij->i", normal, a)
        parent = list(range(len(faces)))

        def find(i, parent=parent):
            while parent[i] != i:
                parent[i] = parent[parent[i]]
                i = parent[i]
            return i

        first = {}
        corner_keys = np.round(vertices * 1e4).astype(np.int64).tolist()
        plane_keys = (
            np.concatenate([np.round(normal * 500), np.round(level[:, None] * 2000)], axis=1)
            .astype(np.int64)
            .tolist()
        )
        for t, face in enumerate(faces.tolist()):
            if solid[t]:
                plane = tuple(plane_keys[t])
                for corner in face:
                    parent[find(t)] = find(first.setdefault((plane, *corner_keys[corner]), t))
        groups = defaultdict(list)
        for t in np.flatnonzero(solid).tolist():
            groups[find(t)].append(t)
        for members in groups.values():
            big = max(members, key=lambda t: size[t])
            facet = _Facet()
            facet.part, facet.triangles, facet.origin, facet.n = index, members, a[big], normal[big]
            facet.u = b[big] - a[big]
            facet.u = facet.u / np.linalg.norm(facet.u)
            facet.v = np.cross(facet.n, facet.u)
            facet.shape, facet.full, facet.view, facet.clear, facet.order = None, None, 0, 0, len(facets)
            facet.area = float(size[members].sum()) / 2
            facets.append(facet)
    return facets


def _outline(facet, meshes):
    if facet.shape is None:
        vertices, faces = meshes[facet.part]
        flat = facet.flat(vertices[faces[facet.triangles]])
        triangles = shapely.polygons(flat)
        facet.shape = triangles[0] if len(triangles) == 1 else shapely.union_all(triangles, grid_size=1e-5)
    return facet.shape


def _areal(geometry):
    return [g for g in get_parts(geometry) if g.geom_type == "Polygon" and g.area > 0]


def _narrow(polygon, width):
    return 4 * polygon.area < width * polygon.length


class _Sight:
    """Which spots a camera can see: every triangle cast along each of the directions to look from."""

    def __init__(self, meshes):
        self.triangles = np.concatenate([vertices[faces] for vertices, faces in meshes.values()])
        self.views = {}

    def view(self, k):
        if k not in self.views:
            s = _SIGHTS[k]
            u = np.cross(s, (0, 1, 0) if s[1] < 0.9 else (1, 0, 0))
            u /= np.linalg.norm(u)
            v = np.cross(s, u)
            plan = np.stack([self.triangles @ u, self.triangles @ v], axis=-1)
            a, b, c = plan[:, 0], plan[:, 1], plan[:, 2]
            twice = (b[:, 0] - a[:, 0]) * (c[:, 1] - a[:, 1]) - (b[:, 1] - a[:, 1]) * (c[:, 0] - a[:, 0])
            keep = np.flatnonzero(np.abs(twice) > 1e-9)
            self.views[k] = (
                s,
                u,
                v,
                plan,
                twice,
                self.triangles @ s,
                keep,
                shapely.STRtree(shapely.polygons(plan[keep])),
            )
        return self.views[k]

    def open(self, spots, normals, once):
        """For each spot, lifted off its face along its normal, in how many of the directions before that face it is in view
        (for those marked `once`, whether it is in any)."""
        clear = np.zeros(len(spots), int)
        for k in range(len(_SIGHTS)):
            waiting = np.flatnonzero((normals @ _SIGHTS[k] > 0.2) & ~(once & (clear > 0)))
            if not len(waiting):
                continue
            s, u, v, plan, twice, far, keep, tree = self.view(k)
            x, y, depth = spots[waiting] @ u, spots[waiting] @ v, spots[waiting] @ s
            who, hit = tree.query(shapely.points(x, y), predicate="intersects")
            hit = keep[hit]
            a, b, c = plan[hit, 0], plan[hit, 1], plan[hit, 2]
            px, py = x[who], y[who]
            wb = ((px - a[:, 0]) * (c[:, 1] - a[:, 1]) - (py - a[:, 1]) * (c[:, 0] - a[:, 0])) / twice[hit]
            wc = ((b[:, 0] - a[:, 0]) * (py - a[:, 1]) - (b[:, 1] - a[:, 1]) * (px - a[:, 0])) / twice[hit]
            level = far[hit, 0] + wb * (far[hit, 1] - far[hit, 0]) + wc * (far[hit, 2] - far[hit, 0])
            blocked = np.zeros(len(waiting), bool)
            blocked[who[level > depth[who]]] = True
            clear[waiting[~blocked]] += 1
        return clear


def _near_pairs(facets, meshes, finishes):
    """Pairs of facets of different looks, nearly parallel, whose planes run close together where they meet."""
    low, high = np.empty((len(facets), 3)), np.empty((len(facets), 3))
    for i, facet in enumerate(facets):
        vertices, faces = meshes[facet.part]
        points = vertices[faces[facet.triangles]].reshape(-1, 3)
        low[i], high[i] = points.min(axis=0) - REACH_M, points.max(axis=0) + REACH_M
    normals = np.array([f.n for f in facets])
    origins = np.array([f.origin for f in facets])
    tree = shapely.STRtree(shapely.box(low[:, 0], low[:, 2], high[:, 0], high[:, 2]))
    pairs = []
    for start in range(0, len(facets), 512):  # a few at a time: walls stand over one another in plan
        rows = np.arange(start, min(start + 512, len(facets)))
        who, other = tree.query(shapely.box(low[rows, 0], low[rows, 2], high[rows, 0], high[rows, 2]))
        who = rows[who]
        keep = (other > who) & (low[who, 1] <= high[other, 1]) & (low[other, 1] <= high[who, 1])
        who, other = who[keep], other[keep]
        keep = np.abs(np.einsum("ij,ij->i", normals[who], normals[other])) > PARALLEL
        who, other = who[keep], other[keep]
        # At a degree a face of a few metres can still cross the other: let the exact overlap decide unless plainly apart.
        apart = np.abs(np.einsum("ij,ij->i", normals[who], origins[other] - origins[who]))
        reach = np.linalg.norm(high[who] - low[who], axis=1) + np.linalg.norm(
            high[other] - low[other], axis=1
        )
        lean = np.sqrt(np.maximum(0, 1 - np.einsum("ij,ij->i", normals[who], normals[other]) ** 2))
        keep = apart < REACH_M + reach * lean + 1e-6
        pairs += [
            (i, j)
            for i, j in zip(who[keep].tolist(), other[keep].tolist())
            if not _alike(finishes[facets[i].part], finishes[facets[j].part])
        ]
    return pairs


def _half_plane(shape, a, b, c):
    """The part of a small shape where a * u + b * v + c >= 0."""
    if shape.is_empty:
        return shape
    if a * a + b * b < 1e-18:
        return shape if c >= 0 else Polygon()
    x, y = shape.centroid.coords[0]
    size = (a * a + b * b) ** 0.5
    a, b, c = a / size, b / size, c / size
    reach = shape.length + 1
    off = a * x + b * y + c
    if abs(off) > reach:
        return shape if off > 0 else Polygon()
    x, y = x - a * off, y - b * off  # the nearest point of the line
    corners = (-reach, 0), (reach, 0), (reach, 3 * reach), (-reach, 3 * reach)
    return shape.intersection(
        Polygon([(x + b * along + a * deep, y - a * along + b * deep) for along, deep in corners])
    )


def _height(first, second):
    """a, b, c: how high the plane of the second facet lies above a place u, v of the first, a * u + b * v + c."""
    facing = first.n @ second.n
    return (
        -(first.u @ second.n) / facing,
        -(first.v @ second.n) / facing,
        ((second.origin - first.origin) @ second.n) / facing,
    )


def _laid(first, second, shape):
    """A shape in the plane of the second facet, seen in the plane of the first."""
    polygons = []
    for g in _areal(shape):
        plan = [
            first.flat(second.solid(shapely.get_coordinates(ring))) for ring in (g.exterior, *g.interiors)
        ]
        polygons.append(Polygon(plan[0], plan[1:]))
    return MultiPolygon(polygons) if len(polygons) > 1 else polygons[0] if polygons else Polygon()


# Shapes that share edges leave lines and points behind, which a next step may trip over: keep what has an area, on a grid.
def _joined(shapes):
    return shapely.union_all([g for shape in shapes for g in _areal(shape)], grid_size=1e-5)


def _meet(first, second):
    return _joined([shapely.intersection(first, second, grid_size=1e-5)])


def _less(shape, *others):
    return _joined([shapely.difference(shape, _joined(others), grid_size=1e-5)])


def _pieces(shape):
    return [g for g in _areal(shape) if not _narrow(g, 0.0005)]


def _overlaps(first, second, meshes):
    """Where two facets run together, in the plane of the first: [(shape, height of the second above the first)]."""
    own = _outline(first, meshes)
    shared = own.intersection(_laid(first, second, _outline(second, meshes)))
    if shared.is_empty or shared.area < 1e-5:
        return []
    a, b, c = _height(first, second)
    result = []
    for piece in _areal(shared):
        if _narrow(piece, THIN_M):
            continue
        points = shapely.get_coordinates(piece)
        height = a * points[:, 0] + b * points[:, 1] + c
        if height.min() > REACH_M or height.max() < -REACH_M:
            continue
        if np.abs(height).max() < LEVEL_M:
            result.append((piece, 0.0))
            continue
        for sign in (1, -1):
            if (sign * height).max() <= 0:
                continue
            band = _half_plane(
                _half_plane(piece, sign * a, sign * b, sign * c), -sign * a, -sign * b, REACH_M - sign * c
            )
            result += [
                (g, sign * float(np.abs(a * p[:, 0] + b * p[:, 1] + c).max()))
                for g in _areal(band)
                if not _narrow(g, THIN_M)
                for p in [shapely.get_coordinates(g)]
            ]
    return result


def _hold(facet):
    """What decides between faces of one plane: the smaller first, in steps, then the later."""
    return -round(np.log(facet.area) / np.log(1.5)), facet.order


def _spots(piece):
    """Places within a shape to look at: one well inside, some near its corners and, on a large one, some between."""
    inner = np.array(piece.representative_point().coords[0])
    ring = shapely.get_coordinates(piece.exterior)[:-1]
    near = 0.15 * inner + 0.85 * ring[:: max(1, len(ring) // (6 if piece.area > 0.02 else 3))]
    if piece.area > 0.3:
        x0, y0, x1, y1 = piece.bounds
        nx, ny = (min(6, max(2, round(size / 0.7))) for size in (x1 - x0, y1 - y0))
        near = np.concatenate(
            [
                near,
                [
                    (x0 + (x1 - x0) * (i + 0.5) / nx, y0 + (y1 - y0) * (j + 0.5) / ny)
                    for i in range(nx)
                    for j in range(ny)
                ],
            ]
        )
    return np.concatenate([[inner], near[shapely.intersects_xy(piece, near[:, 0], near[:, 1])]])


def _grown(shape, margin):
    shape = shapely.remove_repeated_points(shape, 1e-6)
    # A mitre at a hairpin corner divides by zero before it is limited.
    with np.errstate(divide="ignore", invalid="ignore"):
        return shape.buffer(margin, join_style="mitre", mitre_limit=2)


def _without(shape, cover, margin):
    """`shape` less what `cover` hides, run a little way back under it."""
    left = shape.difference(cover)
    left = [g for g in _areal(left) if not _narrow(g, 0.0005)]
    if not left:
        return Polygon()
    rest = _grown(shapely.union_all(left), margin).intersection(shape)
    return shapely.union_all([g for g in _areal(rest) if not _narrow(g, 0.0005)])


class _Behind:
    """What lies behind the hidden faces of a model, to give each hollow a floor."""

    def __init__(self, meshes, facets, finishes):
        self.meshes, self.facets, self.finishes = meshes, facets, finishes
        low, high = [], []
        for facet in facets:
            vertices, faces = meshes[facet.part]
            points = vertices[faces[facet.triangles]].reshape(-1, 3)
            low.append(points.min(axis=0))
            high.append(points.max(axis=0))
        self.low, self.high = np.array(low), np.array(high)
        self.normal = np.array([facet.n for facet in facets])

    def _near(self, facet, gap):
        """The faces about the gap that do not stand steeply on it, each with how deep it runs there: a * u + b * v + c."""
        around, reach = facet.solid(shapely.get_coordinates(gap)), SINK_M[-1] + REACH_M
        close = (self.low <= around.max(axis=0) + reach).all(axis=1) & (
            self.high >= around.min(axis=0) - reach
        ).all(axis=1)
        for k in np.flatnonzero(close & (np.abs(self.normal @ facet.n) > 0.2)).tolist():
            if self.facets[k] is not facet:
                yield self.facets[k], [-facet.view * x for x in _height(facet, self.facets[k])]

    def floors(self, facet, gap):
        """[(depth, shape)]: the floors a gap in this face needs, so that something is there when what covered it is not drawn.

        - Where the part is thin its back is the floor, as far as the back itself is whole.
        - Where the back is hollowed too, one of the two faces, the one better in view, gets a floor for both: in the middle, or
          in the plane of the back when nobody sees that. Looked at piece by piece, for two strips can cross on opposite sides.
        - Elsewhere the floor goes no deeper than it must to be clear of the faces that run along it, and not through the back.
        """
        thin = SINK_M[0] + 0.003
        backs, hollows, deeper, along = [], [], [], []
        for other, (a, b, c) in self._near(facet, gap):
            own = other.part == facet.part
            if own:
                whole = _meet(_laid(facet, other, other.full or _outline(other, self.meshes)), gap)
                back = _half_plane(_half_plane(whole, a, b, c - LEVEL_M), -a, -b, thin - c)
                if back.area:
                    left = _meet(back, _laid(facet, other, other.shape)) if other.full else back
                    backs.append(left)
                    if other.full:
                        hollows.append((other, _less(back, left), (a, b, c)))
                deeper.append((_half_plane(whole, a, b, c - thin), (a, b, c)))
            elif abs(facet.n @ other.n) > PARALLEL and not _alike(
                self.finishes[facet.part], self.finishes[other.part]
            ):
                along.append((_meet(_laid(facet, other, _outline(other, self.meshes)), gap), (a, b, c)))

        def depths(shape, places):
            """The least and greatest depth of each of the places where it lies under the shape."""
            for place, (a, b, c) in places:
                for piece in _pieces(_meet(place, shape)):
                    points = shapely.get_coordinates(piece)
                    deep = a * points[:, 0] + b * points[:, 1] + c
                    yield deep.min(), deep.max()

        result = []
        rest = _less(gap, *backs)
        both = _meet(rest, _joined([shape for _, shape, _ in hollows]))
        rank = facet.clear, -facet.order
        mine = _less(both, *(shape for other, shape, _ in hollows if (other.clear, -other.order) > rank))
        for piece in _pieces(mine):
            under = [
                (other, low) for other, shape, plane in hollows for low, _ in depths(piece, [(shape, plane)])
            ]
            back = min(low for _, low in under)
            result.append((back / 2 if any(other.clear for other, _ in under) else back, piece))
        for piece in _pieces(_less(rest, both)):
            limit = min((low for low, _ in depths(piece, deeper)), default=np.inf) - 0.003
            room = [d for d in SINK_M if d < limit] or [min(limit, SINK_M[0])]
            taken = list(depths(piece, along))
            space = [min((max(low - d, d - high, 0) for low, high in taken), default=np.inf) for d in room]
            best = next((k for k, free in enumerate(space) if free >= REACH_M), None)
            if facet.clear:
                result.append((room[int(np.argmax(space)) if best is None else best], piece))
            elif best == 0:
                # Of a face shut inside the model only a rim was in view: a deeper floor could come out on the other side.
                result.append((room[0], piece))
        return result


def _rebuild(part, mesh, cut, behind):
    """The part with its hollowed facets drawn anew and the rest as they were."""
    vertices, faces = mesh
    gone = {t for facet in cut for t in facet.triangles}
    new_vertices, new_faces, moved = [], [], {}
    for t, face in enumerate(faces.tolist()):
        if t in gone:
            continue
        for corner in face:
            if corner not in moved:
                moved[corner] = len(new_vertices)
                new_vertices.append(vertices[corner].tolist())
        new_faces.append([moved[corner] for corner in face])

    def lay(facet, polygon, sunk):
        place = {}
        for triangle in get_parts(constrained_delaunay_triangles(polygon)):
            corners = []
            for point in list(orient(triangle, 1).exterior.coords)[:3]:
                key = round(point[0], 5), round(point[1], 5)
                if key not in place:
                    place[key] = len(new_vertices)
                    new_vertices.append((facet.solid(np.array([point]))[0] + sunk).tolist())
                corners.append(place[key])
            if len(set(corners)) == 3:
                new_faces.append(corners)

    for facet in cut:
        for polygon in _areal(facet.shape):
            lay(facet, polygon, 0)
        rim = facet.solid(shapely.get_coordinates(facet.shape if facet.shape.area else facet.full))
        floors = defaultdict(list)
        for gap in _pieces(facet.full.difference(facet.shape)):
            for depth, shape in behind.floors(facet, gap):
                # It reaches under the rim, so that no slit opens at a slant, and needs no fine outline there.
                floors[round(depth, 4)] += [shape, _grown(shape, 2 * depth).simplify(depth / 2)]
        for depth, floor in (
            (d, f)
            for d, wide in floors.items()
            for f in _areal(shapely.union_all(wide).intersection(facet.full))
        ):
            sunk = -facet.view * depth * facet.n
            lay(facet, floor, sunk)
            # One upright sliver ties it to its part: landmark-elements.js joins what shares a corner.
            low = facet.solid(shapely.get_coordinates(floor)) + sunk
            across = np.linalg.norm(rim[:, None] + sunk - low, axis=2)
            top, foot = np.unravel_index(np.where(across > 0.002, across, np.inf).argmin(), across.shape)
            k = len(new_vertices)
            new_vertices += [rim[top].tolist(), low[foot].tolist(), (rim[top] + sunk).tolist()]
            new_faces.append([k, k + 1, k + 2])
    kept = {k: v for k, v in part.items() if k not in ("kind", "center", "size", "yaw", "vertices", "faces")}
    return dict(
        kind="mesh", **kept, vertices=[[round(c, 4) + 0.0 for c in v] for v in new_vertices], faces=new_faces
    )


def _hide(pairs, facets, meshes, sight, whole_parts):
    """Sink one facet of every pair where the other covers it; returns the facets that did."""
    found = []
    for i, j in pairs:
        found += [(i, j, piece, height) for piece, height in _overlaps(facets[i], facets[j], meshes)]
    if not found:
        return set()
    # Look at every overlap from both sides of its plane, from just above the upper face.
    spots, normals, owner = [], [], []
    for index, (i, _, piece, height) in enumerate(found):
        facet = facets[i]
        solid = facet.solid(_spots(piece))
        for side in (1, -1):
            spots.append(solid + side * facet.n * (max(0, side * height) + _CLEAR_M))
            normals.append(np.repeat((side * facet.n)[None], len(solid), axis=0))
            owner += [(index, side)] * len(solid)
    level = np.array([not found[index][3] for index, _ in owner])
    seen = defaultdict(int)
    for key, count in zip(owner, sight.open(np.concatenate(spots), np.concatenate(normals), level).tolist()):
        seen[key] += count
    # hidden facet -> {(covering facet, the side it lies on, 0 in one plane, the side they are seen from)}
    covers = defaultdict(set)
    for index, (i, j, piece, height) in enumerate(found):
        above, below = seen[index, 1], seen[index, -1]
        if not height:
            # A door may leave no more than a rim of a wide overlap in view, which the spots miss: sink that as well, but not
            # two solids that only touch, back to back.
            if not (above or below) and (piece.area < RIM_M2 or facets[i].n @ facets[j].n < 0):
                continue
            upper, side, view = max((i, j), key=lambda k: _hold(facets[k])), 0, 1 if above >= below else -1
        elif (
            below < SLIT * above
        ):  # daylight through the slit behind trim that stands off its wall does not count
            upper, side, view = j if height > 0 else i, 1, 1
        elif above < SLIT * below:
            upper, side, view = i if height > 0 else j, -1, -1
        else:
            continue
        hidden = i + j - upper
        turn = 1 if facets[i].n @ facets[hidden].n > 0 else -1
        covers[hidden].add((upper, side * turn, view * turn))
        facets[hidden].clear = max(facets[hidden].clear, seen[index, view])
    # The largest first; each is measured against what is left of the others, so no spot can lose its last cover.
    lost = set()
    for hidden in sorted(covers, key=lambda k: _hold(facets[k])):
        facet = facets[hidden]
        if facet.part in whole_parts:
            continue
        shapes = defaultdict(list)
        for upper, side, view in sorted(covers[hidden]):
            facet.view = facet.view or view
            if view != facet.view:
                continue
            for shape, height in _overlaps(facet, facets[upper], meshes):
                if side * height > 0 or not (side or height):
                    shapes[next(margin for gap, margin in MARGINS if abs(height) <= gap + 1e-9)].append(shape)
        for margin, hiding in sorted(shapes.items()):
            left = _without(facet.shape, shapely.union_all(hiding, grid_size=1e-5), margin)
            if left.area < facet.shape.area - 1e-5:
                facet.full = facet.full or facet.shape
                facet.shape = left
                lost.add(hidden)
    return lost


def settings(value):
    if not isinstance(value, bool):
        raise ValueError("settle_overlaps: use true or false")
    return value


def settle(parts):
    """The parts of a model without faces that would flicker against each other; the same list when there are none."""
    meshes = {k: mesh for k, part in enumerate(parts) if (mesh := _mesh_of(part)) is not None}
    if not meshes:
        return parts
    facets = _facets(meshes)
    finishes = [_finish(part) if k in meshes else None for k, part in enumerate(parts)]
    pairs = _near_pairs(facets, meshes, finishes)
    if not pairs:
        return parts
    whole = {k for k, part in enumerate(parts) if _whole(part)}
    sight = _Sight(meshes)
    for _ in range(3):  # a frame sunk under its pane shows only then what its rim lies on
        lost = _hide(pairs, facets, meshes, sight, whole)
        pairs = [pair for pair in pairs if lost.intersection(pair)]
        if not pairs:
            break
    cut = defaultdict(list)
    for facet in facets:
        if facet.full:
            cut[facet.part].append(facet)
    if not cut:
        return parts
    behind = _Behind(meshes, facets, finishes)
    return [_rebuild(part, meshes[k], cut[k], behind) if k in cut else part for k, part in enumerate(parts)]


def settle_model(model, cache=None):
    """Settle a compiled model in place. `cache`: the build's receipts (build_cache.py), so a model that is as it was in the last
    build is not looked at again."""
    if not cache:
        model["parts"] = settle(model["parts"])
        return
    path, key = cache / "settled" / fingerprint(model["target"]), fingerprint(model["parts"])
    if (parts := load(path, key)) is None:
        parts = settle(model["parts"])
        save(path, key, parts)
    model["parts"] = parts
