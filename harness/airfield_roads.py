# SPDX-License-Identifier: GPL-3.0-or-later
"""Apron service roads: where a bus, a fuel bowser or a catering truck may drive between its depot and a stand.

The stand service table (`airfield_service.py`) tells the game where the equipment of one stand waits. The vehicles that
come from far away (apron buses, bowsers, catering trucks) would otherwise drive in a straight line across other stands and
taxiways, so the table also carries a small road graph, `service["roads"]` (docs/AIRPORTS.md, "Apron service roads"):

- `mapped` edges, Observed: OSM `highway=service` (any `service=*`) ways, and `highway=unclassified|residential` ways only
  where they meet the mapped aerodrome or apron (grown by AERODROME_MARGIN_M), from every segment within ROAD_REACH_M of the
  envelope of a served stand (whole segments, not cut; a stand envelope and not the apron outline, because a large airport's
  mapped apron covers landside land). The ways are noded where they meet, simplified to DOUGLAS_PEUCKER_M, and the segments
  longer than ROAD_SPLIT_M cut into equal parts so that a stand can attach wherever the road passes. A segment that would run
  over a runway, or along a taxiway or end on its pavement, or through a building, is dropped and counted. A segment that crosses
  a taxi centre line at CROSS_MIN_DEG or more is kept, cut at the pavement (with CROSS_APPROACH_M of approach on each side),
  and the piece on the pavement is flagged `crossing`: the game makes a vehicle give way to an aircraft there. `oneway` is the
  OSM tag (also implied by `junction=roundabout`). A road component no served stand attaches to is dropped (`pruned`). A mapped
  piece (one cut of at most ROAD_SPLIT_M, or a crossing piece) that runs through an aircraft envelope is kept and flagged
  `place` (an empty stand does not block a road, an occupied one does, and the game knows which): the game drives a `place`
  edge only while no aircraft stands there and prefers other routes. Access edges and derived lanes never hit an envelope;
- `access` edges, Synthetic: from each served stand (class B and above) a straight segment between its HEAD POINT and the
  nearest road node (within ACCESS_MAX_M) from which the vehicle's corridor (ROAD_HALF_WIDTH_M each side) clears every aircraft
  envelope, every other stand's lead-in zone, the taxi zones, and buildings and water. The head point is on the stand axis ahead
  of the nose, beyond the equipment area where the home slots are: HEAD_GAP_M and HEAD_ROWS tug rows past the nose, plus
  HEAD_LANE_M; where that is not clear it is tried nearer the nose in steps of HEAD_STEP_M. A stand with no clear point ahead
  (a building or a taxi lane in front of the nose) uses a FLANK point beside the wingtip instead (FLANK_FRACTIONS of the
  length behind the nose, left and right). A stand with no node is not published and counted in the summary under the reason;
- `derived` edges, Synthetic, only for the served stands that no mapped road reached: a LANE ALONG THE STAND HEADS. These stands
  (those with a head point ahead of the nose) are grouped by apron (the mapped apron that holds the stop position within
  APRON_STAND_M) and by heading (single linkage, HEAD_CLUSTER_DEG, round the compass). Of one group the head points are put in
  order along the row (across the mean heading) and each consecutive pair is joined by a segment, when the segment is at most
  LANE_JOIN_MAX_M long, lies on the apron and its corridor clears every aircraft envelope, every lead-in zone, the taxi zones
  and the buildings and water; a segment that does not clear is dropped, never routed round. The head points are the nodes of
  the lane and the stands' own road nodes. A lane that no mapped road or other lane joins is linked to the nearest other
  component by one `access` edge when a clear segment of at most LINK_MAX_M exists;
- `link` edges, Synthetic, the GAP-CLOSING rule (`_close_gaps`): the mapped roads of a real airport often fall into several
  components (a road mapped in pieces, a stretch missing across an apron), and a stand on a component that holds no depot is
  never served. After the access edges and lanes, every component that holds a stand node but is not the component serving the
  most stands is joined to that one (and to the components already joined to it) by a straight connector between the closest
  pair of nodes, at most LINK_GAP_MAX_M long, or by a two-segment dog-leg where the straight one is blocked. Minimum-spanning
  style: the fewest connectors (one a component), shortest first, the connector clear of every aircraft envelope before a
  shorter one that is not. A connector lies on the mapped apron or taxi pavement (where an apron is mapped), runs through no
  building or water, no runway, no lead-in zone, and does not run along a taxiway; where it crosses a taxi centre line it is
  cut and flagged `crossing`, where it passes under an aircraft's envelope the piece is flagged `place`, exactly as for the
  mapped roads. A component that cannot be joined stays apart; its stands are listed in `summary.gaps` with the reason.

`depots` (Synthetic unless a fuel store is mapped) are the places where idle vehicles park and trips start and end, each with
a parking footprint clear of every road corridor, aircraft envelope, lead-in zone, taxi zone, building and the other depots,
snapped to a road node of a component that serves at least one stand by a clear straight hop of at most DEPOT_SNAP_M, heading
along the road at that node. Bus: one beside the face of each terminal (the two nearest the network, within BUS_TERMINAL_M)
nearest the road network. Bowser: beside the road node nearest a mapped fuel store (`aeroway=fuel`, `man_made=storage_tank`
of fuel; Observed position) within FUEL_REACH_M, else the road node near the apron edge that is farthest from the stands.
Catering: the road node near the apron edge farthest from the terminals. A kind with no valid place is omitted and counted.

The block is computed over the whole extract, for every stand of it, whatever window holds the stand. Windows cut from clipped
extracts see different roads, and node numbers differ from one window to another: `merge_roads` joins their encoded blocks by
coordinate (see there). Everything is deterministic and independent of the order of the features. See `encode_roads` for the
encoded block.
"""

import json
import math
from collections import Counter, defaultdict

import numpy as np
from shapely import STRtree, union_all
from shapely.geometry import LineString, Point
from shapely.ops import nearest_points
from shapely.prepared import prep

from .airfield_objects import (
    FLANK_GAP_M,
    HEAD_GAP_M,
    HEAD_ROW_GAP_M,
    HEAD_ROWS,
    TAXI_MARGIN_M,
    VEHICLES,
    Index,
    _bearing,
    _rect,
)
from .airfield_stands import NOSE_WHEEL_FRACTION, WING_MARGIN_M, envelope, lead_zone

VERSION = 1
BASE_KINDS = ("mapped", "derived", "access")
LINK_KIND = 3
KINDS = (*BASE_KINDS, "link")           # `link` is published only when a gap-closing connector exists (the other tables stay as they were)
DEPOT_KINDS = ("bus", "bowser", "catering")
EDGE_COLUMNS = ("a", "b", "kind", "oneway", "crossing", "place")
STAND_COLUMNS = ("stand", "node")
DEPOT_COLUMNS = ("kind", "node", "lon", "lat", "heading")
LIGHT_CLASS = "A"                       # a stand of this class (light aircraft) is not served (as airfield_service.LIGHT_CLASS)
DIGITS = 7
HEADING_DIGITS = 1
TUG_LENGTH_M = 5.0                      # the length of a home slot row of the equipment area (airfield_service.TUG_FOOTPRINT_M)
CATERING_FOOTPRINT_M = (7.5, 2.5)       # a catering truck: length, width (not in the object layer)

