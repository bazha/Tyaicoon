# SPDX-License-Identifier: GPL-3.0-or-later
"""The mapped things on an airfield, read once into one shape for the stand paint and the airfield objects.

Both `airfield.py` (the paint of stand lead-in lines and numbers) and `airfield_objects.py` (control tower, jet
bridges, masts, fence and ground vehicles) need the same mapped features: stands, jet bridges, terminals, towers,
windsocks, masts, fences, aprons, taxilanes, fire stations and de-icing pads. This module reads them from either source
and gives a `Feature` each:

- `from_extract`: the OSM XML extract of an area (nodes, ways and multipolygon relations), as the area stages read it;
- `from_geojson`: OSM features `{"osm": "way/12", "tags": {...}, "geometry": GeoJSON}` of an inventory (the form
  `airports.find_airports` takes), so the same rules run on a whole region.

A city may add local evidence with `airfield.features_file` (see `read_supplement`): the features of that GeoJSON file are added
to those of the extract, and the extract features they `replaces` are left out, in both readers' consumers alike.

A feature has a stable `id` (`n12`, `w34`, `r5`), its tags and a shapely geometry in the caller's metric frame (x east,
y north). Nothing is read that is not an airfield role (`role_of`); the order is by id, so the input order never matters.
"""

import json
import re
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from shapely import transform, union_all
from shapely.geometry import LineString, Point, Polygon, box, shape
from shapely.ops import linemerge

from .geography_osm import _area_from_relation, _coordinates, _tags, area_extract_path, read_extract

# Tower types of OSM `tower:type`: the documented `airport_control` and the `aircraft_control` that airports.py reads.
TOWER_TYPES = {"airport_control", "aircraft_control"}
LIGHT_MAST_TYPES = {"lighting"}
FIRE_STATION_TAGS = (("emergency", "fire_station"), ("amenity", "fire_station"), ("aeroway", "fire_station"))
DEICING_TAGS = (("aeroway", "deicing_pad"), ("aeroway", "deicing"), ("apron", "deicing"))
# Roles of a mapped object, by the first rule that holds (`role_of`).
ROLES = ("aerodrome", "stand", "jet_bridge", "windsock", "tower", "mast", "fence", "fire_station", "deicing", "terminal", "apron",
         "taxilane", "gate", "runway", "taxiway")
# Roles read only by `from_extract`, after the roles above, for the apron service roads (airfield_roads.py): a road way and a
# fuel store. `role_of` does not give them, so the inventory (`from_geojson`) and every other reader are unchanged.
ROAD_HIGHWAYS = {"service", "unclassified", "residential"}
FUEL_CONTENT = {"kerosene", "jet_fuel", "aviation_fuel", "avgas", "fuel", "petrol", "diesel"}
# `aeroway` values drawn as areas when the way is closed; everything else closed is still a line (a fence ring).
AREA_AEROWAYS = {"aerodrome", "apron", "terminal", "hangar", "deicing_pad", "deicing", "fire_station", "tower", "control_tower"}


@dataclass(frozen=True)
class Feature:
    """One mapped object: id (`n12`, `w34`, `r5`), role (a member of ROLES), tags and its geometry in metres."""
    id: str
    role: str
    tags: dict
    geometry: object


def role_of(tags):
    """The airfield role of an OSM object's tags, or None. A tower can be `aeroway=tower|control_tower`, a
    `building=control_tower` or a `man_made=tower` of `tower:type=airport_control`; a light mast `man_made=mast` or
    `tower` of `tower:type=lighting`, or a street lamp with `lamp_mount=high_mast`."""
    aeroway = tags.get("aeroway", "")
    if aeroway == "aerodrome":
        return "aerodrome"
    if aeroway == "parking_position":
        return "stand"
    if aeroway == "jet_bridge":
        return "jet_bridge"
    if aeroway == "windsock":
        return "windsock"
    if aeroway in {"tower", "control_tower"} or tags.get("building") == "control_tower" or (
            tags.get("man_made") == "tower" and tags.get("tower:type") in TOWER_TYPES):
        return "tower"
    if (tags.get("man_made") in {"mast", "tower"} and tags.get("tower:type") in LIGHT_MAST_TYPES) or (
            tags.get("highway") == "street_lamp" and tags.get("lamp_mount") == "high_mast") or (
            tags.get("man_made") == "mast" and tags.get("lamp_mount") == "high_mast"):
        return "mast"
    if tags.get("barrier") == "fence":
        return "fence"
    if any(tags.get(k) == v for k, v in FIRE_STATION_TAGS):
        return "fire_station"
    if any(tags.get(k) == v for k, v in DEICING_TAGS):
        return "deicing"
    if aeroway == "terminal" or tags.get("building") == "terminal":
        return "terminal"
    if aeroway == "apron":
        return "apron"
    if aeroway == "taxilane":
        return "taxilane"
    if aeroway == "gate":
        return "gate"
    if aeroway in {"runway", "taxiway"}:
        return aeroway
    return None


