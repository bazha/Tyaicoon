# SPDX-License-Identifier: GPL-3.0-or-later
"""How many cars a minor road gets, from what it leads to (#45).

Connected `local-access` lanes form a **site**. Its **gates** are the nodes where it meets a street. Two driveways
that meet the same street node stay two sites: lanes join only at nodes no street touches. Mapped car parks
(harness/parking.py) and buildings belong to the site that serves them, and the first rule that applies gives the
arrivals of an average day:

1. `city`: the area profile states the number.
2. `parking-capacity`: mapped spaces × the daily turnover of the use.
3. `parking-area`: some spaces had to be estimated from the footprint of a car park.
4. `buildings`: floor area × the rate of the use. Reduced where no parking is mapped, and capped. A hotel is not
   reduced: its taxis and coaches stop at the door and need no car park. For the same reason a hotel with a small
   car park gets no fewer than its floor area gives.
5. `fallback`: nothing is known.

The day of a site follows the patterns of its uses: `hourly` gives the arrivals and departures of any hour of the week.
Both add up to the same number over a day, so the cars standing on a site follow from them.

An emergency access gets none. The rates and guesses live in access_demand.json. Each site lists the assumptions
behind its number, so a review can find every site that rests on one of them. The numbers are estimates of a typical
day, never an observation.
"""

import copy
import json
import math
import tempfile
from collections import Counter, defaultdict
from pathlib import Path

from shapely import STRtree, transform
from shapely.geometry import MultiPoint, Point, box, shape
from shapely.ops import unary_union

from .buildings import projection
from .context import ROOT
from .osm_activity import USE_FOR

DEFAULTS = ROOT / "harness/access_demand.json"
USES = ("housing", "work", "shop", "hotel", "school", "care", "public")
# Building use (osm_activity.USES) to demand use. Half of a mixed building is taken as homes, half as shops.
FOR_BUILDING = {
    "residential": {"housing": 1},
    "office": {"work": 1},
    "industrial": {"work": 1},
    "retail": {"shop": 1},
    "hotel": {"hotel": 1},
    "public": {"public": 1},
    "mixed": {"housing": 0.5, "shop": 0.5},
}
SCHOOLS = {"school", "kindergarten", "college", "university"}
CARE = {"hospital", "clinic"}
HOTELS = {"hotel", "hostel", "guest_house"}
# Building types the shared vocabulary (osm_activity.USES) leaves unknown.
PUBLIC_TYPES = set(
    "palace museum theatre cinema library monastery convent religious presbytery synagogue mosque temple shrine "
    "transportation train_station sports_hall sports_centre stadium hall pavilion fire_station".split()
)
NO_DESTINATION = set(
    "outbuilding farm_auxiliary allotment_house summer_house greenhouse garbage_shed hut barn stable silo container "
    "storage_tank elevator_housing toilets guardhouse gatehouse corridor bridge boat aviary belfry tower plinth "
    "ruins construction demolished parking".split()
)
DROP_OFF_USES = {"hotel"}  # guests arrive by car whether or not there is a car park
STREET_FORMS = {"street_side", "lane", "on_kerb", "half_on_kerb", "shoulder", "layby"}  # reached from the street itself
LOT_REACH_M = 15  # a car park from the lane that serves it, even with a street nearby
FAR_LOT_REACH_M = 40  # and as far as this where no street is as near
BUILDING_REACH_M = 40  # a building from the lane that serves it
NEIGHBOUR_REACH_M = 50  # buildings that lend their use to a car park whose own site has none
SAME_LOT_M = 10  # an entrance this close to a mapped lot leads to that lot
MIN_UNKNOWN_M2 = 30  # an unclassified building below this is a shed, not a destination


def _positive(value, where, zero=True):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) \
            or value < 0 or not zero and not value:
        raise ValueError(f"{where} must be a {'non-negative' if zero else 'positive'} number")
    return value


