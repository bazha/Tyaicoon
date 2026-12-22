# SPDX-License-Identifier: GPL-3.0-or-later
"""Estimated signal heads at the signal controls mapped in OpenStreetMap, for a city without a signal register.

OpenStreetMap maps where traffic is signal-controlled: a junction node, a stop line or a crossing. It does not map the
poles. This stage stands one head at the right-hand kerb of every approach that has to stop, and a pair at every
signalled crossing. The control is observed; the pole, its position and the direction it faces are estimates.
"""

import math
from collections import Counter, defaultdict

from shapely.geometry import LineString, Point
from shapely.strtree import STRtree

from .geo import METRES_PER_DEGREE_LAT, metres_per_degree_lon
from .geography_osm import ROADS, _tags, area_document
from .street_graph import direction_masks
from .street_space import street_properties
from .traffic_controls import point_feature

# A control this close to a junction belongs to it. The traffic network groups controllers over a similar distance.
JUNCTION_M = 35
# Two controls on one approach closer than this share one stop line, the first one a driver meets.
APPROACH_M = 25
KERB_M = 0.75
STOP_LINE_M = 1
CROSSING_SETBACK_M = 2.6
# A foot and a cycle crossing side by side share their poles.
SAME_CROSSING_M = 8
# Beside the 3.3 m wide zebra, on the side away from the vehicle head.
CROSSING_SIDE_M = 2.1
RAIL_HALF_M = 1.4
MOTORCAR = 4
PUBLIC_SERVICE = ("bus", "psv", "taxi", "trolleybus")


def is_signal(tags):
    return tags.get("highway") == "traffic_signals" or signalled_crossing(tags)


def signalled_crossing(tags):
    return tags.get("crossing") == "traffic_signals" or tags.get("crossing:signals") == "yes"


def vehicle_directions(tags):
    """Whether vehicles drive a way forward and backward. A street kept for buses and taxis has its signals too."""
    forward, backward = (bool(mask & MOTORCAR) for mask in direction_masks(tags))
    if not (forward or backward) and (
        tags["highway"] in {"busway", "bus_guideway"}
        or any(tags.get(mode) in {"yes", "designated", "official"} for mode in PUBLIC_SERVICE)
    ):
        oneway = next((tags[k] for k in ("oneway:bus", "oneway:psv", "oneway") if k in tags), "no")
        return oneway != "-1", oneway not in {"yes", "1", "true"}
    return forward, backward


def _grade(tags):
    return tags.get("layer", "0"), tags.get("tunnel", "no")