def extra_role(tags):
    """`service_road` for a `highway=service|unclassified|residential` way, `fuel` for an `aeroway=fuel` object or a
    `man_made=storage_tank|tank` of fuel (`content` or `substance`), else None. Only `from_extract` asks."""
    if tags.get("highway") in ROAD_HIGHWAYS:
        return "service_road"
    if tags.get("aeroway") == "fuel" or (tags.get("man_made") in {"storage_tank", "tank"} and (
            tags.get("content") in FUEL_CONTENT or tags.get("substance") in FUEL_CONTENT)):
        return "fuel"
    return None


def _closed(coords):
    return len(coords) >= 4 and coords[0] == coords[-1]


def _areal(tags):
    return tags.get("aeroway") in AREA_AEROWAYS or tags.get("aeroway") == "parking_position" or bool(tags.get("building")) or tags.get("area") == "yes" or any(
        tags.get(k) == v for k, v in (*FIRE_STATION_TAGS, *DEICING_TAGS))


def from_extract(context, nodes, ways, relations, to_metric):
    """[Feature] of the area's OSM extract. `nodes` is {id: (lon, lat)}, `ways` {id: element}, `relations` {id: element}
    as `geography_osm._document` gives them; the extract is read again for the tags of the nodes, which the document
    does not keep. `to_metric(lon, lat)` gives metres."""
    out = []
    for node in read_extract(area_extract_path(context)).findall("node"):
        tags = _tags(node)
        role = (role_of(tags) or extra_role(tags)) if tags else None
        if role and role not in {"apron", "taxilane", "runway", "taxiway", "service_road"}:
            out.append(Feature(f"n{node.get('id')}", role, tags, Point(to_metric(float(node.get("lon")), float(node.get("lat"))))))
    for key, way in ways.items():
        tags = _tags(way)
        role = (role_of(tags) or extra_role(tags)) if tags else None
        if role is None:
            continue
        try:
            coords = _coordinates(way, nodes)
        except KeyError:
            continue
        points = [to_metric(x, y) for x, y in coords]
        if len(points) < 2:
            continue
        if _closed(coords) and (_areal(tags) or role == "fuel") and role != "fence":
            polygon = Polygon(points)
            if not polygon.is_valid:
                polygon = polygon.buffer(0)
            if polygon.is_empty or polygon.area <= 0 or polygon.geom_type not in {"Polygon", "MultiPolygon"}:
                continue
            out.append(Feature(f"w{key}", role, tags, polygon))
        else:
            line = LineString(points)
            if line.length > 0:
                out.append(Feature(f"w{key}", role, tags, line))
    for key, relation in relations.items():
        tags = _tags(relation)
        role = role_of(tags) if tags.get("type") == "multipolygon" else None
        if role is None:
            continue
        members = {m.get("ref") for m in relation.findall("member") if m.get("type") == "way"}
        if not members.issubset(ways):                   # the extract cuts the area: build it from the members present
            area = _partial_area(relation, ways, nodes, to_metric, context.bbox)
            if area is not None:
                out.append(Feature(f"r{key}", role, dict(tags, **{"x-partial": "members present, closed by their chords, clipped to the window"}), area))
            continue
        try:
            area = _area_from_relation(relation, ways, nodes)
        except KeyError:
            area = None
        if area is not None and not area.is_empty:
            out.append(Feature(f"r{key}", role, tags, _metric(area, to_metric)))
    supplement, replaced = read_supplement(context, to_metric)
    if supplement or replaced:
        taken = {f.id for f in out} - replaced
        clash = sorted(f.id for f in supplement if f.id in taken)
        if clash:
            raise ValueError(f"airfield.features_file: the id {clash[0]!r} is also an id of the extract")
        out = [f for f in out if f.id not in replaced] + supplement
    return sorted(out, key=lambda f: _order(f.id))


STATUS_WORDS = {"observed": "Observed", "derived": "Derived", "estimated": "Estimated", "synthetic": "Synthetic"}
REPLACED_ID = re.compile(r"^[nwr][0-9]+$")