def _curve(values, where):
    if not isinstance(values, list) or len(values) != 24:
        raise ValueError(f"{where} needs 24 hourly values")
    total = sum(_positive(v, where) for v in values)
    if not total:
        raise ValueError(f"{where} must not be all zero")
    return [round(v * 100 / total, 4) for v in values]


def _read_patterns(patterns, changes):
    """The patterns with the city's replacements, each curve scaled to 100% and each week to an average of 1."""
    for use, change in changes.items():
        if use not in patterns or set(change) - {"arrivals", "departures", "weekend", "week", "basis"}:
            raise ValueError(f"access_sites.defaults.patterns.{use} is not a known use with known keys")
        if ("arrivals" in change) != ("departures" in change):
            raise ValueError(f"access_sites.defaults.patterns.{use} needs arrivals and departures together")
        if "arrivals" in change:
            patterns[use].pop("weekend", None)  # the generic weekend does not belong to the city's own days
        patterns[use].update({"basis": "City profile"} | change, status="City")
    for use, pattern in patterns.items():
        where = f"access_sites.defaults.patterns.{use}"
        for part, name in ((pattern, where), (pattern.get("weekend"), f"{where}.weekend")):
            if part is not None:
                for key in ("arrivals", "departures"):
                    part[key] = _curve(part.get(key), f"{name}.{key}")
        week = pattern["week"]
        if not isinstance(week, list) or len(week) != 3 or not sum(_positive(v, f"{where}.week") for v in week):
            raise ValueError(f"{where}.week needs the level of a working day, a Saturday and a Sunday")
        mean = (5 * week[0] + week[1] + week[2]) / 7
        pattern["week"] = [round(v / mean, 4) for v in week]


def hourly(site, model, weekday, hour):
    """Arrivals and departures of a site in one hour. `weekday` counts from Monday, 0, as the weekly city demand does."""
    arrivals = departures = 0.0
    for use, number in site["arrivalsByUse"].items():
        pattern = model["patterns"][use]
        curves = pattern.get("weekend", pattern) if weekday >= 5 else pattern
        level = number * pattern["week"][max(0, weekday - 4)] / 100
        arrivals += level * curves["arrivals"][hour]
        departures += level * curves["departures"][hour]
    return arrivals, departures


def load_defaults(settings):
    """The generic values with the city's replacements, which are marked as the city's own."""
    model = json.loads(DEFAULTS.read_text())
    changes = settings.get("defaults", {})
    if unknown := set(changes) - {"rates", "values", "patterns"}:
        raise ValueError(f"access_sites.defaults has unknown keys: {', '.join(sorted(unknown))}")
    for use, rate in changes.get("rates", {}).items():
        if use not in model["rates"] or set(rate) - {"perSpace", "per100M2", "basis"}:
            raise ValueError(f"access_sites.defaults.rates.{use} is not a known use with perSpace and per100M2")
        for key in {"perSpace", "per100M2"} & set(rate):
            _positive(rate[key], f"access_sites.defaults.rates.{use}.{key}")
        model["rates"][use].update({"basis": "City profile"} | rate, status="City")
    for key, value in changes.get("values", {}).items():
        if key not in model["values"]:
            raise ValueError(f"access_sites.defaults.values has an unknown key: {key}")
        _positive(value, f"access_sites.defaults.values.{key}", zero=key not in {"areaPerSpaceM2", "storeyM"})
        model["values"][key] = dict(value=value, status="City", basis="City profile")
    _read_patterns(model["patterns"], changes.get("patterns", {}))
    return model


def building_use(props, tags):
    """Weights by demand use, or None for an outbuilding. `unknown` is a building nothing describes."""
    kinds = {props.get("building_type"), tags.get("building:use"), tags.get("amenity")}
    if tags.get("tourism") in HOTELS:
        return {"hotel": 1}
    if kinds & SCHOOLS:
        return {"school": 1}
    if kinds & CARE:
        return {"care": 1}
    use = props.get("use")
    kind = props.get("building_type")
    if use == "service" or kind in NO_DESTINATION:
        return None
    if use not in FOR_BUILDING:
        use = "public" if kind in PUBLIC_TYPES else "office" if kind == "commercial" else USE_FOR.get(kind)
    if use in FOR_BUILDING:
        return FOR_BUILDING[use]
    for key, name in (("shop", "shop"), ("office", "work")):
        if tags.get(key) not in (None, "no", "vacant"):
            return {name: 1}
    return {"unknown": 1}


