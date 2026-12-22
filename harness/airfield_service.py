# SPDX-License-Identifier: GPL-3.0-or-later
"""The stand service table: where ground equipment waits at each stand, and where a jet bridge meets the aircraft.

`airfield_objects.py` parks static vehicles at some of the stands, with no link to the aircraft that the game parks there
later. The game's turnaround layer works the other way round: when an aircraft occupies a stand, vehicles drive from a
waiting ("home") slot to the aircraft's doors and back before pushback, and a pushback tug attaches at the nose. The game
cannot know what is clear of taxiways, lead-in lines, paint, buildings and other stands; the harness does. This module
publishes that knowledge as an additive table, `service`, in the `airfield_objects` scene layer (docs/AIRPORTS.md,
docs/SCENES.md):

- one home slot for each of STAND_KINDS at EVERY stand of class B and above (not only the `equipment_share` subset): the
  place the vehicle waits OUTSIDE the aircraft's place. Only the "head" (the equipment area ahead of the nose) and "flank"
  (the strip beside the wingtip) zones of `airfield_objects._service_candidates` are used, never its "service" zone, which
  is the position beside the fuselage that the game drives to. The tug waits ahead of the nose, as near the stand axis as
  is free, else beside the wingtip. Mobile stairs are included at contact stands too: the game decides whether to use them.
- a slot clear of everything `_park_first` keeps clear of: taxiways and runways, every stand's lead-in zone, painted stand
  numbers, every stand's aircraft envelope, buildings and water, the corridor of every mapped jet bridge (BRIDGE_HALF_WIDTH_M
  and BRIDGE_CLEAR_M, counted under "other"), the apron where one is mapped, and the other home slots
  (a separate index: the static vehicles of `airfield_objects` are not consulted, so the table does not move when
  `equipment_share` does);
- for a contact stand (one a mapped jet bridge serves, by the same JET_REACH_M rule as the taxi network's `bridge` flag):
  the bridge's object row id, its rotunda and its cab (the stand end), the nearest cab when more than one is in reach;
- a slot with no free candidate is left out and counted by kind and reason bucket (`dropped`, `dropBuckets`); class A
  stands (light aircraft) get no record and are listed in `lightStands`.

Statuses: everything in the table is Synthetic (a rule invented the waiting places, deterministically, from the stand
geometry and the stand id) except the bridge points, which are the Observed mapped jet bridge, rotunda and cab as
`airfield_objects` derives them (Derived: which end is the rotunda). The table carries no status columns for this reason.

`stand` is the id of the stand exactly as `airfield_network.py` publishes it (`STAND_COLUMNS` `id`): both read
`airfield_stands.derive_stands`. A stand belongs to the window that contains its nose wheel stop; stands are placed in
id order over ALL stands of the extract, so a stand gets the same slots in every window that contains it, provided the windows
see the same features around the stand; windows built from clipped extracts may disagree about a stand, and `merge_service` then
takes each stand whole (rows, bridge record and drops) from one window. Rows are lon/lat rounded as `airfield_objects.encode` does. `heading` is the vehicle's front bearing in degrees clockwise from north. For
`baggage` the position is the tug's and `carts` follows behind it, as in the static rows.

Growth: one row per served stand and kind (five at most), one bridge record per contact stand: about 70 bytes a row, so
about 350 bytes a stand and well under 0.5 kB a stand of the city's airport apron.
"""

import json
import math
from collections import Counter

from shapely.geometry import LineString, Point

from .airfield_objects import (
    CART_GAP_M,
    FLANK_GAP_M,
    HEAD_COLUMN_GAP_M,
    HEAD_GAP_M,
    HEAD_ROW_GAP_M,
    HEAD_ROWS,
    JET_REACH_M,
    VEHICLES,
    Index,
    _bucket,
    _clear,
    _rect,
    _service_candidates,
)
from .airfield_stands import NOSE_WHEEL_FRACTION, WING_MARGIN_M