def check_features_file(name):
    """The `airfield.features_file` value, or a ValueError: a relative path of a file beside the profile (no `..`)."""
    path = Path(name) if isinstance(name, str) and name else None
    if path is None or path.is_absolute() or ".." in path.parts or name != name.strip():
        raise ValueError(f"airfield.features_file must be a file name relative to the profile's folder, not {name!r}")
    return name


def read_supplement(context, to_metric):
    """([Feature], {replaced ids}) of the city's local airfield features, or ([], set()) without `airfield.features_file`.

    The file (a name relative to the profile's folder, read through `context.reference`, so that a stage which reads airfield
    features depends on its bytes) is a GeoJSON FeatureCollection. Each feature has `properties.id` (its own, unique id, any
    text, used as the feature's id), `properties.tags` (OpenStreetMap-style tags that give an airfield role, as `role_of`),
    optionally `properties.replaces` (a list of ids of the extract, `n12`, `w34`, `r5`, that this feature supersedes; an id the
    window's extract does not hold is ignored, since one file serves every window of an airport) and `properties.status`
    ({"position": "observed", ...}: observed, derived, estimated or synthetic). Everything else in the properties is
    commentary. The geometry is read by `from_geojson`; only the features that touch the window (`context.bbox`) are added, but
    what a feature replaces is left out of every window. A feature carries the tags `x-supplement` (the file name) and
    `x-status-<key>` (Observed, Derived, Estimated, Synthetic) next to its own; a jet bridge row takes the position status.
    A missing file, malformed JSON or feature, a duplicate id or an id that is also one of the extract is a ValueError."""
    config = context.config.get("airfield") or {}
    name = config.get("features_file")
    if name is None:
        return [], set()
    check_features_file(name)
    path = context.reference(name)
    try:
        with open(path, encoding="utf-8") as handle:
            document = json.load(handle)
    except FileNotFoundError:
        raise ValueError(f"airfield.features_file {name!r}: no such file ({path})") from None
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ValueError(f"airfield.features_file {name!r}: cannot be read as JSON: {error}") from None
    if not isinstance(document, dict) or document.get("type") != "FeatureCollection" or not isinstance(document.get("features"), list):
        raise ValueError(f"airfield.features_file {name!r}: expected a GeoJSON FeatureCollection with a `features` list")
    raw, ids, replaced = [], {}, set()
    for index, item in enumerate(document["features"]):
        where = f"airfield.features_file {name!r}, feature {index}"
        properties = item.get("properties") if isinstance(item, dict) else None
        if not isinstance(properties, dict) or not isinstance(properties.get("id"), str) or not properties["id"].strip():
            raise ValueError(f"{where}: `properties.id` must be a non-empty text")
        where = f"airfield.features_file {name!r}, feature {properties['id']!r}"
        if properties["id"] in ids:
            raise ValueError(f"{where}: the id is used twice")
        tags = properties.get("tags")
        if not isinstance(tags, dict) or not tags:
            raise ValueError(f"{where}: `properties.tags` must be an object of OpenStreetMap-style tags")
        tags = {str(k): str(v) for k, v in tags.items()}
        if role_of(tags) is None:
            raise ValueError(f"{where}: the tags give no airfield role (aeroway=jet_bridge, parking_position, ...)")
        if not isinstance(item.get("geometry"), dict):
            raise ValueError(f"{where}: a GeoJSON `geometry` is missing")
        replaces = properties.get("replaces", [])
        if not isinstance(replaces, list) or not all(isinstance(r, str) and REPLACED_ID.match(r) for r in replaces):
            raise ValueError(f"{where}: `replaces` must be a list of extract ids such as n12, w34 or r5")
        status = properties.get("status", {})
        if not isinstance(status, dict) or not all(isinstance(v, str) and v.lower() in STATUS_WORDS for v in status.values()):
            raise ValueError(f"{where}: `status` must map names to observed, derived, estimated or synthetic")
        tags["x-supplement"] = name
        tags.update({f"x-status-{k}": STATUS_WORDS[v.lower()] for k, v in sorted(status.items())})
        ids[properties["id"]] = index
        replaced.update(replaces)
        raw.append({"osm": f"way/{index}", "tags": tags, "geometry": item["geometry"]})
    features = []
    window = None
    bbox = getattr(context, "bbox", None)
    if bbox:
        (x0, y0), (x1, y1) = to_metric(bbox[0], bbox[1]), to_metric(bbox[2], bbox[3])
        window = box(min(x0, x1), min(y0, y1), max(x0, x1), max(y0, y1))
    by_index = {f"w{i}": pid for pid, i in ids.items()}
    read = {f.id: f for f in from_geojson(raw, to_metric)}
    for key, pid in sorted(by_index.items(), key=lambda kv: ids[kv[1]]):
        feature = read.get(key)
        if feature is None:
            raise ValueError(f"airfield.features_file {name!r}, feature {pid!r}: the geometry is empty or of an unusable type")
        if window is None or feature.geometry.intersects(window):
            features.append(Feature(pid, feature.role, feature.tags, feature.geometry))
    return features, replaced