def street_ends(lanes, movements):
    """IDs of the street lanes that lead only into access roads and come only from there.

    The cars of such a street are those of the site behind it, so it belongs to the site. Without this rule a street
    sends its class's traffic into a dead end. A piece of road counts with both its directions, and a street behind
    another one counts too.
    """
    street = {"through", "local-through"}
    access = {l["id"] for l in lanes if l["trafficRole"] == "local-access" and not l.get("transit")}
    onward, incoming, pieces = defaultdict(set), defaultdict(set), defaultdict(list)
    roles = {l["id"]: l for l in lanes if l["trafficRole"] in street | {"local-access"} and not l.get("transit")}
    for m in movements:
        if m["from"] in roles and m["to"] in roles:
            onward[m["from"]].add(m["to"])
            incoming[m["to"]].add(m["from"])
    for l in roles.values():
        if l["trafficRole"] in street:
            pieces[l["way"], *sorted((l["from"], l["to"]))].append(l)
    ways = defaultdict(set)
    for l in roles.values():
        ways[l["way"], l["direction"], l["from"]].add(l["id"])
    found = set()

    def ends_at(piece, node):
        into, out = [l for l in piece if l["to"] == node], [l for l in piece if l["from"] == node]
        after = set().union(*(onward[l["id"]] for l in into)) if into else set()
        # A turn rule can send a lane into a driveway while its street goes on: that is no end.
        after |= set().union(*(ways[l["way"], l["direction"], node] for l in into)) if into else set()
        own = {l["id"] for l in piece}
        before = set().union(*(incoming[l["id"]] for l in out)) if out else set()
        return bool(after - own) and (after | before) - own <= access | found

    while True:
        new = {
            l["id"]
            for (_, a, b), piece in pieces.items()
            if a != b and piece[0]["id"] not in found and (ends_at(piece, a) or ends_at(piece, b))
            for l in piece
        }
        if not new:
            return found
        found |= new


def group_lanes(lanes):
    """Sites as (id, lanes, nodes, gates), in ID order."""
    access = [l for l in lanes if l["trafficRole"] == "local-access" and not l.get("transit")]
    street_nodes = {
        n
        for l in lanes
        if l["trafficRole"] in {"through", "local-through"} and not l.get("transit")
        for n in (l["from"], l["to"])
    }
    parent = {l["id"]: l["id"] for l in access}

    def find(key):
        while parent[key] != key:
            parent[key] = parent[parent[key]]
            key = parent[key]
        return key

    first, segments = {}, {}
    for l in access:
        # Both directions of one road are one piece, even where both its ends are gates.
        ends = tuple(sorted((l["from"], l["to"])))
        joins = [(segments, (l["way"], *ends))] + [(first, n) for n in ends if n not in street_nodes]
        for seen, key in joins:
            parent[find(l["id"])] = find(seen.setdefault(key, l["id"]))
    groups = defaultdict(list)
    for l in access:
        groups[find(l["id"])].append(l)
    sites = []
    for members in groups.values():
        way, a, b = min((l["way"], *sorted((l["from"], l["to"]))) for l in members)
        nodes = {n for l in members for n in (l["from"], l["to"])}
        sites.append((f"access-{way}-{a}-{b}", members, nodes, sorted(nodes & street_nodes)))
    return sorted(sites, key=lambda s: s[0])


class _Nearest:
    """The owner of the nearest line, with ties decided by the owner's ID."""

    def __init__(self, rows):
        self.owners = [owner for owner, _ in rows]
        self.shapes = [line for _, line in rows]
        self.tree = STRtree(self.shapes)

    def __call__(self, geometry, reach):
        found = self.tree.query_nearest(geometry, max_distance=reach)
        return min(((round(geometry.distance(self.shapes[i]), 3), self.owners[i]) for i in found), default=None)