ROAD_REACH_M = 120.0                    # a mapped road segment this near an apron (or the stands) is kept
AERODROME_MARGIN_M = 10.0               # a mapped aerodrome outline is grown by this for the roads inside it
ROAD_SPLIT_M = 25.0                     # a segment longer than this is cut into equal parts
DOUGLAS_PEUCKER_M = 1.0                 # the simplification of a mapped road between its junctions
CROSS_MIN_DEG = 25.0                    # a road that meets a taxi centre line at a smaller angle runs along the taxiway
CROSS_APPROACH_M = 3.0                  # the flagged crossing piece reaches this far beyond the taxi pavement
MIN_PIECE_M = 0.5                       # a piece of an edge shorter than this is not made
ROAD_HALF_WIDTH_M = 1.8                 # a vehicle corridor: half its width, with a margin
ROAD_CLEAR_M = 1.2                      # a parked vehicle keeps this far from a road centre line's corridor edge
ACCESS_MAX_M = 100.0                    # a stand's head point attaches to a road node at most this far
ACCESS_TRIES = 60                       # the nearest nodes tried for one stand
HEAD_LANE_M = 6.0                       # the head point lies this far beyond the equipment area ahead of the nose
FLANK_FRACTIONS = (0.25, 0.45, 0.65)      # the flank points lie this share of the aircraft's length behind the nose
HEAD_STEP_M = 3.0                       # where that point is not clear it is tried this much nearer the nose, down to HEAD_GAP_M
HEAD_CLUSTER_DEG = 20.0                 # stands whose headings differ by no more are one row
LANE_JOIN_MAX_M = 150.0                 # a derived lane segment between two head points is at most this long
LINK_MAX_M = 300.0                      # a lane component links to another road component across at most this
LINK_TRIES = 200
LINK_GAP_MAX_M = 150.0                  # a gap-closing connector is at most this long: LANE_JOIN_MAX_M, the longest head-to-head join the harness trusts
LINK_GAP_TRIES = 120                    # the nearest node pairs of two components tried for a straight connector
LINK_DOGLEG_PAIRS = 12                  # the nearest pairs tried for a dog-leg when no straight connector is clear
LINK_DOGLEG_OFFSETS_M = (10.0, 20.0, 40.0, 80.0)   # a dog-leg's corner lies this far to either side of the segment's middle
LINK_EDGE_TOL_M = 3.0                   # a mapped apron's drawn edge is this loose: a connector may leave the pavement by this much
APRON_STAND_M = 5.0                     # a stop position this near an apron belongs to it
APRON_EDGE_M = 25.0                     # a depot node "near the apron edge" is within this of the apron outline
DEPOT_SNAP_M = 45.0                     # a parking spot reaches its road node by a hop this long at most
DEPOT_SEP_M = 40.0                      # depots of different kinds are at least this far apart (by road node)
DEPOT_SEARCH_STEP_M, DEPOT_SEARCH_MAX_M = 2.0, 40.0   # rings of the search for a parking spot
BUS_TERMINAL_M = 150.0                  # a terminal this near the network gets a bus depot
BUS_DEPOTS_MAX = 2
FUEL_REACH_M = 500.0                    # a mapped fuel store this near a road node of the network is the bowser depot
ROADS_MAX_NODES = 1500                  # the block's node cap; the mapped edges nearest the served stands are kept
NODE_QUANTUM = 2                        # node positions are rounded to this many decimals of a metre
NODE_RESERVE = 64                  # nodes kept free for access, lanes and depots when the cap bites
MERGE_SNAP_M = 0.05                     # merging windows: nodes this near one another are one node (the windows' own roundings differ by ~2 cm)
MERGE_SPLIT_M = 0.10                    # merging windows: a node this near the inside of another edge splits that edge
MERGE_DEPOT_APART_M = 15.0              # merging windows: a depot of a kind the best window lacks is taken from another one at least this far
                                        # from every chosen depot (the longest depot vehicle is 12 m)
M_PER_DEG_LAT, M_PER_DEG_LON_EQ = 110574.0, 111320.0


def _quant(p):
    return (round(float(p[0]), NODE_QUANTUM), round(float(p[1]), NODE_QUANTUM))


def _dist(a, b):
    return math.hypot(a[0] - b[0], a[1] - b[1])


def _bearing_of(a, b):
    return _bearing((b[0] - a[0], b[1] - a[1]))


def _angle(a, b):
    """The angle in degrees between two compass bearings, 0 to 180."""
    d = abs(a - b) % 360.0
    return min(d, 360.0 - d)


def _corridor(p, q, half=ROAD_HALF_WIDTH_M):
    return LineString([p, q]).buffer(half, cap_style="flat")


class Zones:
    """Polygons with an owner: a lead-in zone or an aircraft envelope of one stand."""

    def __init__(self, items):
        items = [(o, g) for o, g in items if g is not None and not g.is_empty]
        self.owners = [o for o, _ in items]
        self.geoms = [g for _, g in items]
        self.tree = STRtree(self.geoms) if self.geoms else None

    def hits(self, shape, ignore=None):
        if self.tree is None:
            return False
        return any(self.owners[i] != ignore and self.geoms[i].intersects(shape) for i in self.tree.query(shape))


class Graph:
    """Undirected and one-way edges between nodes named by their rounded (x, y) in metres."""

    def __init__(self):
        self.edges = {}                         # (a, b) -> [kind, oneway, crossing, place]; a < b unless one-way

    def add(self, a, b, kind, oneway=0, crossing=0, place=0):
        if a == b:
            return
        for key in ((a, b), (b, a)):
            old = self.edges.pop(key, None)
            if old is not None:
                oneway = 1 if oneway and old[1] and key == (a, b) else 0
                kind, crossing, place = min(kind, old[0]), max(crossing, old[2]), max(place, old[3])
                break
        if not oneway and a > b:
            a, b = b, a
        self.edges[(a, b)] = [kind, oneway, crossing, place]

    def nodes(self):
        return sorted({n for e in self.edges for n in e})

    def components(self):
        """[sorted node list] of the connected components (one-way edges count both ways), sorted by their first node."""
        parent = {}

        def find(n):
            while parent.setdefault(n, n) != n:
                parent[n] = parent[parent[n]]
                n = parent[n]
            return n

        for a, b in self.edges:
            parent[find(a)] = find(b)
        groups = defaultdict(list)
        for n in list(parent):
            groups[find(n)].append(n)
        return sorted((sorted(g) for g in groups.values()), key=lambda g: g[0])

    def incident(self):
        out = defaultdict(list)
        for (a, b), e in sorted(self.edges.items()):
            out[a].append((b, a, b, e))
            out[b].append((a, a, b, e))
        return out


# ------------------------------------------------------------------------------------------------ the mapped roads


def _oneway(tags):
    """1: along the way, -1: against it, 0: both ways (the tag, else a roundabout is one-way)."""
    value = str(tags.get("oneway", "")).lower()
    if value in ("yes", "true", "1"):
        return 1
    if value in ("-1", "reverse"):
        return -1
    if value in ("no", "false", "0"):
        return 0
    return 1 if tags.get("junction") in ("roundabout", "circular") else 0


def _road_ways(features, wanted):
    """[(feature id, oneway, [points])]: the polylines of the road features, from every segment `wanted(segment, highway)`
    accepts, a run of kept segments being one polyline. Along the way's direction (reversed for `oneway=-1`)."""
    out = []
    for f in sorted(features, key=lambda f: f.id):
        if f.role != "service_road":
            continue
        parts = f.geometry.geoms if f.geometry.geom_type == "MultiLineString" else [f.geometry] if f.geometry.geom_type == "LineString" else []
        for number, part in enumerate(parts):
            points = []
            for c in part.coords:
                q = _quant(c)
                if not points or points[-1] != q:
                    points.append(q)
            if len(points) < 2:
                continue
            highway = f.tags.get("highway")
            run = []
            runs = []
            for p, q in zip(points, points[1:]):
                seg = LineString([p, q])
                if wanted(seg, highway):
                    run = run if run and run[-1] == p else [p]
                    run.append(q)
                elif run:
                    runs.append(run)
                    run = []
            if run:
                runs.append(run)
            way = _oneway(f.tags)
            for k, run in enumerate(runs):
                out.append((f"{f.id}.{number}.{k}", abs(way), run[::-1] if way < 0 else run))
    return out


def _hit_points(hit):
    if hit.is_empty:
        return []
    if hit.geom_type == "Point":
        return [(hit.x, hit.y)]
    if hit.geom_type == "LineString":
        return [hit.coords[0], hit.coords[-1]]
    return [p for g in hit.geoms for p in _hit_points(g)]


def _node_ways(ways):
    """[(a, b, oneway)]: the ways cut where they meet one another (at a vertex, at a T, where they cross) and simplified
    between those points and their ends."""
    segs = [(w, i, pts[i], pts[i + 1]) for w, (_, _, pts) in enumerate(ways) for i in range(len(pts) - 1)]
    lines = [LineString([p, q]) for _, _, p, q in segs]
    tree = STRtree(lines) if lines else None
    cuts = defaultdict(set)
    for i, line in enumerate(lines):
        for j in tree.query(line):
            if j <= i or segs[j][0] == segs[i][0]:
                continue
            for point in _hit_points(line.intersection(lines[j])):
                k = _quant(point)
                for s in (i, j):
                    if k not in (segs[s][2], segs[s][3]):
                        cuts[s].add(k)
    verts = [[] for _ in ways]
    for s, (w, _, p, q) in enumerate(segs):
        verts[w] += [p, *sorted(cuts[s], key=lambda c: (_dist(p, c), c))]
        last = q
        if s + 1 >= len(segs) or segs[s + 1][0] != w:
            verts[w].append(last)
    owners = defaultdict(set)
    for w, vs in enumerate(verts):
        vs[:] = [v for k, v in enumerate(vs) if k == 0 or v != vs[k - 1]]
        for v in vs:
            owners[v].add(w)
    edges = []
    for w, vs in enumerate(verts):
        pinned = [k in (0, len(vs) - 1) or len(owners[v]) > 1 for k, v in enumerate(vs)]
        out, start = [vs[0]], 0
        for i in range(1, len(vs)):
            if pinned[i]:
                run = vs[start:i + 1]
                if len(run) > 2:
                    short = [_quant(c) for c in LineString(run).simplify(DOUGLAS_PEUCKER_M, preserve_topology=False).coords]
                    run = short if len(short) >= 2 and (short[0] != short[-1] or len(short) >= 4) else run
                out += run[1:]
                start = i
        edges += [(a, b, ways[w][1]) for a, b in zip(out, out[1:]) if a != b]
    return edges