def _partial_area(relation, ways, nodes, to_metric, bbox):
    """The outer rings of a multipolygon relation from the member ways that are in the extract, in metres and clipped to
    the window `bbox` (west, south, east, north): closed rings as they are, an open chain closed by the chord between its
    ends. None when nothing usable is present."""
    lines = []
    for member in relation.findall("member"):
        if member.get("type") != "way" or (member.get("role") or "outer") != "outer" or member.get("ref") not in ways:
            continue
        try:
            coords = _coordinates(ways[member.get("ref")], nodes)
        except KeyError:
            continue
        if len(coords) >= 2:
            lines.append(LineString([to_metric(x, y) for x, y in coords]))
    if not lines:
        return None
    pieces = []
    for merged in getattr(linemerge(lines), "geoms", [linemerge(lines)]):
        if len(merged.coords) >= 3:
            polygon = Polygon(merged.coords)
            polygon = polygon if polygon.is_valid else polygon.buffer(0)
            if polygon.geom_type in {"Polygon", "MultiPolygon"} and polygon.area > 0:
                pieces.append(polygon)
    if not pieces:
        return None
    (x0, y0), (x1, y1) = to_metric(bbox[0], bbox[1]), to_metric(bbox[2], bbox[3])
    area = union_all(pieces).intersection(box(min(x0, x1), min(y0, y1), max(x0, x1), max(y0, y1)))
    return area if not area.is_empty and area.geom_type in {"Polygon", "MultiPolygon"} else None


def _metric(geometry, to_metric):
    """The geometry (lon, lat) in metres: `to_metric(lon, lat)` is applied to each vertex."""
    return transform(geometry, lambda coords: np.array([to_metric(float(x), float(y)) for x, y in coords]))


def _order(identifier):
    kind, number = identifier[0], identifier[1:]
    return ({"n": 0, "w": 1, "r": 2}.get(kind, 3), int(number) if number.isdigit() else 0, number)


def from_geojson(features, to_metric):
    """[Feature] of OSM features `{"osm": "way/12", "tags": {...}, "geometry": GeoJSON (lon, lat)}`: the objects that
    have an airfield role. A feature whose geometry is empty or of an unknown type is skipped."""
    out = []
    for raw in features:
        tags = {str(k): str(v) for k, v in (raw.get("tags") or {}).items()}
        role = role_of(tags) if tags else None
        if role is None or not raw.get("geometry"):
            continue
        kind, _, number = str(raw["osm"]).partition("/")
        try:
            geometry = shape(raw["geometry"])
            if geometry.is_empty:
                continue
            geometry = _metric(geometry, to_metric)
            if geometry.geom_type in {"Polygon", "MultiPolygon"} and not geometry.is_valid:
                geometry = geometry.buffer(0)
        except Exception:    # noqa: BLE001 - an inventory of messy map data must not stop on one object
            continue
        if geometry.geom_type not in {"Point", "LineString", "MultiLineString", "Polygon", "MultiPolygon"} or geometry.is_empty:
            continue
        if role == "fence" and geometry.geom_type in {"Polygon", "MultiPolygon"}:
            geometry = geometry.boundary
        if role == "stand" and geometry.geom_type == "LineString" and len(geometry.coords) >= 4 and geometry.is_closed:
            ring = Polygon(geometry.coords)                  # a closed stand way is a stand drawn as an area
            ring = ring if ring.is_valid else ring.buffer(0)
            if ring.geom_type == "Polygon" and ring.area > 0:
                geometry = ring
        out.append(Feature(f"{kind[0]}{number}", role, tags, geometry))
    return sorted(out, key=lambda f: _order(f.id))


def mast_positions(context):
    """[(lon, lat)] of the mapped floodlight masts (`role_of` gives "mast") that are nodes of the area's extract."""
    out = []
    for node in read_extract(area_extract_path(context)).findall("node"):
        tags = _tags(node)
        if tags and role_of(tags) == "mast":
            out.append((float(node.get("lon")), float(node.get("lat"))))
    return out