def _storeys(props, storey_m):
    return props.get("floors") or max(1, round(props.get("height_m", storey_m) / storey_m))


def _shares(weights):
    total = sum(weights.values())
    return {use: weights[use] / total for use in USES if weights.get(use)} if total else {}


def compile_sites(bbox, lanes, buildings, parking, *, services=None, tags=None, settings=None):
    """Sites with their daily arrivals, and a report.

    `services` gives the mapped kind of service road by way, `tags` the OSM tags by building ID, `settings` the
    profile's access_sites object: `defaults`, and `sites` with {way, arrivals_per_day, source, uses?}.
    """
    services, tags, settings = services or {}, tags or {}, settings or {}
    if unknown := set(settings) - {"defaults", "sites"}:
        raise ValueError(f"access_sites has unknown keys: {', '.join(sorted(unknown))}")
    model = load_defaults(settings)
    rates, values = model["rates"], {k: v["value"] for k, v in model["values"].items()}
    project = projection(bbox)[0]

    def metric(geometry):
        return transform(shape(geometry), project, interleaved=False)

    groups = group_lanes(lanes)
    site_lines = [
        (site_id, metric(dict(type="LineString", coordinates=l["coordinates"])))
        for site_id, members, _, _ in groups
        for l in members
    ]
    street_lines = [
        ("", metric(dict(type="LineString", coordinates=l["coordinates"])))
        for l in lanes
        if l["trafficRole"] in {"through", "local-through"} and not l.get("transit")
    ]
    nearest_site, nearest_street = _Nearest(site_lines), _Nearest(street_lines)
    by_node = {n: site_id for site_id, _, nodes, gates in groups for n in nodes - set(gates)}

    # Car parks: the site whose lanes run furthest inside the outline, else the nearest one.
    parked, unserved = defaultdict(list), []
    lot_shapes = {lot["id"]: metric(lot["geometry"]) for lot in parking["lots"]}
    for record in [*parking["lots"], *parking["points"], *parking["entrances"]]:
        if record.get("form") in STREET_FORMS:
            continue
        geometry = lot_shapes.get(record["id"])
        inside = Counter()
        if geometry is not None:
            for i in nearest_site.tree.query(geometry, predicate="intersects"):
                inside[nearest_site.owners[i]] += geometry.intersection(nearest_site.shapes[i]).length
        else:
            geometry = metric(record["geometry"])
        node = record["id"].removeprefix("parking-osm-node-")
        owner = by_node.get(int(node)) if node.isdigit() else None
        if owner is None and inside:
            owner = min(inside, key=lambda s: (-round(inside[s], 3), s))
        if owner is None and (near := nearest_site(geometry, FAR_LOT_REACH_M)):
            street = nearest_street(geometry, FAR_LOT_REACH_M)
            if near[0] <= LOT_REACH_M or not street or near[0] < street[0]:
                owner = near[1]
        if owner is None:
            unserved.append(record["id"])
        else:
            parked[owner].append((record, geometry))

    # Buildings: the nearest road serves each one, and so does the nearest car park, which may lie between a shop and
    # its access road. Where a street is as near as both, the building is no destination of a site: a
    # drive begins on the street, so a front across from its mouth is equally far from the two.
    nearest_lot = _Nearest([(owner, g) for owner, rows in parked.items() for r, g in rows if "area_m2" in r])
    served = defaultdict(list)
    floors, floor_shapes = [], []
    for feature in buildings:
        props = feature["properties"]
        weights = building_use(props, tags.get(feature["id"], {}))
        footprint = metric(feature["geometry"])
        if weights is None or "unknown" in weights and footprint.area < MIN_UNKNOWN_M2:
            continue
        row = (weights, footprint.area * _storeys(props, values["storeyM"]))
        floors.append(row)
        floor_shapes.append(footprint)
        near = [nearest_site(footprint, BUILDING_REACH_M), nearest_lot(footprint, BUILDING_REACH_M)]
        site = min(filter(None, near), default=None)
        street = nearest_street(footprint, BUILDING_REACH_M)
        if site and (not street or site[0] < street[0]):
            served[site[1]].append(row)
    floor_tree = STRtree(floor_shapes)
    nearest_building = _Nearest(list(enumerate(floor_shapes)))

    stated = {}
    way_sites = defaultdict(set)
    for site_id, members, _, _ in groups:
        for l in members:
            way_sites[l["way"]].add(site_id)
    for row in settings.get("sites", []):
        found = way_sites.get(row.get("way"), set())
        if len(found) != 1:
            raise ValueError(f"access_sites.sites: way {row.get('way')} belongs to {len(found)} sites, expected one")
        if not row.get("source"):
            raise ValueError(f"access_sites.sites: way {row['way']} needs a source")
        _positive(row.get("arrivals_per_day"), f"access_sites.sites: arrivals_per_day of way {row['way']}")
        uses = row.get("uses", {})
        if set(uses) - set(USES):
            raise ValueError(f"access_sites.sites: way {row['way']} has an unknown use")
        for use, weight in uses.items():
            _positive(weight, f"access_sites.sites: uses.{use} of way {row['way']}")
        site_id = next(iter(found))
        if site_id in stated:
            raise ValueError(f"access_sites.sites: two entries describe the site of way {row['way']}")
        stated[site_id] = row

    def by_use(rows, assumptions):
        """Floor area by use. An undescribed building counts as homes, and says so."""
        area = Counter()
        for weights, floor in rows:
            for use, weight in weights.items():
                if use == "unknown":
                    use = "housing"
                    assumptions.add("unknown-building-as-housing")
                area[use] += floor * weight
        return area

    entrance_ids = {r["id"] for r in parking["entrances"]}

    def garage_spaces(doors, same_lot=False):
        """Spaces behind some entrances, and whether two of them were taken as doors of one garage.

        Entrances repeat the size of their garage, but two garages can also be equally large. The same number counts
        once only where the map says that it is one garage: the same name, the same lot or building, or doors side by
        side. Different names keep two garages apart.
        """
        groups = []
        for record, geometry in sorted(doors, key=lambda d: d[0]["id"]):
            if "capacity" not in record:
                continue
            over = nearest_building(geometry, SAME_LOT_M)
            for group in groups:
                if any(
                    record["capacity"] == other["capacity"]
                    and (
                        record["name"] == other["name"]
                        if record.get("name") and other.get("name")
                        else same_lot
                        or geometry.distance(place) <= SAME_LOT_M
                        or over is not None and other_over is not None and over[1] == other_over[1]
                    )
                    for other, place, other_over in group
                ):
                    group.append((record, geometry, over))
                    break
            else:
                groups.append([(record, geometry, over)])
        return sum(g[0][0]["capacity"] for g in groups), any(len(g) > 1 for g in groups)
    sites = []
    for site_id, members, _, gates in groups:
        ways = sorted({l["way"] for l in members})
        kinds = {services.get(w) for w in ways}
        assumptions = set()
        area = by_use(served[site_id], assumptions)
        spaces, guessed, unsized = 0, False, False
        lots = [(r, g) for r, g in parked[site_id] if r["id"] not in entrance_ids]
        doors_of, loose_doors = defaultdict(list), []
        for record, geometry in parked[site_id]:
            if record["id"] not in entrance_ids:
                continue
            near = min(((round(geometry.distance(g), 3), r["id"]) for r, g in lots), default=None)
            if near and near[0] <= SAME_LOT_M:
                doors_of[near[1]].append((record, geometry))
            else:
                loose_doors.append((record, geometry))
        for record, _ in lots:
            size, repeated = garage_spaces(doors_of[record["id"]], same_lot=True)
            if "capacity" in record:
                spaces += record["capacity"]  # its doors lead to it, and it states its own size
            elif size:
                spaces += size
                if repeated:
                    assumptions.add("repeated-entrance")
            elif "area_m2" in record:
                spaces += record["area_m2"] * record.get("levels", 1) / values["areaPerSpaceM2"]
                guessed = True
            else:
                unsized = True
        size, repeated = garage_spaces(loose_doors)
        spaces += size
        if repeated:
            assumptions.add("repeated-entrance")
        unsized = unsized or any("capacity" not in r for r, _ in loose_doors)
        if spaces and not area:
            # The building over a garage often stands on the street, so its site has none of its own.
            near = {
                int(i)
                for _, geometry in parked[site_id]
                for i in floor_tree.query(geometry, predicate="dwithin", distance=NEIGHBOUR_REACH_M)
            }
            if near:
                area = by_use([floors[i] for i in sorted(near)], assumptions)
                assumptions.add("use-of-neighbours")
        uses = _shares(area)
        if not uses and "drive-through" in kinds:
            uses = {"shop": 1.0}
        capped, by = False, {}
        if row := stated.get(site_id):
            rule, status, arrivals = "city", "City", row["arrivals_per_day"]
            uses = _shares(row.get("uses", {})) or uses
            assumptions = set()
        elif kinds == {"emergency_access"}:
            rule, status, arrivals, uses, assumptions = "emergency", "Derived", 0, {}, set()
        elif spaces:
            if not uses:
                uses = {"public": 1.0}
                assumptions.add("unknown-use-as-public")
            rule, status = ("parking-area", "Estimated") if guessed else ("parking-capacity", "Derived")
            by = {use: spaces * share * rates[use]["perSpace"] for use, share in uses.items()}
            if "use-of-neighbours" not in assumptions:
                for use in DROP_OFF_USES & set(uses) & set(area):
                    at_the_door = area[use] / 100 * rates[use]["per100M2"]
                    if at_the_door > by[use]:
                        by[use] = at_the_door
                        assumptions.add("drop-off-by-floor-area")
            arrivals = sum(by.values())
            if guessed:
                assumptions.add("areaPerSpaceM2")
            if assumptions and status == "Derived":
                status = "Estimated"
        elif area:
            rule, status = "buildings", "Estimated"
            by = {use: m2 / 100 * rates[use]["per100M2"] for use, m2 in area.items()}
            if not unsized and set(area) - DROP_OFF_USES:
                by = {use: n if use in DROP_OFF_USES else n * values["noParkingFactor"] for use, n in by.items()}
                assumptions.add("noParkingFactor")
            arrivals = sum(by.values())
            if arrivals > values["buildingsCapPerDay"]:
                arrivals, capped = values["buildingsCapPerDay"], True
                assumptions.add("buildingsCapPerDay")
        else:
            rule, status, arrivals = "fallback", "Synthetic", values["fallbackPerDay"]
            assumptions = {"fallbackPerDay"}
        # What each use brings, for its hours. A site nobody describes gets the daytime visits of `public`.
        by = by or {use: share * arrivals for use, share in (uses or {"public": 1}).items()}
        scale = arrivals / (sum(by.values()) or 1)
        site = dict(
            id=site_id,
            ways=ways,
            gates=gates,
            rule=rule,
            status=status,
            arrivalsPerDay=round(arrivals, 1),
            uses={use: round(share, 3) for use, share in uses.items()},
            arrivalsByUse={use: round(by[use] * scale, 2) for use in USES if by.get(use)},
            assumptions=sorted(assumptions),
        )
        if spaces:
            site["spaces"] = round(spaces)
        if area and "use-of-neighbours" not in assumptions:
            site["floorAreaM2"] = round(sum(area.values()))
        if capped:
            site["capped"] = True
        if row:
            site["source"] = row["source"]
        sites.append(site)
    return dict(
        version=1,
        sites=sites,
        defaults=model,
        report=dict(
            sites=len(sites),
            connected=sum(bool(s["gates"]) for s in sites),
            byRule=dict(sorted(Counter(s["rule"] for s in sites).items())),
            capped=sum(s.get("capped", False) for s in sites),
            assumptions=dict(sorted(Counter(a for s in sites for a in s["assumptions"]).items())),
            parkingWithoutSite=sorted(unserved),
        ),
    ), {l["id"]: site_id for site_id, members, _, _ in groups for l in members}


