# SPDX-License-Identifier: GPL-3.0-or-later
"""Mapped car parks and their entrances: what an access road can lead to.

Reads the district's OSM extract and keeps three things:

- **lots**: `amenity=parking` or `building=parking` outlines, with footprint, storeys and capacity. A lot that crosses
  the district bounds stays whole, because its capacity belongs to the whole outline.
- **points**: `amenity=parking` nodes outside every lot. They have no area. A node inside a lot is the same car park
  mapped twice. Its capacity goes to the lot when the lot states none and it is clear which lot and which number are
  meant. Otherwise `report` lists it.
- **entrances**: `amenity=parking_entrance` nodes. The capacity may be mapped here and nowhere else, as for a garage
  under a building. An entrance can lead to a mapped lot, so its capacity must not be added to that of the lot.

Nothing is guessed: a missing or unreadable capacity stays absent, and `report` counts it.
"""

import re
from collections import defaultdict

from shapely import STRtree, transform
from shapely.geometry import Point, Polygon, box, mapping

from .buildings import _as_polygon, projection
from .geography_osm import _area_from_relation, _coordinates, _tags, area_extract_path, read_extract
from .osm_activity import condition

_COUNT = re.compile(r"[0-9]{1,5}")
_LEVELS = re.compile(r"[0-9]{1,2}")


def capacity(tags):
    """Spaces from a plain positive number. Words, ranges and lists ("yes", "20-30") give None."""
    value = tags.get("capacity", "").strip()
    return int(value) or None if _COUNT.fullmatch(value) else None


def _levels(tags):
    key = "building:levels:underground" if tags.get("parking") == "underground" else "building:levels"
    value = tags.get(key, "").strip()
    return int(value) or None if _LEVELS.fullmatch(value) else None


def _is_lot(tags):
    return (tags.get("amenity") == "parking" or tags.get("building") == "parking") and condition(tags) == "unknown"


def _record(kind, key, tags):
    url = f"https://www.openstreetmap.org/{kind}/{key}"
    record = dict(id=f"parking-osm-{kind}-{key}", source=url)
    # The mapped form (surface, underground, multi-storey, street_side, lane, ...).
    form = tags.get("parking")
    if form is None and tags.get("building") == "parking":
        form = "multi-storey"
    if form:
        record["form"] = form
    for name in ("name", "access"):
        if tags.get(name):
            record[name] = tags[name]
    if spaces := capacity(tags):
        record.update(capacity=spaces, capacity_status="Observed", capacity_source=url)
    elif tags.get("capacity"):
        record["capacity_tag"] = tags["capacity"]
    return record


def area_parking(context):
    """Car parks and entrances that touch the district, sorted by ID, with a report of what the map leaves open."""
    root = read_extract(area_extract_path(context))
    nodes = {n.get("id"): (float(n.get("lon")), float(n.get("lat"))) for n in root.findall("node")}
    ways = {w.get("id"): w for w in root.findall("way")}
    bounds = box(*context.bbox)
    metres = projection(context.bbox)[0]
    lots, shapes, used, incomplete = [], [], set(), []

    def add(kind, key, tags, geometry):
        polygon = _as_polygon(geometry)
        if polygon is None or not polygon.intersects(bounds):
            return
        record = _record(kind, key, tags)
        record["area_m2"] = round(transform(polygon, metres, interleaved=False).area, 1)
        if levels := _levels(tags):
            record["levels"] = levels
        record["geometry"] = mapping(polygon)
        lots.append(record)
        shapes.append(polygon)

    for relation in root.findall("relation"):
        tags = _tags(relation)
        if tags.get("type") != "multipolygon" or not _is_lot(tags):
            continue
        members = [m for m in relation.findall("member") if m.get("type") == "way"]
        used.update(m.get("ref") for m in members if m.get("role") != "inner")
        if any(m.get("ref") not in ways for m in members):
            incomplete.append(relation.get("id"))  # cut by the extract: its area would be wrong
            continue
        add("relation", relation.get("id"), tags, _area_from_relation(relation, ways, nodes))
    for key, way in ways.items():
        tags = _tags(way)
        if key in used or not _is_lot(tags):
            continue
        points = _coordinates(way, nodes)
        if len(points) >= 4 and points[0] == points[-1]:
            add("way", key, tags, Polygon(points))

    tree = STRtree(shapes)
    loose, entrances, unassigned = [], [], []
    inside = defaultdict(list)  # points with a capacity by the one lot around them
    for node in root.findall("node"):
        tags = _tags(node)
        entrance = tags.get("amenity") == "parking_entrance" and condition(tags) == "unknown"
        if not entrance and not _is_lot(tags):
            continue
        point = Point(nodes[node.get("id")])
        if not bounds.covers(point):
            continue
        record = dict(_record("node", node.get("id"), tags), geometry=mapping(point))
        around = [] if entrance else tree.query(point, predicate="intersects")
        if not len(around):
            (entrances if entrance else loose).append(record)
        elif "capacity" in record:
            open_lots = [i for i in around if "capacity" not in lots[i]]
            if len(around) == 1 and open_lots:
                inside[int(around[0])].append(record)
            elif open_lots:
                unassigned.append(record["id"])
    for i, records in inside.items():
        if len({r["capacity"] for r in records}) > 1:
            unassigned += [r["id"] for r in records]
            continue
        first = min(records, key=lambda r: r["id"])
        lots[i].pop("capacity_tag", None)
        lots[i].update({k: first[k] for k in ("capacity", "capacity_status", "capacity_source")})
    for records in (lots, loose, entrances):
        records.sort(key=lambda r: r["id"])
    everything = [*lots, *loose, *entrances]
    return dict(
        lots=lots,
        points=loose,
        entrances=entrances,
        report=dict(
            lots=len(lots),
            points=len(loose),
            entrances=len(entrances),
            with_capacity=sum("capacity" in r for r in everything),
            unreadable_capacity=[r["id"] for r in everything if "capacity_tag" in r],
            unassigned_capacity=sorted(unassigned),
            incomplete_relations=sorted(incomplete),
        ),
    )
