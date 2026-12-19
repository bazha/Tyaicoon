# SPDX-License-Identifier: GPL-3.0-or-later
"""Airfield surfaces from OSM aeroway features, as land-cover parcels with crisp edges.

An area with `airfield` in its configuration adds, before any other mapped surface:

- runways: `aeroway=runway` centre lines buffered by their mapped `width` (flat ends), surface from `surface`;
- taxiways: `aeroway=taxiway` centre lines buffered by `width`, else `airfield.taxiway_width_m` (Estimated);
- aprons: `aeroway=apron` areas (ways or multipolygons), surface from `surface`, else `airfield.apron_cover`; an apron
  takes precedence over the taxilanes mapped across it, which keep only their yellow centre lines, but never over a
  runway, whose surface is observed while an apron's often is not (a relation may be drawn over the runway);
- markings, where `airfield.markings` is true: on each runway a dashed centre line, side stripes and threshold bars,
  on taxiways a centre line, sized from the ICAO Annex 14 standard (Derived), as their own small parcels.

The game draws land cover as a raster baked into the leaf ground, so the surfaces follow the terrain and add no
draw calls. Values come from the area's configuration and use a local metric frame.

    "airfield": {"taxiway_width_m": 18, "apron_cover": "concrete", "markings": true}
"""

from shapely import union_all
from shapely.geometry import LineString, Polygon, box
from shapely.ops import substring

from .geography_osm import _area_from_relation, _coordinates, _tags
from .osm_values import length_m

RUNWAY_COVER = {"asphalt": "asphalt", "concrete": "concrete", "paved": "asphalt"}
# Precedence in land-cover resolution, lower wins: paint over every surface, the runway over aprons drawn across it,
# aprons over the taxilanes mapped through them (taxiways outside aprons keep their own surface).
PRIORITY = {"marking": -3, "marking_yellow": -2, "runway": -1, "apron": 0, "taxiway": 1}


def _line(element, nodes, to_metric):
    try:
        coords = _coordinates(element, nodes)
    except KeyError:
        return None
    if not coords or len(coords) < 2:
        return None
    return LineString([to_metric(x, y) for x, y in coords])


def _dashes(line, dash, gap, width, start=0.0, end=None):
    end = line.length if end is None else end
    pieces, s = [], start
    while s + dash <= end:
        pieces.append(substring(line, s, s + dash).buffer(width / 2, cap_style="flat"))
        s += dash + gap
    return pieces


def _offset_stripe(line, offset, width, start, end):
    side = line.parallel_offset(offset, "left" if offset > 0 else "right")
    if side.is_empty or side.geom_type != "LineString":
        return []
    return [substring(side, start, min(end, side.length)).buffer(width / 2, cap_style="flat")]


def _threshold(line, width_m, at_start):
    """Threshold bars: 8 + 8 stripes of 1.8 m at 1.8 m spacing, 30 m long, 6 m in from the runway end (Annex 14)."""
    bars = []
    length = line.length
    s0, s1 = (6.0, 36.0) if at_start else (length - 36.0, length - 6.0)
    piece = substring(line, s0, s1)
    for k in range(8):
        for sign in (1, -1):
            off = sign * (3.0 + 1.8 * 2 * k + .9)
            if off * sign > width_m / 2 - 3:
                continue
            side = piece.parallel_offset(abs(off), "left" if sign > 0 else "right")
            if not side.is_empty and side.geom_type == "LineString":
                bars.append(side.buffer(.9, cap_style="flat"))
    return bars