def area_sites(context, geography, buildings, network, parking):
    """The lane network with `accessSites`, and on each access lane the `site` it belongs to."""
    from .osm_footprints import outlines

    settings = context.config["access_sites"]
    if settings is True:
        settings = {}
    elif not isinstance(settings, dict):
        raise ValueError("access_sites must be true or an object")
    services = {
        p["osmId"]: p["service"]
        for p in (f["properties"] for f in geography["features"])
        if p.get("highway") and p.get("service") and p.get("osmId") is not None
    }
    tags = {f"building-osm-{kind}-{key}": tags for kind, key, tags, _, _ in outlines(context)}
    ends = street_ends(network["lanes"], network["movements"])
    network = copy.copy(network)
    network["lanes"] = [l | {"trafficRole": "local-access"} if l["id"] in ends else l for l in network["lanes"]]
    result, owner = compile_sites(
        context.bbox, network["lanes"], buildings["features"], parking,
        services=services, tags=tags, settings=settings,
    )
    network["lanes"] = [l | {"site": owner[l["id"]]} if l["id"] in owner else l for l in network["lanes"]]
    network["accessSites"] = result
    network["stats"] = network["stats"] | {"accessSites": len(result["sites"])}  # in the manifest: the game asks for them
    return network


def city_sites(context, network, osm):
    """`area_sites` for the lane network of a street atlas, which has no district extract or buildings of its own.

    Car parks, buildings and the kinds of service roads come from the city's OSM file (`osm`), cut to the extents of
    the network. Building heights are mapped storeys or the city's default.
    """
    import osmium

    from .context import BuildContext
    from .osm_footprints import build_osm_footprints
    from .parking import area_parking

    whole = unary_union([box(*item["bbox"]) for item in network["coverage"]])
    services, near = {}, set()
    with tempfile.TemporaryDirectory() as folder:
        extract = Path(folder) / "sites.osm"
        with osmium.BackReferenceWriter(str(extract), ref_src=str(osm), overwrite=True, remove_tags=False) as out:
            for item in osmium.FileProcessor(str(osm)).with_locations():
                if item.is_node():
                    if item.tags.get("amenity") in {"parking", "parking_entrance"} and whole.covers(
                        Point(item.location.lon, item.location.lat)
                    ):
                        out.add_node(item)
                elif item.is_way():
                    spots = [(n.lon, n.lat) for n in item.nodes if n.location.valid()]
                    if not spots or not whole.intersects(MultiPoint(spots).envelope):
                        continue
                    near.add(item.id)
                    if "highway" in item.tags and "service" in item.tags:
                        services[item.id] = item.tags["service"]
                    if "building" in item.tags or item.tags.get("amenity") == "parking":
                        out.add_way(item)
                elif item.is_relation() and ("building" in item.tags or item.tags.get("amenity") == "parking"):
                    if any(m.type == "w" and m.ref in near for m in item.members):
                        out.add_relation(item)
        config = context.config | dict(osm_file=str(extract), bbox=list(whole.bounds), building_overrides={})
        cut = BuildContext(config, context.cache, context.offline, context.roots)
        buildings = build_osm_footprints(cut)[0]
        roads = [dict(properties=dict(highway="service", osmId=k, service=v)) for k, v in services.items()]
        return area_sites(cut, dict(features=roads), buildings, network, area_parking(cut))