# ------------------------------------------------------------------------------------------------ the context


class _Context:
    """The geometry every step asks about: aircraft envelopes, lead-in zones, taxi zones, runways, buildings, aprons."""

    def __init__(self, stands, aprons, taxis, runways, terminals, taxi_zone, blocked):
        self.stands = sorted(stands, key=lambda s: s.id)
        self.served = [s for s in self.stands if s.cls != LIGHT_CLASS]
        self.envelopes = Zones((s.id, envelope(s)) for s in self.stands)
        self.leads = Zones((s.id, lead_zone(s)) for s in self.stands)
        self.taxi_zone = taxi_zone
        self.blocked = blocked
        self.aprons = [a for a in aprons if not a.is_empty]
        self.apron_union = union_all(self.aprons) if self.aprons else None
        self.apron_ok = self.apron_union.buffer(0.3) if self.apron_union is not None else None
        self.terminals = terminals
        self.taxi_cores = [(line.buffer(w / 2), line, w) for line, w in taxis if line.length > 0]
        self.taxi_tree = STRtree([c[0] for c in self.taxi_cores]) if self.taxi_cores else None
        self.runways = union_all([line.buffer(w / 2, cap_style="flat") for _, line, w, _ in runways]) if runways else None
        self.stand_zone = union_all([envelope(s) for s in self.served]) if self.served else None
        self._heads = {}
        self.flank = set()                          # the stands whose head points are beside the wingtip
        self._link_area = False

    @property
    def link_area(self):
        """Where a gap-closing connector may run: the mapped aprons and the taxi and runway pavement, grown by LINK_EDGE_TOL_M;
        None when no apron is mapped (then the pavement is not known and nothing is required)."""
        if self._link_area is False:
            if not self.aprons:
                self._link_area = None
            else:
                shapes = [*self.aprons, *(core.buffer(TAXI_MARGIN_M) for core, _, _ in self.taxi_cores)]
                if self.runways is not None:
                    shapes.append(self.runways)
                self._link_area = prep(union_all(shapes).buffer(LINK_EDGE_TOL_M))
        return self._link_area

    def heads(self, stand):
        """The head points of a stand, best first: on the stand axis, from `head_offset` back towards the nose in steps of
        HEAD_STEP_M (no nearer than HEAD_GAP_M beyond the nose), those where a vehicle's width is clear. Where none is (a
        building or a taxi lane lies ahead of the nose: a contact stand, a stand at the end of a taxi stub) the FLANK points
        instead: beside the wingtip, FLANK_FRACTIONS of the length behind the nose, left and right, clear of the neighbours'
        aircraft. Empty when none is clear."""
        if stand.id not in self._heads:
            size = stand.size
            nose = NOSE_WHEEL_FRACTION * size["length"]
            f, found = head_offset(stand), []
            while f >= nose + HEAD_GAP_M - 1e-9:
                p = _quant(stand.to_world(f, 0.0))
                if self.shape_reason(Point(p).buffer(ROAD_HALF_WIDTH_M), own=stand.id) is None and p not in found:
                    found.append(p)
                f -= HEAD_STEP_M
            if not found:
                side = size["span"] / 2 + WING_MARGIN_M + FLANK_GAP_M + ROAD_HALF_WIDTH_M
                for share in FLANK_FRACTIONS:
                    for sign in (1, -1):
                        p = _quant(stand.to_world(nose - share * size["length"], sign * side))
                        if self.shape_reason(Point(p).buffer(ROAD_HALF_WIDTH_M), own=stand.id) is None:
                            found.append(p)
                if found:
                    self.flank.add(stand.id)
            self._heads[stand.id] = found
        return self._heads[stand.id]

    def shape_reason(self, shape, own=None):
        """Why a vehicle may not occupy `shape`, or None."""
        if self.envelopes.hits(shape):
            return "in an aircraft's place"
        if self.leads.hits(shape, ignore=own):
            return "on a lead-in line"
        if self.taxi_zone.hits(shape):
            return "on a taxiway or runway"
        return self.blocked.hit(shape) if self.blocked else None

    def reason(self, p, q, own=None, on_apron=False):
        """Why a vehicle may not drive the straight segment p-q, or None."""
        reason = self.shape_reason(_corridor(p, q), own)
        if reason is None and on_apron and self.apron_ok is not None and not self.apron_ok.contains(LineString([p, q])):
            return "off the apron"
        return reason


def head_offset(stand):
    """How far ahead of the nose wheel stop the stand's head point lies: past the nose and the equipment area that holds the
    home slots (HEAD_GAP_M, then HEAD_ROWS rows of a tug), then HEAD_LANE_M."""
    return NOSE_WHEEL_FRACTION * stand.size["length"] + HEAD_GAP_M + HEAD_ROWS * (TUG_LENGTH_M + HEAD_ROW_GAP_M) + HEAD_LANE_M


def _screen(ctx, p, q):
    """The pieces of the straight mapped segment p-q a vehicle may drive: [(p, q, crossing)], or the reason it is dropped."""
    line = LineString([p, q])
    if ctx.runways is not None and ctx.runways.intersects(line):
        return "over a runway"
    spans = []
    if ctx.taxi_tree is not None:
        for i in sorted(ctx.taxi_tree.query(line)):
            core, centre, width = ctx.taxi_cores[i]
            if not core.intersects(line):
                continue
            if not line.crosses(centre):
                return "along a taxiway"
            here = _bearing_of(p, q)
            for point in _hit_points(line.intersection(centre)):
                s = centre.project(Point(point))
                a, b = centre.interpolate(max(0.0, s - 1.0)), centre.interpolate(min(centre.length, s + 1.0))
                theirs = _bearing_of((a.x, a.y), (b.x, b.y))
                if min(_angle(here, theirs), 180.0 - _angle(here, theirs)) < CROSS_MIN_DEG:
                    return "along a taxiway"
            zone = centre.buffer(width / 2 + TAXI_MARGIN_M + CROSS_APPROACH_M).intersection(line)
            for part in getattr(zone, "geoms", [zone]):
                if not part.is_empty and part.length > 0:
                    spans.append(sorted((line.project(Point(part.coords[0])), line.project(Point(part.coords[-1])))))
    if ctx.blocked:
        inner = LineString([p, q])
        if inner.length > 1.0:
            inner = LineString([inner.interpolate(0.3), inner.interpolate(inner.length - 0.3)])
        label = ctx.blocked.hit(inner)
        if label:
            return label
    total = line.length
    merged = []
    for lo, hi in sorted(spans):
        if merged and lo <= merged[-1][1] + MIN_PIECE_M:
            merged[-1][1] = max(merged[-1][1], hi)
        else:
            merged.append([max(0.0, lo), min(total, hi)])
    pieces, at = [], 0.0
    for lo, hi in merged:
        if lo - at >= MIN_PIECE_M:
            pieces.append((at, lo, 0))
        else:
            lo = at
        pieces.append((lo, hi, 1))
        at = hi
    if total - at >= MIN_PIECE_M or not pieces:
        pieces.append((at, total, 0))
    elif pieces:
        pieces[-1] = (pieces[-1][0], total, pieces[-1][2])
    out = []
    for lo, hi, crossing in pieces:
        if hi - lo < MIN_PIECE_M:
            continue
        a = p if lo <= 0.0 else _quant(line.interpolate(lo).coords[0])
        b = q if hi >= total else _quant(line.interpolate(hi).coords[0])
        out.append((a, b, crossing))
    return out


def _cut(p, q):
    """The points p, ..., q at equal steps of at most ROAD_SPLIT_M."""
    n = max(1, math.ceil(_dist(p, q) / ROAD_SPLIT_M - 1e-9))
    return [p] + [_quant((p[0] + (q[0] - p[0]) * k / n, p[1] + (q[1] - p[1]) * k / n)) for k in range(1, n)] + [q]


def _mapped_graph(ctx, features, notes):
    """The mapped road graph (kind 0): the road segments within ROAD_REACH_M of a served stand's envelope (an unclassified or
    residential one only where it meets the mapped aerodrome or apron, grown by AERODROME_MARGIN_M), cut where they meet, screened against runways, taxiways and buildings, long segments cut in equal parts."""
    graph = Graph()
    if ctx.stand_zone is None:
        return graph
    outlines = [f.geometry for f in features if f.role == "aerodrome" and f.geometry.geom_type in {"Polygon", "MultiPolygon"}]
    area = prep(union_all([*outlines, *ctx.aprons]).buffer(AERODROME_MARGIN_M)) if outlines or ctx.aprons else None
    reach = prep(ctx.stand_zone.buffer(ROAD_REACH_M))

    def wanted(seg, highway):
        if not reach.intersects(seg):
            return False
        return highway == "service" or (area is not None and area.intersects(seg))

    ways = _road_ways(features, wanted)
    notes["mappedWays"] = len(ways)
    dropped = Counter()
    for a, b, oneway in _node_ways(ways):
        pieces = _screen(ctx, a, b)
        if isinstance(pieces, str):
            dropped[pieces] += 1
            continue
        for p, q, crossing in pieces:
            points = [p, q] if crossing else _cut(p, q)
            for u, v in zip(points, points[1:]):
                graph.add(u, v, 0, oneway, crossing, int(ctx.envelopes.hits(LineString([u, v]))))
    notes["mappedDropped"] = dict(sorted(dropped.items()))
    return graph