VERSION = 1
STAND_KINDS = ("stairs", "beltloader", "baggage", "gpu", "tug")
COLUMNS = ("stand", "kind", "lon", "lat", "heading", "carts")
BRIDGE_COLUMNS = ("stand", "object", "rotundaLon", "rotundaLat", "cabLon", "cabLat")
LIGHT_CLASS = "A"                                   # a stand of this class (light aircraft) gets no record
HOME_ZONES = ("head", "flank")                      # the zones of `_service_candidates` a home slot may take; never "service"
TUG_FOOTPRINT_M = (5.0, 2.4)                        # a pushback tractor: length along its front, width
TUG_COLUMNS = 4                                     # lateral places tried either side of the stand axis ahead of the nose
TUG_YAW_DEG = 180.0                                 # ahead of the nose the tug waits facing the aircraft (back along the stand heading)
TUG_YAW_STEP_DEG = 1.0                              # beside the wingtip the tug faces the nose wheel stop, to this step
BRIDGE_HALF_WIDTH_M, BRIDGE_CLEAR_M = 1.6, 1.0      # a jet bridge's corridor: a slot keeps this far from its centre line (half width + gap)
FLANK_STEP_M, FLANK_CLEAR_M = 2.0, 1.0              # beside the wingtip: spacing of the tried places, and their gap to the nose line
DIGITS = 7                                          # lon and lat, as airfield_objects.encode
HEADING_DIGITS = 1
ORDER = ("tug", "stairs", "beltloader", "baggage", "gpu")     # the tug claims the stand axis first


def _flank_yaw(f, l):
    """The yaw (degrees clockwise from the stand heading) at which a vehicle at (f, l) of the stand frame faces the nose wheel
    stop (0, 0): the stop lies (-f, -l) away, and the frame's l axis points left. Rounded to TUG_YAW_DEG steps of a degree."""
    yaw = math.degrees(math.atan2(l, -f))
    return round(yaw / TUG_YAW_STEP_DEG) * TUG_YAW_STEP_DEG % 360.0