class Streets:
    """The roads of an extract as a graph of steps between neighbouring nodes, in local metres."""

    def __init__(self, ways, points, origin):
        self.origin, self.points = origin, points
        self.scale = metres_per_degree_lon(origin[1])
        self.xy = {}
        # node -> [(neighbour, tags, way, forward)] for every step out of the node along a road
        self.steps = defaultdict(list)
        self.bands, self.grades = [], []
        for way, tags, coords, refs in ways:
            line = [self.project(xy) for xy in coords]
            if tags.get("railway") == "tram":
                self.bands.append(LineString(line).buffer(RAIL_HALF_M))
                self.grades.append(_grade(tags))
            # A street and its tram track can share one way: the track is a band to keep clear of, the street a road.
            if tags.get("highway") not in ROADS or not any(vehicle_directions(tags)):
                continue
            self.xy.update(zip(refs, line))
            for a, b in zip(refs, refs[1:]):
                if a != b:
                    self.steps[a].append((b, tags, way, True))
                    self.steps[b].append((a, tags, way, False))
            # A little inside the edge, so that the way's own kerb is clear of it.
            self.bands.append(LineString(line).buffer(street_properties(tags)["width"] / 2 + 0.3))
            self.grades.append(_grade(tags))
        self.tree = STRtree(self.bands)

    def project(self, xy):
        return (xy[0] - self.origin[0]) * self.scale, (xy[1] - self.origin[1]) * METRES_PER_DEGREE_LAT

    def unproject(self, p):
        return self.origin[0] + p[0] / self.scale, self.origin[1] + p[1] / METRES_PER_DEGREE_LAT

    def streets(self, node):
        """Steps out of a node along streets. A driveway does not make a junction."""
        return [s for s in self.steps[node] if s[1]["highway"] != "service"]

    def through(self, node):
        """Steps out of a node along the road that passes it: a driveway counts only where no street does."""
        streets = self.streets(node)
        return streets if len({s[0] for s in streets}) > 1 else self.steps[node]

    def junction(self, node):
        return len({s[0] for s in self.streets(node)}) > 2

    def arrivals(self, node):
        """Steps back from the node along the roads on which traffic can arrive at it."""
        # A step out of the node along the way is driven against the way by arriving traffic.
        return [s for s in self.through(node) if vehicle_directions(s[1])[1 if s[3] else 0]]

    def governs(self, node, forward):
        """Whether the control at a node applies to traffic along (forward) or against its way."""
        tags = self.points[node]
        direction = tags.get("traffic_signals:direction") or tags.get("direction")
        return direction not in {"forward", "backward"} or (direction == "forward") == forward

    def stop_line(self, node):
        """A signal mapped on the one direction it governs is a stop line, also between two carriageways."""
        tags = self.points[node]
        if tags.get("highway") != "traffic_signals" or self.junction(node):
            return False
        directed = {tags.get("traffic_signals:direction"), tags.get("direction")} & {"forward", "backward"}
        return bool(directed) or len(self.arrivals(node)) == 1

    def walk(self, node, step, limit):
        """Follow a road from a node while it does not branch: yields (node, tags, forward, metres walked)."""
        walked = 0
        previous, (current, tags, _, forward) = node, step
        seen = {node}
        while current not in seen:
            walked += math.dist(self.xy[previous], self.xy[current])
            yield current, tags, forward, walked
            if walked >= limit or self.junction(current):
                return
            seen.add(current)
            onward = [s for s in self.streets(current) or self.steps[current] if s[0] != previous]
            if len(onward) != 1:
                return
            previous, (current, tags, _, forward) = current, onward[0]

    def controlled(self, junction, signals):
        """A junction is signal-controlled when it is mapped so itself or on at least two of its arms."""
        if junction in signals:
            return True
        arms = 0
        for step in self.streets(junction):
            arms += any(
                n in signals and d <= JUNCTION_M for n, _, _, d in self.walk(junction, step, JUNCTION_M)
            )
        return arms > 1

    def clear(self, p, tags):
        point = Point(p)
        return all(self.grades[i] != _grade(tags) for i in self.tree.query(point, predicate="within"))


def _stops_here(streets, node, step, signals):
    """Whether the traffic arriving over a step meets its stop line at this control, not earlier or never."""
    if not streets.junction(node) and not streets.governs(node, not step[3]):
        return False
    for upstream, _, forward, metres in streets.walk(node, step, JUNCTION_M):
        if metres > JUNCTION_M:
            break
        if streets.junction(upstream):
            # Traffic leaving a controlled junction, or between the two carriageways of one.
            return streets.stop_line(node) or not streets.controlled(upstream, signals)
        if upstream in signals and metres <= APPROACH_M and streets.governs(upstream, not forward):
            return False
    return True


def _back(streets, node, step, metres):
    """The point `metres` before the node on an approach, with the direction of travel there and the road's tags."""
    a, rest = streets.xy[node], metres
    b, tags, way = a, step[1], step[2]
    previous = node
    for current, t, _, _ in streets.walk(node, step, metres + 1):
        a, b, tags = streets.xy[previous], streets.xy[current], t
        length = math.dist(a, b)
        if length >= rest:
            break
        rest -= length
        previous = current
    length = math.dist(a, b)
    if not length:
        return None
    ux, uy = (a[0] - b[0]) / length, (a[1] - b[1]) / length
    rest = min(rest, length)
    return (a[0] - ux * rest, a[1] - uy * rest), (ux, uy), tags, way


def _vehicle_head(streets, node, step, crossing):
    if streets.junction(node):
        across = [street_properties(s[1])["width"] / 2 for s in streets.streets(node) if s[2] != step[2]]
        setback = max(across, default=3) + CROSSING_SETBACK_M
    else:
        setback = CROSSING_SETBACK_M if crossing else STOP_LINE_M
    # Beside a slip road or a tram track the kerb is taken; try a little further out, then further back.
    for back in (0, 2, 4):
        found = _back(streets, node, step, setback + back)
        if not found:
            return None
        (x, y), (ux, uy), tags, way = found
        for out in (0, 0.75, 1.5):
            lateral = street_properties(tags)["width"] / 2 + KERB_M + out
            p = x + uy * lateral, y - ux * lateral
            if streets.clear(p, tags):
                return p, math.degrees(math.atan2(-ux, -uy)) % 360, way
    return None


def _beside(streets, node, done):
    """Whether a crossing of the same road a few metres away already has its heads."""
    return any(
        n in done
        for step in streets.steps[node]
        for n, _, _, metres in streets.walk(node, step, SAME_CROSSING_M)
        if metres <= SAME_CROSSING_M
    )