def _cap(graph, heads, limit, notes):
    """Keep the edges nearest the stand head points while the node count stays within `limit`."""
    nodes = graph.nodes()
    if len(nodes) <= limit:
        return graph
    def near(edge):
        mid = ((edge[0][0] + edge[1][0]) / 2, (edge[0][1] + edge[1][1]) / 2)
        return round(min((_dist(mid, h) for h in heads), default=0.0), 3), edge

    ranked = sorted(graph.edges.items(), key=lambda kv: near(kv[0]))
    kept, seen = Graph(), set()
    for (a, b), (kind, oneway, crossing, place) in ranked:
        extra = {a, b} - seen
        if len(seen) + len(extra) > limit:
            continue
        seen |= extra
        kept.add(a, b, kind, oneway, crossing, place)
    notes["capped"] = dict(nodes=len(nodes), kept=len(kept.nodes()), edges=len(graph.edges), keptEdges=len(kept.edges), limit=limit)
    return kept


# ------------------------------------------------------------------------------------------------ access, lanes, links


def _access(ctx, stand, nodes):
    """(head point, road node) of the stand: the farthest of its head points with a node a clear straight segment joins it to
    (the nearest such node within ACCESS_MAX_M), or (None, reason)."""
    heads = ctx.heads(stand)
    if not heads:
        return None, "no clear head point"
    reasons = Counter()
    for head in heads:
        candidates = sorted((_dist(head, n), n) for n in nodes if _dist(head, n) <= ACCESS_MAX_M)[:ACCESS_TRIES]
        if head in nodes:
            return head, head
        for _, node in candidates:
            reason = ctx.reason(head, node, own=stand.id)
            if reason is None:
                return head, node
            reasons[reason] += 1
    if not reasons:
        return None, "no road node within reach"
    return None, f"no clear segment, mostly {reasons.most_common(1)[0][0]}"


def _apron_of(ctx, stand):
    stop = Point(stand.xy)
    return next((i for i, a in enumerate(ctx.aprons) if a.buffer(APRON_STAND_M).contains(stop)), None)


def _heading_rows(members):
    order = sorted(members, key=lambda s: (s.bearing, s.id))
    rows = [[order[0]]]
    for s in order[1:]:
        if _angle(s.bearing, rows[-1][-1].bearing) <= HEAD_CLUSTER_DEG:
            rows[-1].append(s)
        else:
            rows.append([s])
    if len(rows) > 1 and _angle(rows[0][0].bearing, rows[-1][-1].bearing) <= HEAD_CLUSTER_DEG:
        rows[0] = rows.pop() + rows[0]
    return rows


def _lanes(ctx, pending, graph, notes):
    """Join the head points of the stands in `pending` along each row of each apron; returns {stand id: head point} of the
    stands that a lane segment ends at."""
    groups = defaultdict(list)
    for s in pending:
        if ctx.heads(s) and s.id not in ctx.flank:
            groups[_apron_of(ctx, s)].append(s)
    dropped, lanes, segments = Counter(), 0, 0
    on_lane = {}
    for apron, members in sorted(groups.items(), key=lambda kv: (kv[0] is None, kv[0] or 0)):
        if apron is None and ctx.aprons:
            continue                                  # a stand off every mapped apron gets no lane
        for row in _heading_rows(members):
            ux = sum(s.direction[0] for s in row)
            uy = sum(s.direction[1] for s in row)
            norm = math.hypot(ux, uy) or 1.0
            ux, uy = ux / norm, uy / norm
            head = {s.id: ctx.heads(s)[0] for s in row}
            ordered = sorted(row, key=lambda s: (round(head[s.id][0] * -uy + head[s.id][1] * ux, 3), s.id))
            lanes += 1
            for a, b in zip(ordered, ordered[1:]):
                p, q = head[a.id], head[b.id]
                if p == q:
                    on_lane.update({a.id: p, b.id: q})
                    continue
                if _dist(p, q) > LANE_JOIN_MAX_M:
                    dropped["longer than the join limit"] += 1
                    continue
                reason = ctx.reason(p, q, on_apron=True)
                if reason:
                    dropped[reason] += 1
                    continue
                points = _cut(p, q)
                for u, v in zip(points, points[1:]):
                    graph.add(u, v, 1)
                segments += 1
                on_lane.update({a.id: p, b.id: q})
    notes["derived"] = dict(lanes=lanes, segments=segments, dropped=dict(sorted(dropped.items())))
    return on_lane


def _link(ctx, graph, notes):
    """Join each road component that holds a derived lane and no mapped road to the nearest other component by one access edge."""
    linked, tried = 0, set()
    while True:
        mapped = {n for (a, b), e in graph.edges.items() if e[0] == 0 for n in (a, b)}
        derived = {n for (a, b), e in graph.edges.items() if e[0] == 1 for n in (a, b)}
        comps = graph.components()
        lane_only = [c for c in comps if derived.intersection(c) and not mapped.intersection(c) and c[0] not in tried]
        if not lane_only:
            break
        comp = lane_only[0]
        tried.add(comp[0])
        inside = set(comp)
        others = [n for c in comps if c[0] != comp[0] for n in c]
        pairs = sorted((_dist(a, b), a, b) for a in comp for b in others if _dist(a, b) <= LINK_MAX_M)[:LINK_TRIES]
        for _, a, b in pairs:
            if b in inside or ctx.reason(a, b) is not None:
                continue
            graph.add(a, b, 2)
            linked += 1
            tried.discard(comp[0])
            break
    notes["linkedLanes"] = linked


def _leg(ctx, p, q):
    """The pieces [(a, b, crossing, place)] of the straight connector leg p-q, or the reason it is refused. The pieces are cut as the
    mapped roads are (at most ROAD_SPLIT_M, a crossing piece whole)."""
    line = LineString([p, q])
    if ctx.link_area is not None and not ctx.link_area.contains(line):
        return "off the apron"
    if ctx.leads.hits(_corridor(p, q)):
        return "on a lead-in line"
    pieces = _screen(ctx, p, q)
    if isinstance(pieces, str):
        return pieces
    if not pieces or pieces[0][0] != p or pieces[-1][1] != q or any(x[1] != y[0] for x, y in zip(pieces, pieces[1:])):
        return "broken by a tiny piece"
    out = []
    for a, b, crossing in pieces:
        points = [a, b] if crossing else _cut(a, b)
        for u, v in zip(points, points[1:]):
            out.append((u, v, crossing, int(ctx.envelopes.hits(LineString([u, v])))))
    return out


def _dogleg_corners(p, q):
    """The corners a dog-leg p-w-q is tried with, shortest first: the two right-angle corners and points to either side of the
    middle, within the length limit."""
    d = _dist(p, q)
    if d <= 0:
        return []
    mx, my = (p[0] + q[0]) / 2, (p[1] + q[1]) / 2
    nx, ny = -(q[1] - p[1]) / d, (q[0] - p[0]) / d
    found = {_quant((p[0], q[1])), _quant((q[0], p[1]))}
    for h in LINK_DOGLEG_OFFSETS_M:
        for side in (1, -1):
            found.add(_quant((mx + side * h * nx, my + side * h * ny)))
    found -= {p, q}
    return sorted((w for w in found if _dist(p, w) + _dist(w, q) <= LINK_GAP_MAX_M), key=lambda w: (round(_dist(p, w) + _dist(w, q), 3), w))


def _straight(ctx, p, q, reasons):
    """The straight connector p-q as (place, length, pieces), or None (the refusal is counted in `reasons`)."""
    pieces = _leg(ctx, p, q)
    if isinstance(pieces, str):
        reasons[pieces] += 1
        return None
    return (int(any(x[3] for x in pieces)), round(_dist(p, q), 3), pieces)


def _dogleg(ctx, p, q, reasons):
    """The shortest clear dog-leg p-w-q as (place, length, pieces), a connector clear of every envelope first; None when no
    corner of `_dogleg_corners` is clear."""
    best = None
    for w in _dogleg_corners(p, q):
        legs = []
        for u, v in ((p, w), (w, q)):
            leg = _leg(ctx, u, v)
            if isinstance(leg, str):
                reasons[leg] += 1
                break
            legs.append(leg)
        else:
            both = legs[0] + legs[1]
            key = (int(any(x[3] for x in both)), round(_dist(p, w) + _dist(w, q), 3))
            if best is None or key < best[:2]:
                best = (*key, both)
    return best