REVIEW_ORDER = ("fallback", "capped", "guess", "estimate", "rest")


def _group(site, guesses):
    """Why a site is worth a look: nothing known, a cap, a value without a source, another assumption, or nothing."""
    if site["rule"] == "fallback":
        return "fallback"
    if site.get("capped"):
        return "capped"
    if guesses & set(site["assumptions"]):
        return "guess"
    return "estimate" if site["assumptions"] else "rest"


def review(network, *, rule=None, assumption=None, way=None):
    """The sites of a lane network for a city author: weakest estimates first, then the busiest."""
    if "accessSites" not in network:
        raise ValueError("The scene has no minor-road estimates. Build it with traffic and access_sites enabled")
    access = network["accessSites"]
    for value, known, what in (
        (rule, access["report"]["byRule"], "rule"),
        (assumption, access["report"]["assumptions"], "assumption"),
    ):
        if value is not None and value not in known:
            raise ValueError(f"No site has the {what} {value!r}. This area has: {', '.join(known) or 'none'}")
    # A city's own replacement is no longer a guess of ours. "Synthetic" marks the ones nobody has a source for.
    guesses = {k for k, v in access["defaults"]["values"].items() if v["status"] == "Synthetic"}
    guesses |= {"unknown-building-as-housing", "unknown-use-as-public"}
    where = {}
    for lane in network["lanes"]:
        if lane.get("site"):
            where.setdefault(lane["site"], lane["coordinates"][0])
    sites = [
        dict(s, review=_group(s, guesses), at=where[s["id"]])
        for s in access["sites"]
        if (rule is None or s["rule"] == rule)
        and (assumption is None or assumption in s["assumptions"])
        and (way is None or way in s["ways"])
    ]
    if way is not None and not sites:
        raise ValueError(f"Way {way} belongs to no site")
    sites.sort(key=lambda s: (REVIEW_ORDER.index(s["review"]), -s["arrivalsPerDay"], s["id"]))
    return dict(count=len(sites), report=access["report"], sites=sites)