def airfield_surfaces(context, document, to_metric):
    """[(feature id, properties, metric polygon, priority)] for the area's airfield; empty without `airfield`."""
    config = context.config.get("airfield")
    if not config:
        return []
    nodes, ways, relations = document
    out, runway_shapes, taxiway_lines = [], [], []
    for key, way in sorted(ways.items()):
        tags = _tags(way)
        kind = tags.get("aeroway")
        if kind not in ("runway", "taxiway", "apron"):
            continue
        url = f"https://www.openstreetmap.org/way/{key}"
        if kind == "apron":
            try:
                coords = _coordinates(way, nodes)
            except KeyError:
                continue
            if not coords or coords[0] != coords[-1] or len(coords) < 4:
                continue
            poly = Polygon([to_metric(x, y) for x, y in coords])
            cover = RUNWAY_COVER.get(tags.get("surface"), config.get("apron_cover", "concrete"))
            out.append((f"airfield-way-{key}", dict(cover=cover, materialStatus="Observed" if tags.get("surface") else "Estimated",
                        geometryStatus="Observed", sourceTag="aeroway=apron", sourceUrl=url), poly, PRIORITY["apron"]))
            continue
        line = _line(way, nodes, to_metric)
        if line is None:
            continue
        width = length_m(tags.get("width"))
        wstatus = "Observed"
        if not width:
            width = float(config.get("taxiway_width_m", 18) if kind == "taxiway" else config.get("runway_width_m", 45))
            wstatus = "Estimated"
        cap = "flat" if kind == "runway" else "round"
        poly = line.buffer(width / 2, cap_style=cap, join_style="round")
        cover = RUNWAY_COVER.get(tags.get("surface"), "asphalt")
        out.append((f"airfield-way-{key}", dict(cover=cover, materialStatus="Observed" if tags.get("surface") else "Estimated",
                    geometryStatus=f"Derived (centre line buffered by {width:g} m, width {wstatus})", sourceTag=f"aeroway={kind}",
                    sourceUrl=url), poly, PRIORITY[kind]))
        (runway_shapes if kind == "runway" else taxiway_lines).append((key, line, width))
    for key, relation in sorted(relations.items()):
        tags = _tags(relation)
        if tags.get("aeroway") != "apron" or tags.get("type") != "multipolygon":
            continue
        members = {m.get("ref") for m in relation.findall("member") if m.get("type") == "way"}
        rnodes, rways = nodes, ways
        if not members.issubset(ways):
            # Members outside the area's bounded extract: the whole relation, cached like land cover relations.
            from .geography_osm import OSM_API, _document
            path = context.fetch(f"osm-cover-relation-{key}.xml", f"{OSM_API}/relation/{key}/full")
            rnodes, rways, full = _document(path)
            relation = full[key]
        try:
            area = _area_from_relation(relation, rways, rnodes)
        except KeyError:
            area = None
        if area is None or area.is_empty:
            continue
        from shapely.ops import transform as _t
        poly = _t(lambda x, y, z=None: to_metric(x, y), area)
        cover = RUNWAY_COVER.get(tags.get("surface"), config.get("apron_cover", "concrete"))
        out.append((f"airfield-relation-{key}", dict(cover=cover, materialStatus="Observed" if tags.get("surface") else "Estimated",
                    geometryStatus="Observed", sourceTag="aeroway=apron", sourceUrl=f"https://www.openstreetmap.org/relation/{key}"),
                    poly, PRIORITY["apron"]))
    if config.get("markings"):
        status = "Derived (ICAO Annex 14 standard pattern on the mapped centre line)"
        for key, line, width in runway_shapes:
            white = _dashes(line, 30.0, 20.0, .9, start=60.0, end=line.length - 60.0)
            white += _offset_stripe(line, width / 2 - 1.0, .9, 0, line.length) + _offset_stripe(line, -(width / 2 - 1.0), .9, 0, line.length)
            white += _threshold(line, width, True) + _threshold(line, width, False)
            out.append((f"airfield-way-{key}-markings", dict(cover="marking", materialStatus=status, geometryStatus=status,
                        sourceTag="aeroway=runway", sourceUrl=f"https://www.openstreetmap.org/way/{key}"), union_all(white), PRIORITY["marking"]))
        yellow = [line.buffer(.3, cap_style="flat") for _, line, _ in taxiway_lines]
        if yellow:
            out.append(("airfield-taxiway-markings", dict(cover="marking_yellow", materialStatus=status, geometryStatus=status,
                        sourceTag="aeroway=taxiway", sourceUrl="https://www.openstreetmap.org/"), union_all(yellow), PRIORITY["marking_yellow"]))
    return out