def _gap_candidate(ctx, graph, comp, target):
    """(best connector or None, nearest node distance, refusal reasons) of the component `comp` to the nodes `target`: the straight
    connectors of the LINK_GAP_TRIES nearest node pairs within LINK_GAP_MAX_M, then, when none is clear of every aircraft
    envelope, the dog-legs of the LINK_DOGLEG_PAIRS nearest pairs. A connector clear of every envelope wins over a shorter one
    that is not. The connector is (place, length, pieces) with its two nodes added: (place, length, pieces, a, b)."""
    anchors = {n for (a, b), e in graph.edges.items() if e[0] != 2 for n in (a, b)}
    mine = sorted(n for n in comp if n in anchors) or sorted(comp)
    theirs = sorted(n for n in target if n in anchors) or sorted(target)
    reasons = Counter()
    if not mine or not theirs:
        return None, math.inf, reasons
    a, b = np.array(mine, dtype=float), np.array(theirs, dtype=float)
    dist = np.hypot(a[:, None, 0] - b[None, :, 0], a[:, None, 1] - b[None, :, 1])
    nearest = float(dist.min())
    order = sorted(((round(float(dist[i, j]), 3), i, j) for i, j in zip(*np.nonzero(dist <= LINK_GAP_MAX_M))))
    best = None
    for d, i, j in order[:LINK_GAP_TRIES]:
        found = _straight(ctx, mine[i], theirs[j], reasons)
        if found and (best is None or found[:2] < best[:2]):
            best = (*found, mine[i], theirs[j])
        if best is not None and best[0] == 0:
            break
    if best is None or best[0]:
        for d, i, j in order[:LINK_DOGLEG_PAIRS]:
            found = _dogleg(ctx, mine[i], theirs[j], reasons)
            if found and found[1] <= LINK_GAP_MAX_M and (best is None or found[:2] < best[:2]):
                best = (*found, mine[i], theirs[j])
    return best, nearest, reasons


def _close_gaps(ctx, graph, stand_nodes, notes):
    """Join every road component that holds a stand node to the component that serves the most stands (the one the depots are
    placed in), by connectors of kind `link`: a minimum-spanning growth, each step adding the connector that is clear of the
    aircraft's places first, then the shortest, between any component still apart and the component grown so far. Nothing is
    recorded when there is no gap. `notes["gaps"]`: components before and after, the connectors and their length, and the
    stands left in a component that none could join, with the reason."""
    served = set(stand_nodes.values())
    comps = graph.components()
    holders = {c[0]: c for c in comps if served.intersection(c)}
    if len(holders) < 2:
        return
    main_key = min(holders, key=lambda k: (-len(served.intersection(holders[k])), k))
    main = holders.pop(main_key)
    pending = dict(holders)
    best, near, why = {}, {}, {}
    for key, comp in pending.items():
        best[key], near[key], why[key] = _gap_candidate(ctx, graph, comp, main)
    links, length, stranded = 0, 0.0, {}
    while pending:
        ready = [(best[k][:2], k) for k in pending if best[k] is not None]
        if not ready:
            break
        _, key = min(ready)
        place, total, pieces, p, q = best[key]
        fresh = {n for u, v, *_ in pieces for n in (u, v)} - set(graph.nodes())
        if len(graph.nodes()) + len(fresh) > ROADS_MAX_NODES:
            stranded[key] = (pending.pop(key), "node cap reached")
            continue
        for u, v, crossing, over in pieces:
            graph.add(u, v, LINK_KIND, 0, crossing, over)
        links += 1
        length += sum(_dist(u, v) for u, v, *_ in pieces)
        grown = set(pending.pop(key)) | {n for u, v, *_ in pieces for n in (u, v)}
        for k, comp in pending.items():                     # the nodes grown since are new targets of the others
            found, nearest, reasons = _gap_candidate(ctx, graph, comp, grown)
            if found and (best[k] is None or found[:2] < best[k][:2]):
                best[k] = found
            near[k] = min(near[k], nearest)
            why[k] += reasons
    for key, comp in pending.items():
        if near[key] > LINK_GAP_MAX_M:
            reason = "no road within link reach"
        elif why[key]:
            reason = f"no clear connector, mostly {why[key].most_common(1)[0][0]}"
        else:
            reason = "no clear connector"
        stranded[key] = (comp, reason)
    members = {}
    for key, (comp, reason) in sorted(stranded.items()):
        for sid, node in stand_nodes.items():
            if node in set(comp):
                members[sid] = reason
    notes["gaps"] = dict(before=len(comps), after=len(graph.components()), links=links, lengthM=round(length, 1),
                         stranded=dict(sorted(members.items())))


# ------------------------------------------------------------------------------------------------ depots