def _tug_candidates(stand):
    """[(zone, f, l, yaw, length, width, carts)] for the pushback tug: ahead of the nose, the stand axis first and then the
    columns either side by distance from it, row by row; then the strip beside the wingtip nearest the nose. Ahead of the nose
    the tug faces back along the stand heading; beside the wingtip it faces the nose wheel stop (f = 0, l = 0) that it will
    drive to, so its yaw depends on the place."""
    length, width = TUG_FOOTPRINT_M
    size = stand.size
    nose = NOSE_WHEEL_FRACTION * size["length"]
    rows = [nose + HEAD_GAP_M + length / 2 + row * (length + HEAD_ROW_GAP_M) for row in range(HEAD_ROWS)]
    step = width + HEAD_COLUMN_GAP_M
    columns = [0.0] + [side * k * step for k in range(1, TUG_COLUMNS + 1) for side in (1, -1)]
    out = [("head", f, column, TUG_YAW_DEG, length, width, None) for column in columns for f in rows]
    edge = size["span"] / 2 + WING_MARGIN_M + FLANK_GAP_M + width / 2
    along = sorted((nose - length / 2 - FLANK_CLEAR_M - FLANK_STEP_M * k for k in range(int((size["length"] - length) // FLANK_STEP_M))),
                   key=lambda f: (abs(f - nose), -f))
    out += [("flank", f, side * edge, _flank_yaw(f, side * edge), length, width, None) for f in along for side in (1, -1)]
    return out


def candidates(stand, kind, contact):
    """The home candidates of `kind` at `stand`, in priority order: the head and flank zones of `_service_candidates` (the
    tug's own list for `tug`)."""
    if kind == "tug":
        return _tug_candidates(stand)
    return [c for c in _service_candidates(stand, kind, contact) if c[0] in HOME_ZONES]


def footprint(kind, x, y, heading, carts=None):
    """The rectangle a vehicle of the table occupies; (x, y, heading) as a row gives them. A baggage train's row is its
    tug's place and front, the carts follow behind it."""
    if kind == "baggage":
        tug, cart = VEHICLES["tug"], VEHICLES["cart"]
        length, width = tug[0] + carts * (cart[0] + CART_GAP_M), cart[1]
        b = math.radians(heading)
        shift = length / 2 - tug[0] / 2
        return _rect(x - math.sin(b) * shift, y - math.cos(b) * shift, heading, length, width)
    length, width = TUG_FOOTPRINT_M if kind == "tug" else VEHICLES[kind]
    return _rect(x, y, heading, length, width)


def _round_heading(bearing):
    return round(bearing % 360.0, HEADING_DIGITS)


def stand_service(stands, bridges, keep_out, apron_ok=None, blocked=None, inside=None):
    """The service records of `stands` ([Stand], metres). `bridges` is [(object id, rotunda point, cab point)] of every mapped
    jet bridge (not only those inside the window); `keep_out` [(reason, Index)] as `airfield_objects._park_first` takes
    them; `apron_ok` the apron the slots must stand on (None: anywhere); `blocked` the buildings and water. `inside(x, y)`
    says whether a stand belongs to the window (default: all); every stand is placed, whether the window holds it or not,
    so that the slots of one stand never depend on the window. Returns a dict (in metres, not rounded):
    `rows` [dict(stand, kind, x, y, heading, carts, zone, footprint)], `bridges` [dict(stand, object, rotunda, cab)],
    `dropped` [(stand, kind, bucket)] and `light` [stand ids]. Deterministic; the input order does not matter."""
    placed = Index("overlaps another home slot")
    corridors = Index("under a jet bridge")
    corridors.add(*(LineString([(r.x, r.y), (c.x, c.y)]).buffer(BRIDGE_HALF_WIDTH_M + BRIDGE_CLEAR_M, cap_style="flat") for _, r, c in bridges))
    keep_out = [*keep_out, ("under a jet bridge", corridors)]
    rows, found, dropped, light = [], [], [], []
    for stand in sorted(stands, key=lambda s: s.id):
        mine = inside is None or inside(*stand.xy)
        if stand.cls == LIGHT_CLASS:
            if mine:
                light.append(stand.id)
            continue
        near = min(((Point(stand.xy).distance(cab), bid, rotunda, cab) for bid, rotunda, cab in bridges), default=None)
        contact = near is not None and near[0] <= JET_REACH_M
        if contact and mine:
            found.append(dict(stand=stand.id, object=f"jetbridge-{near[1]}", rotunda=(near[2].x, near[2].y), cab=(near[3].x, near[3].y)))
        for kind in ORDER:
            reasons = Counter()
            slot = None
            for zone, f, l, yaw, length, width, carts in candidates(stand, kind, contact):
                x, y = stand.to_world(f, l)
                heading = stand.bearing + yaw
                shape = _rect(x, y, heading, length, width)
                reason = _clear(shape, keep_out, placed, apron_ok, blocked)
                if reason:
                    reasons[reason] += 1
                    continue
                placed.add(shape)
                px, py = x, y
                if kind == "baggage":              # the row is the tug's place; the carts follow behind it
                    b = math.radians(heading)
                    shift = length / 2 - VEHICLES["tug"][0] / 2
                    px, py = x + math.sin(b) * shift, y + math.cos(b) * shift
                slot = dict(stand=stand.id, kind=kind, x=px, y=py, heading=_round_heading(heading), carts=carts, zone=zone, footprint=shape)
                break
            if slot is not None:
                if mine:
                    rows.append(slot)
            elif mine:
                top = reasons.most_common(1)[0][0] if reasons else "no candidate"
                dropped.append((stand.id, kind, _bucket(top)))
    return dict(rows=rows, bridges=found, dropped=dropped, light=light)


# ------------------------------------------------------------------------------------------------ the encoded table


def _summary(rows, bridges, dropped, light):
    """The summary of encoded rows, from the rows alone, so that tables of overlapping windows merge exactly."""
    served = {r[0] for r in rows} | {d[0] for d in dropped}
    buckets = {}
    for _, kind, bucket in dropped:
        buckets.setdefault(kind, Counter())[bucket] += 1
    return dict(stands=len(served), light=len(light), lightStands=sorted(light), contact=len(bridges),
                byKind={k: n for k, n in sorted(Counter(STAND_KINDS[r[1]] for r in rows).items(), key=lambda kv: STAND_KINDS.index(kv[0]))},
                dropBuckets={k: dict(sorted(v.items())) for k, v in sorted(buckets.items())},
                dropped=[list(d) for d in sorted(dropped)])


def _table(rows, bridges, dropped, light, roads=None):
    table = dict(version=VERSION, kinds=list(STAND_KINDS), columns=list(COLUMNS), rows=rows,
                 bridges=dict(columns=list(BRIDGE_COLUMNS), rows=bridges), summary=_summary(rows, bridges, dropped, light))
    if roads:
        table["roads"] = roads                        # additive, after everything else: absent without roads (airfield_roads.py)
    return table


def encode_service(records, wgs84):
    """The `service` table of the scene layer from `stand_service` records; `wgs84(x, y)` gives (lon, lat)."""
    def lonlat(x, y):
        lon, lat = wgs84(x, y)
        return round(lon, DIGITS), round(lat, DIGITS)

    rows = []
    for r in sorted(records["rows"], key=lambda r: (r["stand"], STAND_KINDS.index(r["kind"]))):
        rows.append([r["stand"], STAND_KINDS.index(r["kind"]), *lonlat(r["x"], r["y"]), r["heading"], r["carts"]])
    bridges = [[b["stand"], b["object"], *lonlat(*b["rotunda"]), *lonlat(*b["cab"])] for b in sorted(records["bridges"], key=lambda b: b["stand"])]
    roads = None
    if records.get("roads"):
        from .airfield_roads import encode_roads

        roads = encode_roads(records["roads"], wgs84)
    return _table(rows, bridges, records["dropped"], records["light"], roads)


def _sortable(row):
    return [-1 if v is None else v for v in row]


def _merge_roads(tables):
    """The `roads` block of the merged table: the whole block of one table, the one with the most road edges, then the one whose
    compact JSON encoding sorts first. The nodes are numbered by position within each window's own block, so the blocks of
    two windows cannot be mixed edge by edge; the windows must see the same road features for the roads to be the same (a
    window that sees more of the road network wins). None when no table has roads."""
    blocks = [t["roads"] for t in tables if t.get("roads")]
    if not blocks:
        return None
    return min(blocks, key=lambda b: (-len(b["edges"]["rows"]), json.dumps(b, sort_keys=True, separators=(",", ":"))))


def merge_service(tables):
    """One `service` table from the tables of several windows of one airfield. Each STAND is taken whole from one table: all
    its rows, its bridge record and its drops. When the windows see the same features around a stand its tables agree and
    any would do; when clipped extracts disagree about it, mixing kinds from different windows could overlap slots or
    give a stand two layouts, so one table is chosen, independently of the order of `tables`: the one with the most rows
    for the stand, then the one whose rows for the stand sort first (then its drops and bridge record). A stand listed as
    light in one table and served in another is served (the served table saw more of it). The summary is recomputed from
    the result. None when there is no table."""
    tables = [t for t in tables if t]
    if not tables:
        return None
    first = tables[0]
    for t in tables:
        if t.get("version") != first.get("version") or t.get("kinds") != first.get("kinds") or t.get("columns") != first.get("columns"):
            raise ValueError("service tables of different versions cannot be merged")
    seen, light = {}, set()                              # stand -> [(key, rows, bridge, drops)] of the tables that served it
    for t in tables:
        mine = {}
        for row in t["rows"]:
            mine.setdefault(row[0], ([], [], []))[0].append(row)
        for row in t["bridges"]["rows"]:
            mine.setdefault(row[0], ([], [], []))[1].append(row)
        for drop in t["summary"].get("dropped", ()):
            mine.setdefault(drop[0], ([], [], []))[2].append(tuple(drop))
        for stand, (rows, bridge, drops) in mine.items():
            rows.sort(key=lambda r: r[1])
            drops.sort()
            key = (-len(rows), [_sortable(r) for r in rows], sorted(drops), [_sortable(b) for b in bridge])
            seen.setdefault(stand, []).append((key, rows, bridge, drops))
        light.update(t["summary"].get("lightStands", ()))
    rows, bridges, drops = [], [], []
    for stand in sorted(seen):
        _, stand_rows, stand_bridge, stand_drops = min(seen[stand], key=lambda c: c[0])
        rows += stand_rows
        bridges += stand_bridge[:1]
        drops += stand_drops
    return _table(rows, bridges, drops, light - set(seen), _merge_roads(tables))