def _crossing_heads(streets, node):
    """One head at each end of a signalled crossing, facing the people on the other side."""
    steps = streets.through(node)
    if len({s[0] for s in steps}) < 2:
        return
    widest = max(steps, key=lambda s: street_properties(s[1])["width"])
    ahead = next(s for s in steps if s[0] != widest[0])
    a, b = streets.xy[widest[0]], streets.xy[ahead[0]]
    length = math.dist(a, b)
    if not length:
        return
    ux, uy = (b[0] - a[0]) / length, (b[1] - a[1]) / length
    x, y = streets.xy[node]
    lateral = street_properties(widest[1])["width"] / 2 + KERB_M
    for side in (1, -1):
        p = (
            x + side * (uy * lateral + ux * CROSSING_SIDE_M),
            y + side * (-ux * lateral + uy * CROSSING_SIDE_M),
        )
        if streets.clear(p, widest[1]):
            yield side, p, math.degrees(math.atan2(-side * uy, side * ux)) % 360, widest[2]


def estimate_heads(ways, points, boundary):
    """Heads for the signal controls of an extract.

    `ways` are rows of (id, tags, coordinates, node ids) for roads and tram tracks, `points` maps node ids to tags.
    Returns the features and a report.
    """
    signals = {n for n, tags in points.items() if is_signal(tags)}
    box = boundary.bounds
    streets = Streets(ways, points, ((box[0] + box[2]) / 2, (box[1] + box[3]) / 2))
    features, report, walked = [], Counter(), set()

    def head(node, suffix, p, bearing, way, **properties):
        xy = streets.unproject(p)
        if not boundary.covers(Point(xy)):
            return
        features.append(
            point_feature(
                f"osm-node-{node}-{suffix}",
                [round(v, 7) for v in xy],
                "signal",
                osmId=node,
                bearing=round(bearing, 1) % 360,
                regulation=f"osm-node-{node}-regulation",
                source=f"https://www.openstreetmap.org/node/{node}",
                evidence="Estimated",
                appearance="Synthetic",
                directionBasis="Estimated from roadway",
                roadId=way,
                **properties,
            )
        )
        report[properties["purpose"].lower()] += 1

    for node in sorted(signals):
        if node not in streets.xy or not boundary.covers(Point(streets.unproject(streets.xy[node]))):
            continue
        report["controls"] += 1
        before = len(features)
        crossing = signalled_crossing(points[node])
        for step in sorted(streets.arrivals(node), key=lambda s: (s[2], s[0])):
            if not _stops_here(streets, node, step, signals):
                continue
            placed = _vehicle_head(streets, node, step, crossing)
            if placed is None:
                report["blocked"] += 1
                continue
            head(
                node,
                f"head-{step[2]}-{'backward' if step[3] else 'forward'}",
                *placed,
                purpose="Vehicle",
                position="Estimated at the right-hand kerb of a mapped signal-controlled approach",
            )
        if points[node].get("highway") == "crossing" and crossing and not _beside(streets, node, walked):
            walked.add(node)
            for side, *placed in _crossing_heads(streets, node):
                head(
                    node,
                    f"walk-{'right' if side > 0 else 'left'}",
                    *placed,
                    purpose="Pedestrian",
                    position="Estimated at the kerb beside a mapped signal-controlled crossing",
                )
        report["controlsWithoutHead"] += len(features) == before
    return features, dict(report, included=len(features))


def add_osm_signals(context, features, metrics):
    from shapely.geometry import box

    if context.config.get("traffic_controls_file"):
        raise ValueError(
            "Use either osm_signals or traffic_controls_file: a register already supplies the heads"
        )
    nodes, raw, _, mapped = area_document(context, include_points=True)
    ways = []
    for key, way in raw.items():
        tags = _tags(way)
        if (tags.get("highway") not in ROADS and tags.get("railway") != "tram") or tags.get("area") == "yes":
            continue
        refs = [node.get("ref") for node in way.findall("nd")]
        if len(refs) >= 2:
            ways.append((int(key), tags, [nodes[ref] for ref in refs], list(map(int, refs))))
    points = {int(key): tags for key, (_, tags) in mapped.items()}
    heads, report = estimate_heads(ways, points, box(*context.bbox))
    features.extend(heads)
    metrics["vectorCounts"] = dict(Counter(f["properties"]["kind"] for f in features))
    metrics["signalInventory"] = dict(basis="Estimated from OpenStreetMap signal controls", **report)