def _depot_spot(ctx, kind, centre, heading, taken, roads, nodes):
    """(x, y, footprint, node) of the first free place on rings round `centre`, or None. The footprint is clear of
    every aircraft envelope, lead-in zone, taxi zone, building, road corridor and earlier depot; the hop to the nearest road
    node of `nodes` is clear and at most DEPOT_SNAP_M."""
    length, width = CATERING_FOOTPRINT_M if kind == "catering" else VEHICLES[kind]
    for ring in range(int(DEPOT_SEARCH_MAX_M // DEPOT_SEARCH_STEP_M) + 1):
        radius = ring * DEPOT_SEARCH_STEP_M
        count = 1 if ring == 0 else max(8, int(2 * math.pi * radius / 4.0))
        for k in range(count):
            a = 2 * math.pi * k / count
            x, y = centre[0] + radius * math.cos(a), centre[1] + radius * math.sin(a)
            shape = _rect(x, y, heading, length, width)
            if ctx.envelopes.hits(shape) or ctx.leads.hits(shape) or ctx.taxi_zone.hits(shape) or taken.hits(shape) or roads.hits(shape):
                continue
            if ctx.blocked and ctx.blocked.hit(shape):
                continue
            near = sorted((_dist((x, y), n), n) for n in nodes if _dist((x, y), n) <= DEPOT_SNAP_M)[:12]
            for _, node in near:
                if ctx.reason((x, y), node) is None:
                    return x, y, shape, node
    return None


def _node_heading(graph_incident, node):
    """The bearing of the road at `node`: along the first incident edge, in the direction of travel for a one-way edge."""
    for other, a, b, e in graph_incident.get(node, ()):
        return _bearing_of(a, b) if e[1] else _bearing_of(node, other)
    return 0.0


def _depots(ctx, graph, features, stand_nodes, notes):
    """[dict(kind, node, x, y, heading, basis)] of the depots, in DEPOT_KINDS order."""
    incident = graph.incident()
    comps = graph.components()
    served_nodes = set(stand_nodes.values())
    best = min((c for c in comps if served_nodes.intersection(c)), key=lambda c: (-len(served_nodes.intersection(c)), c[0]), default=None)
    on_place = {n for (a, b), e in graph.edges.items() if e[3] for n in (a, b)}
    main = [n for n in best or [] if n not in on_place]   # the component that serves the most stands (all edges) holds every depot; no depot node is on a place edge
    omitted = {}
    if not main:
        for kind in DEPOT_KINDS:
            omitted[kind] = "no road reaches a served stand"
        notes["depotsOmitted"] = omitted
        return []
    roads = Index("on a road")
    roads.add(*(LineString([a, b]).buffer(ROAD_CLEAR_M + ROAD_HALF_WIDTH_M / 2) for (a, b) in graph.edges))
    taken = Index("another depot")
    out = []
    stops = [s.xy for s in ctx.served]

    def place(kind, centre, node_for_heading, basis, nodes=main):
        heading = round(_node_heading(incident, node_for_heading), HEADING_DIGITS)
        spot = _depot_spot(ctx, kind, centre, heading, taken, roads, nodes)
        if spot is None:
            return False
        x, y, shape, node = spot
        taken.add(shape)
        out.append(dict(kind=kind, node=node, x=x, y=y, heading=heading, basis=basis))
        return True

    # Bus: beside the face of the terminals nearest the network.
    network = [Point(n) for n in main]
    faces = []
    for terminal in ctx.terminals:
        boundary = terminal.boundary
        best = min(((boundary.distance(p), (p.x, p.y)) for p in network), default=None)
        if best and best[0] <= BUS_TERMINAL_M:
            near = nearest_points(boundary, Point(best[1]))[0]
            faces.append((round(best[0], 3), (near.x, near.y), best[1]))
    faces.sort()
    made = 0
    for _, face, node in faces:
        if made >= BUS_DEPOTS_MAX:
            break
        if place("bus", face, min(main, key=lambda n: (_dist(face, n), n)), "terminal face nearest the network"):
            made += 1
    if not made:
        omitted["bus"] = "no terminal within reach of the network" if not faces else "no free place beside a terminal face"
    # Bowser: a mapped fuel store, else the road node near the apron edge farthest from the stands.
    fuel = sorted((f for f in features if f.role == "fuel"), key=lambda f: f.id)
    stores = []
    for f in fuel:
        point = f.geometry.representative_point() if f.geometry.geom_type != "Point" else f.geometry
        node = min(main, key=lambda n: (_dist((point.x, point.y), n), n))
        stores.append((round(_dist((point.x, point.y), node), 3), f.id, node))
    stores = [s for s in sorted(stores) if s[0] <= FUEL_REACH_M]
    done = False
    for _, fid, node in stores[:3]:
        if place("bowser", node, node, f"mapped fuel store {fid}"):
            done = True
            break
    edge_nodes = main
    if ctx.apron_union is not None:
        outline = ctx.apron_union.boundary
        near_edge = [n for n in main if outline.distance(Point(n)) <= APRON_EDGE_M]
        edge_nodes = near_edge or main
    if not done:
        ranked = sorted(edge_nodes, key=lambda n: (-round(min((_dist(n, s) for s in stops), default=0.0), 3), n))
        for node in ranked[:25]:
            if place("bowser", node, node, "road node near the apron edge farthest from the stands" if edge_nodes is not main else "road node farthest from the stands"):
                done = True
                break
        if not done:
            omitted["bowser"] = "no free place beside a road node"
    # Catering: the road node near the apron edge farthest from the terminals.
    away = [t.centroid for t in ctx.terminals]
    centre = (sum(s[0] for s in stops) / len(stops), sum(s[1] for s in stops) / len(stops)) if stops else (0.0, 0.0)
    fixed = [d["node"] for d in out if d["kind"] == "bowser"]
    pool = [n for n in edge_nodes if all(_dist(n, f) >= DEPOT_SEP_M for f in fixed)] or edge_nodes

    def remote(n):
        return min((Point(n).distance(t) for t in ctx.terminals), default=_dist(n, centre))

    ranked = sorted(pool, key=lambda n: (-round(remote(n), 3), n))
    basis = "road node near the apron edge farthest from the terminals" if away else "road node near the apron edge farthest from the stands"
    for node in ranked[:25]:
        if place("catering", node, node, basis):
            break
    else:
        omitted["catering"] = "no free place beside a road node"
    notes["depotsOmitted"] = omitted
    return sorted(out, key=lambda d: (DEPOT_KINDS.index(d["kind"]), d["node"]))


# ------------------------------------------------------------------------------------------------ the builder


def airfield_roads(features, stands, aprons, taxis, runways, terminals, taxi_zone, blocked=None):
    """The road records of an airfield, in metres: dict(edges [(a, b, kind, oneway, crossing, place)], stands {stand id: node},
    depots [dict], notes {...}), or None when there is no road, no derived lane and no served stand reached. `aprons` are the
    mapped apron polygons, `taxis` [(centre line, width)] of the taxiways and taxilanes, `runways` the (id, line, width, tags)
    of `airfield_objects`, `terminals` polygons, `taxi_zone` the Index of pavement the vehicles keep off, `blocked` the
    buildings and water. The stands are all the stands of the extract."""
    ctx = _Context(stands, aprons, taxis, runways, terminals, taxi_zone, blocked)
    notes = {}
    graph = _mapped_graph(ctx, features, notes)
    mapped_edges = len(graph.edges)
    graph = _cap(graph, [h for s in ctx.served for h in ctx.heads(s)[:1]], max(0, ROADS_MAX_NODES - 2 * len(ctx.served) - NODE_RESERVE), notes)
    stand_nodes, reasons, pending = {}, {}, []
    mapped_nodes = set(graph.nodes())
    for s in ctx.served:                          # 1. the stands a mapped road reaches
        head, node = _access(ctx, s, mapped_nodes)
        if head is None:
            pending.append(s)
            reasons[s.id] = node
        else:
            graph.add(node, head, 2)
            stand_nodes[s.id] = head
    reached_by_map = len(stand_nodes)
    graph = _prune(graph, stand_nodes, notes)
    on_lane = _lanes(ctx, pending, graph, notes)  # 2. a lane along the heads of the others
    nodes_now = set(graph.nodes())
    for s in pending:
        if s.id in on_lane:
            stand_nodes[s.id] = on_lane[s.id]
            del reasons[s.id]
            continue
        head, node = _access(ctx, s, nodes_now)
        if head is None:
            reasons[s.id] = "not on a mapped apron" if ctx.aprons and _apron_of(ctx, s) is None and node.startswith("no road node") else node
            continue
        graph.add(node, head, 2)
        stand_nodes[s.id] = head
        del reasons[s.id]
    _link(ctx, graph, notes)
    _close_gaps(ctx, graph, stand_nodes, notes)
    if not graph.edges:
        return None
    depots = _depots(ctx, graph, features, stand_nodes, notes)
    rec_edges = [(a, b, *e) for (a, b), e in sorted(graph.edges.items())]
    notes.update(served=len(ctx.served), reachedByMap=reached_by_map, mappedEdges=mapped_edges,
                 atFlank=sum(1 for sid in stand_nodes if sid in ctx.flank))
    return dict(edges=rec_edges, stands=stand_nodes, unreached=reasons, depots=depots, notes=notes)


def _prune(graph, stand_nodes, notes):
    """Drop the mapped road components that no served stand attaches to: no vehicle could use them."""
    keep = set(stand_nodes.values())
    live = Graph()
    for comp in graph.components():
        if keep.intersection(comp):
            members = set(comp)
            for (a, b), e in graph.edges.items():
                if a in members:
                    live.add(a, b, *e)
    notes["pruned"] = len(graph.edges) - len(live.edges)
    return live


# ------------------------------------------------------------------------------------------------ the encoded block


def _reach(count, edges, depots, stands):
    """(components, reachable, reachableClear) of an encoded graph: `count` nodes, `edges` [a, b, kind, oneway, crossing, place]
    rows, `depots` rows led by the depot kind's index and the node, `stands` [stand, node] rows. The stands reached by each depot
    kind along the one-way edges, with every edge and without the `place` edges."""
    forward, clear = defaultdict(set), defaultdict(set)
    parent = list(range(count))

    def find(n):
        while parent[n] != n:
            parent[n] = parent[parent[n]]
            n = parent[n]
        return n

    for a, b, _, oneway, _, place in edges:
        forward[a].add(b)
        if not oneway:
            forward[b].add(a)
        if not place:
            clear[a].add(b)
            if not oneway:
                clear[b].add(a)
        parent[find(a)] = find(b)

    def reaching(graph_of):
        found = {}
        for kind, name in enumerate(DEPOT_KINDS):
            seen = {r[1] for r in depots if r[0] == kind}
            todo = sorted(seen)
            while todo:
                n = todo.pop()
                for m in graph_of[n]:
                    if m not in seen:
                        seen.add(m)
                        todo.append(m)
            found[name] = sum(1 for _, node in stands if node in seen)
        return found

    return len({find(n) for n in range(count)}), reaching(forward), reaching(clear)


def encode_roads(records, wgs84):
    """The `roads` block of the service table from `airfield_roads` records; `wgs84(x, y)` gives (lon, lat).

    {version, nodes [[lon, lat]], edges {columns [a, b, kind, oneway, crossing, place], rows}, stands {columns [stand, node], rows},
    depots {columns [kind, node, lon, lat, heading], rows}, kinds, depotKinds, summary}. `kinds` is `mapped, derived, access`, and
    `link` (appended, so no index shifts) only when a gap-closing connector exists. `a` and `b` index `nodes`, `kind` indexes
    `kinds` and `kind` of a depot `depotKinds`. A two-way edge has a < b; a one-way edge runs from a to b. Nodes are sorted by
    (lon, lat), edges by (a, b), stands by id, depots by kind and node. None when `records` is None."""
    if not records:
        return None

    def lonlat(x, y):
        lon, lat = wgs84(x, y)
        return round(lon, DIGITS), round(lat, DIGITS)

    used = {n for a, b, *_ in records["edges"] for n in (a, b)}
    position = {n: lonlat(*n) for n in used}
    unique = sorted(set(position.values()))
    index = {p: i for i, p in enumerate(unique)}
    of = {n: index[position[n]] for n in used}
    merged = {}
    for a, b, kind, oneway, crossing, place in records["edges"]:
        i, j = of[a], of[b]
        if i == j:
            continue
        key = (i, j) if oneway or i < j else (j, i)
        old = merged.get(key)
        if old is not None:
            kind, crossing, place = min(kind, old[0]), max(crossing, old[2]), max(place, old[3])
        merged[key] = (kind, oneway, crossing, place)
    edges = [[a, b, *e] for (a, b), e in sorted(merged.items())]
    length = Counter()
    for a, b, kind, *_ in records["edges"]:
        length[KINDS[kind]] += _dist(a, b)
    stands = [[sid, of[node]] for sid, node in sorted(records["stands"].items()) if node in of]
    depots = [[DEPOT_KINDS.index(d["kind"]), of[d["node"]], *lonlat(d["x"], d["y"]), d["heading"]] for d in records["depots"] if d["node"] in of]
    depots.sort(key=lambda r: (r[0], r[1], r[2], r[3]))
    notes = records["notes"]
    components, reach, reach_clear = _reach(len(unique), edges, depots, stands)
    place_edges = [e for e in records["edges"] if e[5]]
    by_kind = Counter(KINDS[e[2]] for e in edges)
    summary = dict(
        nodes=len(unique), edges=len(edges), byKind={k: by_kind[k] for k in KINDS if by_kind[k]},
        lengthM={k: round(length[k], 1) for k in KINDS if length[k]}, crossings=sum(e[4] for e in edges),
        components=components,
        stands=dict(served=notes["served"], withAccess=len(stands), byMappedRoad=notes["reachedByMap"], atFlank=notes["atFlank"],
                    unreached=dict(sorted(Counter(records["unreached"].values()).items()))),
        unreached=[[s, r] for s, r in sorted(records["unreached"].items())],
        reachable=reach, reachableClear=reach_clear,
        place=dict(edges=len(place_edges), lengthM=round(sum(_dist(e[0], e[1]) for e in place_edges), 1)),
        depots={name: dict(count=sum(1 for r in depots if r[0] == k),
                                            basis=sorted({d["basis"] for d in records["depots"] if d["kind"] == name}))
                                 for k, name in enumerate(DEPOT_KINDS) if any(r[0] == k for r in depots)},
        depotsOmitted=notes["depotsOmitted"], mapped=dict(ways=notes.get("mappedWays", 0), edgesBeforeCap=notes["mappedEdges"],
                                                         dropped=notes.get("mappedDropped", {}), pruned=notes.get("pruned", 0)),
        derived=notes.get("derived", dict(lanes=0, segments=0, dropped={})), linkedLanes=notes.get("linkedLanes", 0))
    if "capped" in notes:
        summary["capped"] = notes["capped"]
    if "gaps" in notes:                               # only where a component held stands and no depot: absent on a gap-free airfield
        gaps = notes["gaps"]
        summary["gaps"] = dict(componentsBefore=gaps["before"], componentsAfter=gaps["after"], links=gaps["links"],
                               lengthM=gaps["lengthM"], stranded=[[s, r] for s, r in sorted(gaps["stranded"].items())],
                               strandedByReason=dict(sorted(Counter(gaps["stranded"].values()).items())))
    kinds = list(KINDS if any(e[2] == LINK_KIND for e in edges) else BASE_KINDS)
    return dict(version=VERSION, kinds=kinds, depotKinds=list(DEPOT_KINDS), nodes=[list(p) for p in unique],
                edges=dict(columns=list(EDGE_COLUMNS), rows=edges), stands=dict(columns=list(STAND_COLUMNS), rows=stands),
                depots=dict(columns=list(DEPOT_COLUMNS), rows=depots), summary=summary)



# ------------------------------------------------------------------------------------------------ the merge of windows


def _metres(frame, lon, lat):
    lon0, lat0, scale = frame
    return (lon - lon0) * scale, (lat - lat0) * M_PER_DEG_LAT


def merge_roads(blocks, served=None):
    """One `roads` block from the encoded blocks of several windows of one airfield (tables of `encode_roads`). The union:

    - nodes are joined by position (windows round and project on their own: nodes within MERGE_SNAP_M are one; the smallest
      (lon, lat) of them names the node) and an edge is split at a node of another window that lies on it (within MERGE_SPLIT_M
      of its inside), so that roads cut at different places by different windows meet again. Collinear overlaps then become
      the same edge;
    - edges are one per endpoint pair: the lowest kind (`mapped` before `derived`, `access`, `link`), `crossing` and `place`
      the larger (a window that saw more of the aircraft or the taxiways flags what the others cannot). A one-way edge stays
      one-way only if every window that has the pair says so in the same direction;
    - a stand takes the access node most windows give it (then the smaller position); an `access` edge left as a dead end
      nobody uses is dropped;
    - depots: one window's set, the one whose depots reach the most stands in the merged graph (summed over the three kinds, then
      counted again without the `place` edges; then the more depots, then the smaller encoding); a kind it lacks comes from the next window that has it, when its parking place is at least
      MERGE_DEPOT_APART_M from every depot already chosen;
    - the summary is recomputed from the merged graph where the table allows (nodes, edges, lengths from the positions, crossings,
      components, stands with access and the reach of each depot kind, `place`, depots); what only a build knows (`mapped`,
      `derived`, `linkedLanes`, `capped` and the stand counts `byMappedRoad` and `atFlank`) is the largest value any window
      reports, and `summary.merged` says so.

    NO connector is added: the gap-closing rule (`_close_gaps`) needs the aircraft envelopes, lead-in zones, taxi zones,
    buildings and aprons that the table does not carry. Each window closes the gaps it sees; a gap that only the union
    shows stays open, and its stands are listed in `summary.gaps` (reason "not joined to a depot component"). When the union adds
    nothing to the first of the blocks (in order of their JSON), that block is returned unchanged. `served` is the set of served
    stand ids of the merged service table (default: the stands the blocks know). None when `blocks` is empty."""
    blocks = [b for b in blocks if b]
    keyed = sorted({json.dumps(b, sort_keys=True, separators=(",", ":")): b for b in blocks}.items())
    blocks = [b for _, b in keyed]
    if not blocks:
        return None
    first = blocks[0]
    for b in blocks:
        if b.get("version") != first.get("version") or b["edges"]["columns"] != first["edges"]["columns"] \
                or b["stands"]["columns"] != first["stands"]["columns"] or b["depots"]["columns"] != first["depots"]["columns"] \
                or b["depotKinds"] != first["depotKinds"]:
            raise ValueError("roads blocks of different versions cannot be merged")
    if len(blocks) == 1:
        return first
    # 1. Nodes by position.
    coords = sorted({tuple(n) for b in blocks for n in b["nodes"]})
    lat0 = (min(c[1] for c in coords) + max(c[1] for c in coords)) / 2
    frame = (min(c[0] for c in coords), lat0, M_PER_DEG_LON_EQ * math.cos(math.radians(lat0)))
    xy = {c: _metres(frame, *c) for c in coords}
    parent = {c: c for c in coords}

    def find(c):
        while parent[c] != c:
            parent[c] = parent[parent[c]]
            c = parent[c]
        return c

    cells = defaultdict(list)
    for c in coords:
        cells[(math.floor(xy[c][0] / MERGE_SNAP_M), math.floor(xy[c][1] / MERGE_SNAP_M))].append(c)
    for c in coords:
        cx, cy = (math.floor(xy[c][0] / MERGE_SNAP_M), math.floor(xy[c][1] / MERGE_SNAP_M))
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for o in cells.get((cx + dx, cy + dy), ()):
                    if o != c and math.hypot(xy[c][0] - xy[o][0], xy[c][1] - xy[o][1]) <= MERGE_SNAP_M:
                        ra, rb = find(c), find(o)
                        if ra != rb:
                            parent[max(ra, rb)] = min(ra, rb)
    rep = {c: find(c) for c in coords}
    # 2. Edges in terms of the joined nodes, split at the nodes that lie on them.
    raw = []                                        # (u, v, kind index, oneway, crossing, place)
    for b in blocks:
        position = [rep[tuple(n)] for n in b["nodes"]]
        for a, c, kind, oneway, crossing, place in b["edges"]["rows"]:
            u, v = position[a], position[c]
            if u != v:
                raw.append((u, v, KINDS.index(b["kinds"][kind]), oneway, crossing, place))
    points = sorted({n for e in raw for n in e[:2]})
    pxy = {n: xy[n] for n in points}
    tree = STRtree([Point(pxy[n]) for n in points]) if points else None
    pairs = {}
    for u, v, kind, oneway, crossing, place in raw:
        chain = [u, v]
        line = LineString([pxy[u], pxy[v]])
        on = []
        for i in tree.query(line, predicate="dwithin", distance=MERGE_SPLIT_M):
            n = points[int(i)]
            if n in (u, v) or math.hypot(pxy[n][0] - pxy[u][0], pxy[n][1] - pxy[u][1]) <= MERGE_SNAP_M \
                    or math.hypot(pxy[n][0] - pxy[v][0], pxy[n][1] - pxy[v][1]) <= MERGE_SNAP_M:
                continue
            on.append((round(line.project(Point(pxy[n])), 4), n))
        if on:
            chain = [u, *(n for _, n in sorted(on)), v]
        for x, y in zip(chain, chain[1:]):
            key = (x, y) if x < y else (y, x)
            slot = pairs.setdefault(key, dict(kind=kind, two=False, fwd=False, back=False, crossing=0, place=0))
            slot["kind"], slot["crossing"], slot["place"] = min(slot["kind"], kind), max(slot["crossing"], crossing), max(slot["place"], place)
            if not oneway:
                slot["two"] = True
            elif (x, y) == key:
                slot["fwd"] = True
            else:
                slot["back"] = True
    # 3. Stands: the node most windows give.
    votes = defaultdict(Counter)
    for b in blocks:
        position = [rep[tuple(n)] for n in b["nodes"]]
        for sid, node in b["stands"]["rows"]:
            votes[sid][position[node]] += 1
    stand_at = {sid: min(c, key=lambda n: (-c[n], n)) for sid, c in votes.items()}
    depot_sets = []
    for b in blocks:
        position = [rep[tuple(n)] for n in b["nodes"]]
        depot_sets.append([(row[0], position[row[1]], row[2], row[3], row[4]) for row in b["depots"]["rows"]])
    keep = set(stand_at.values()) | {d[1] for ds in depot_sets for d in ds}
    # Dead ends: an `access` edge to a node that nothing else uses.
    while True:
        degree = Counter(n for key in pairs for n in key)
        stub = [key for key, e in pairs.items() if e["kind"] == KINDS.index("access")
                and any(degree[n] == 1 and n not in keep for n in key)]
        if not stub:
            break
        for key in stub:
            del pairs[key]
    used = sorted({n for key in pairs for n in key})
    index = {n: i for i, n in enumerate(used)}
    edges = []
    for (x, y), e in sorted(pairs.items(), key=lambda kv: (index[kv[0][0]], index[kv[0][1]])):
        i, j = index[x], index[y]
        if e["two"] or (e["fwd"] and e["back"]):
            edges.append([i, j, e["kind"], 0, e["crossing"], e["place"]])
        elif e["fwd"]:
            edges.append([i, j, e["kind"], 1, e["crossing"], e["place"]])
        else:
            edges.append([j, i, e["kind"], 1, e["crossing"], e["place"]])
    edges.sort(key=lambda e: (e[0], e[1]))
    stands = [[sid, index[n]] for sid, n in sorted(stand_at.items()) if n in index]
    # 4. Depots: the best window's set, then the kinds it lacks.
    reach, clear = defaultdict(set), defaultdict(set)
    for a, c, _, oneway, _, place in edges:
        for graph_of in ((reach,) if place else (reach, clear)):
            graph_of[a].add(c)
            if not oneway:
                graph_of[c].add(a)

    def stands_from(nodes, graph_of):
        seen, todo = set(nodes), sorted(nodes)
        while todo:
            n = todo.pop()
            for m in graph_of[n] - seen:
                seen.add(m)
                todo.append(m)
        return sum(1 for _, node in stands if node in seen)

    scored = []
    for k, ds in enumerate(depot_sets):
        ds = [d for d in ds if d[1] in index]
        seeds = [{index[d[1]] for d in ds if d[0] == kind} for kind in range(len(DEPOT_KINDS))]
        scored.append((-sum(stands_from(x, reach) for x in seeds), -sum(stands_from(x, clear) for x in seeds), -len(ds),
                       json.dumps(sorted(ds), separators=(",", ":")), k, ds))
    scored.sort(key=lambda r: r[:4])
    chosen = list(scored[0][5]) if scored else []
    source = {d[0]: scored[0][4] for d in chosen}
    where = lambda d: _metres(frame, d[2], d[3])                      # noqa: E731
    for *_, k, ds in scored[1:]:
        for d in ds:
            if source.get(d[0], k) == k and all(math.dist(where(d), where(c)) >= MERGE_DEPOT_APART_M for c in chosen):
                chosen.append(d)
                source[d[0]] = k
    chosen.sort(key=lambda d: (d[0], index[d[1]], d[2], d[3]))
    depots = [[d[0], index[d[1]], d[2], d[3], d[4]] for d in chosen]
    out_nodes = [list(n) for n in used]
    kinds = list(KINDS if any(e[2] == LINK_KIND for e in edges) else BASE_KINDS)
    merged = dict(version=first["version"], kinds=kinds, depotKinds=list(first["depotKinds"]), nodes=out_nodes,
                  edges=dict(columns=list(first["edges"]["columns"]), rows=edges),
                  stands=dict(columns=list(first["stands"]["columns"]), rows=stands),
                  depots=dict(columns=list(first["depots"]["columns"]), rows=depots))
    for b in blocks:                                # the union adds nothing to this block: it stays as it was
        if all(b[k] == merged[k] for k in ("kinds", "nodes", "edges", "stands", "depots")):
            return b
    merged["summary"] = _merged_summary(blocks, merged, frame, served, source)
    return merged


def _merged_summary(blocks, merged, frame, served, source):
    """The summary of a merged block: recomputed from the merged graph where the table holds what it needs, else the largest value
    any window reports (`merged.diagnostics`)."""
    kinds, edges, stands, depots = merged["kinds"], merged["edges"]["rows"], merged["stands"]["rows"], merged["depots"]["rows"]
    metres = [_metres(frame, *n) for n in merged["nodes"]]
    length, place_length = Counter(), 0.0
    for a, b, kind, _, _, place in edges:
        d = math.dist(metres[a], metres[b])
        length[kinds[kind]] += d
        place_length += d if place else 0.0
    by_kind = Counter(kinds[e[2]] for e in edges)
    components, reach, reach_clear = _reach(len(metres), edges, depots, stands)
    summaries = [b.get("summary", {}) for b in blocks]
    with_access = {sid for sid, _ in stands}
    reasons = {}
    for sm in summaries:
        for sid, reason in sm.get("unreached", ()):
            reasons.setdefault(sid, reason)
    known = set(served or ()) | with_access | set(reasons)
    unreached = {sid: reasons.get(sid, "not reached in any window") for sid in sorted(known - with_access)}

    def largest(*path, default=0):
        values = []
        for sm in summaries:
            v = sm
            for key in path:
                v = v.get(key) if isinstance(v, dict) else None
            if isinstance(v, (int, float)):
                values.append(v)
        return max(values, default=default)

    def reasons_max(*path):
        out = {}
        for sm in summaries:
            v = sm
            for key in path:
                v = v.get(key) if isinstance(v, dict) else None
            for reason, n in (v or {}).items():
                out[reason] = max(out.get(reason, 0), n)
        return dict(sorted(out.items()))

    basis = {}
    for name_index, name in enumerate(merged["depotKinds"]):
        if any(r[0] == name_index for r in depots):
            sm = summaries[source[name_index]] if name_index in source else {}
            basis[name] = dict(count=sum(1 for r in depots if r[0] == name_index), basis=sorted((sm.get("depots", {}).get(name) or {}).get("basis", [])))
    omitted = {}
    for name_index, name in enumerate(merged["depotKinds"]):
        if not any(r[0] == name_index for r in depots):
            omitted[name] = min((sm.get("depotsOmitted", {}).get(name) for sm in summaries if sm.get("depotsOmitted", {}).get(name)),
                                default="no depot in any window")
    summary = dict(
        nodes=len(metres), edges=len(edges), byKind={k: by_kind[k] for k in KINDS if by_kind[k]},
        lengthM={k: round(length[k], 1) for k in KINDS if length[k]}, crossings=sum(e[4] for e in edges), components=components,
        stands=dict(served=len(known), withAccess=len(stands), byMappedRoad=largest("stands", "byMappedRoad"), atFlank=largest("stands", "atFlank"),
                    unreached=dict(sorted(Counter(unreached.values()).items()))),
        unreached=[[s, r] for s, r in unreached.items()],
        reachable=reach, reachableClear=reach_clear,
        place=dict(edges=sum(1 for e in edges if e[5]), lengthM=round(place_length, 1)),
        depots=basis, depotsOmitted=omitted,
        mapped=dict(ways=largest("mapped", "ways"), edgesBeforeCap=largest("mapped", "edgesBeforeCap"),
                    dropped=reasons_max("mapped", "dropped"), pruned=largest("mapped", "pruned")),
        derived=dict(lanes=largest("derived", "lanes"), segments=largest("derived", "segments"), dropped=reasons_max("derived", "dropped")),
        linkedLanes=largest("linkedLanes"))
    capped = [sm["capped"] for sm in summaries if sm.get("capped")]
    if capped:
        summary["capped"] = max(capped, key=lambda c: (c.get("nodes", 0), json.dumps(c, sort_keys=True)))
    # Stands in a component that no depot reaches (any kind, either way along the edges): nothing here can add a connector.
    parent = list(range(len(metres)))

    def find(n):
        while parent[n] != n:
            parent[n] = parent[parent[n]]
            n = parent[n]
        return n

    for a, b, *_ in edges:
        parent[find(a)] = find(b)
    held = {find(r[1]) for r in depots}
    stranded = {sid: "not joined to a depot component" for sid, node in stands if find(node) not in held}
    if stranded and depots:
        summary["gaps"] = dict(componentsAfter=components, stranded=[[s, r] for s, r in sorted(stranded.items())],
                               strandedByReason=dict(sorted(Counter(stranded.values()).items())))
    summary["merged"] = dict(windows=len(blocks), diagnostics="largest value any window reports")
    return summary