def review_text(found):
    """One line per site under a heading per review group."""
    headings = dict(
        fallback="Nothing known",
        capped="Capped",
        guess="Rests on a guess without a source",
        estimate="Rests on another assumption",
        rest="From mapped data, a city number or an emergency access",
    )
    lines = [f"{found['count']} of {found['report']['sites']} sites. Arrivals on an average day are estimates."]
    group = None
    for s in found["sites"]:
        if s["review"] != group:
            group = s["review"]
            lines += ["", f"{headings[group]} ({sum(x['review'] == group for x in found['sites'])})"]
        uses = " + ".join(f"{use} {share:.0%}" for use, share in s["uses"].items()) or "use unknown"
        size = [f"{s[key]} {unit}" for key, unit in (("spaces", "spaces"), ("floorAreaM2", "m2 floor")) if key in s]
        ways = ", ".join(map(str, s["ways"][:3])) + (f" and {len(s['ways']) - 3} more" if len(s["ways"]) > 3 else "")
        notes = s["assumptions"] if group != "fallback" else []
        parts = [s["rule"], uses, *size, f"way {ways}", "{:.5f},{:.5f}".format(*s["at"])]
        parts += [] if s["gates"] else ["not connected to a street"]
        parts += [", ".join(notes)] if notes else []
        lines.append(f"{s['arrivalsPerDay']:>8g}/day  " + "  |  ".join(parts))
    if lost := found["report"]["parkingWithoutSite"]:
        lines += ["", f"Car parks no access road reaches ({len(lost)})", *(f"  {key}" for key in lost)]
    return "\n".join(lines)


def hours_text(found, model):
    """Arrivals and departures of each site by hour, on a working day, a Saturday and a Sunday."""
    lines = []
    for s in found["sites"]:
        lines += ["", f"{s['id']}  |  {s['rule']}  |  arrivals / departures by hour", f"{'':7}{'Mon-Fri':>15}{'Sat':>15}{'Sun':>15}"]
        table = [[hourly(s, model, day, hour) for day in (0, 5, 6)] for hour in range(24)]
        for hour, row in enumerate(table):
            lines.append(f"{hour:02}-{hour + 1:02}  " + "".join(f"{a:7.1f} /{d:6.1f}" for a, d in row))
        lines.append("day    " + "".join(f"{sum(r[i][0] for r in table):7.1f} /{sum(r[i][1] for r in table):6.1f}" for i in range(3)))
    return "\n".join(lines)
