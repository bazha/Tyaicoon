# SPDX-License-Identifier: GPL-3.0-or-later
"""Lights on ordinary homes: strings along the roof and things in the windows (docs/BUILD.md, Lights on homes).

A neighbourhood says how common they are, what they are and in which colours. Which home has them is invented: it follows from a
seed and the building's id and says nothing about the people who live there. The strings hang on the roof that the game draws for
the building (game/src/fabric-roofs.js) and the things stand inside the panes of its walls (building-fabric.js, fabric-materials.js),
so there is nothing to place by hand."""

import hashlib
import math
from collections import defaultdict

from shapely import STRtree, affinity
from shapely.geometry import LineString, Point, Polygon

from .city_roofs import CROSS_SECTIONS, ENVELOPES, Frame, rise_for, roof_mesh
from .decorations import fields, number, points
from .geo import LocalFrame
from .scene_tiles import elevation

CELL_M = 1000
OFF_M = 0.13                 # in front of the edge of the roof
STREET_M = 80                # a home farther than this from any road has no street side
TALL_M, LARGE_M2, SMALL_M2 = 11, 700, 25
PALETTES = {
    "warm": ["#ffd08a"] * 4,
    "amber": ["#ffab45"] * 4,
    "cool": ["#cfe2ff"] * 4,
    "mixed": ["#ff4a36", "#ffc23d", "#43d46c", "#5b95ff"],
}
# Where the lights hang: along the level edges of the street side, up its gable, or around the whole roof.
THINGS = ("eaves", "gable", "outline")
# What stands in a window: its largest height in metres and its width for each metre of height. A study without `windows` has none.
WINDOW_THINGS = {"tree": (1.0, 0.72), "star": (0.8, 1), "candles": (0.55, 1.7)}
WINDOWS = dict(share=0.4, things=dict(tree=3, star=5, candles=4))
DEFAULTS = dict(share=0.4, things=dict(eaves=5, gable=3, outline=1), palettes=dict(warm=9, amber=3, cool=2, mixed=3), windows=None)
# How the game draws an ordinary wall: the width of a bay in metres (bayWidths), then the glass in 128ths of a bay and of a storey:
# width, distance from the top, height (paintFacade). Where BALCONY is set, every third bay has a balcony or a box, and is left out.
PANES = {
    "plaster": (3.2, 54, 31.5, 65),
    "brick": (3.0, 54, 38.5, 51),
    "timber": (2.8, 38, 38.5, 51),
    "panel": (3.3, 54, 38.5, 51),
    "rendered": (3.4, 66, 37, 56),
    "shopfront": (4, 46, 33, 58),           # above the shop, which has no window of a home
}
BALCONY = {"panel", "rendered"}
DOOR_TOP_M = 2.45


def dice(seed, target, question):
    """A number in [0, 1) that depends on nothing but these three texts, on every machine."""
    return int.from_bytes(hashlib.blake2b(f"{seed}\n{target}\n{question}".encode(), digest_size=6).digest(), "big") / 2**48


def ranking(weights, roll):
    """The names, the picked one first, each as likely as its weight. Every name has a number of its own, so the order in the
    file does not matter, and a name added later takes over some homes and leaves the others as they are."""
    return sorted((name for name in weights if weights[name] > 0), key=lambda name: (-math.log(1 - roll(name)) / weights[name], name))


def rules_of(record, where, inherited=DEFAULTS, things=THINGS):
    rules = {key: record.get(key, inherited[key]) for key in inherited}
    if number(rules["share"], f"The share of {where}", 0) > 1:
        raise ValueError(f"The share of {where} is a number from 0 to 1, got {rules['share']!r}")
    for key, known in (("things", things), ("palettes", PALETTES)):
        if key not in rules:
            continue
        fields(rules[key], f"The {key} of {where}", optional=known)
        if not sum(number(weight, f"The {key} of {where}", 0) for weight in rules[key].values()):
            raise ValueError(f"The {key} of {where} need a weight above 0. Use a share of 0 for no lights")
    if "windows" in record:
        there = f"the windows of {where}"
        rules["windows"] = rules_of(fields(record["windows"], there, optional=WINDOWS), there, inherited["windows"] or WINDOWS, WINDOW_THINGS)
    return rules


def roof_edges(polygon, height, roof):
    """(a, b, unit normal pointing out, level or not) of the outer edges, each end as (x, height above the foot, z)."""
    # The game's plane has north up. In the other one a roof with unequal sides, such as a shed, would rise the wrong way.
    polygon = affinity.scale(polygon, 1, -1, origin=(0, 0))
    rings, vertices, _, _ = roof_mesh(polygon, polygon, roof, height)
    tops = {(round(x, 3), round(y, 3)): top for x, y, top in vertices}
    ring = rings[0]                         # turns so that the inside is on the left of each edge
    for a, b in zip(ring, ring[1:] + ring[:1]):
        length = math.dist(a, b)
        low, high = (tops.get((round(x, 3), round(y, 3))) for x, y in (a, b))
        if length > 0.3 and low is not None and high is not None:
            out = (b[1] - a[1]) / length, (b[0] - a[0]) / length
            yield (a[0], low, -a[1]), (b[0], high, -b[1]), out, abs(low - high) < 0.05 * length


def panes(polygon, props):
    """(left end of the sill, right end, height of the glass, unit normal pointing out) of the windows in the outer walls, as seen
    from outside, each end as (x, height above the foot, z). The storeys and bays are those of appendOrdinaryBuilding."""
    fabric, height = props["fabric"], props["height_m"]
    family, shop = fabric["family"], fabric["family"] == "shopfront"
    bay_m, wide, top, high = PANES[family]
    eave = height - rise_for(fabric["roof"], height, Frame(polygon))
    sill, wall_top = min(height * 0.08, 0.48), eave - min(0.3 if family == "rendered" else 0.25, height * 0.06)
    levels = max(1, props.get("floors") or math.floor((wall_top - sill - (0.8 if shop else 0)) / (fabric.get("storey_m") or 3.25) + 0.5))
    storey = ground = (wall_top - sill) / levels
    if shop and levels > 1:
        ground = max(storey, min(storey * 1.25, 4.2, wall_top - sill - 2.7 * (levels - 1)))
        storey = (wall_top - sill - ground) / (levels - 1)
    ring = list(polygon.exterior.coords)
    walls = [(a, b, math.dist(a, b)) for a, b in zip(ring, ring[1:])]
    longest, turn = max(length for *_, length in walls), 1 if polygon.exterior.is_ccw else -1
    for a, b, length in walls:
        if length < 1.4:
            continue
        bays = max(1, math.floor(length / bay_m + 0.5))
        along = (b[0] - a[0]) / length, (b[1] - a[1]) / length
        for floor in range(shop, int(levels)):
            low = sill + ground + storey * (floor - (top + high) / 128)
            for bay in range(bays):
                # The door is on the longest wall. Of two that are equal the game may take either.
                if (family in BALCONY and bay % 3 == 2) or (low < DOOR_TOP_M and length > longest - 0.02 and (shop or bay == bays // 2)):
                    continue
                ends = [(bay + 0.5 + side * wide / 256) * length / bays for side in (turn, -turn)]
                left, right = ((a[0] + along[0] * s, low, a[1] + along[1] * s) for s in ends)
                yield left, right, storey * high / 128, (turn * along[1], -turn * along[0])


class Town:
    """The buildings and roads of a scene in metres east (x) and south (z) of its middle."""

    def __init__(self, scene):
        west, south, east, north = scene["bbox"]
        self.frame = LocalFrame([(west + east) / 2, (south + north) / 2])
        self.features = [f for f in scene["buildings"]["features"] if f["geometry"]["type"] == "Polygon"]
        self.polygons = [Polygon(*self._rings(f["geometry"]["coordinates"])) for f in self.features]
        self.modelled = {model["target"] for model in scene.get("architecture") or ()}
        self.roads = [LineString(self._rings([f["geometry"]["coordinates"]])[0]) for f in scene["geography"]["features"]
                      if f["properties"].get("kind") == "road" and (f.get("geometry") or {}).get("type") == "LineString"]
        self.near_buildings, self.near_roads = STRtree(self.polygons), STRtree(self.roads)
        self.terrain = scene.get("terrain") or {}
        heights = self.terrain.get("elevations") or []
        self.datum = next((z for z in heights if z is not None and math.isfinite(z)), 0) if heights else None

    def _rings(self, rings):
        first, *holes = ([self.frame.project(*c[:2]) for c in ring] for ring in rings)
        return first, holes

    def foot(self, polygon):
        """The game sets a building on the highest ground under its outline."""
        if self.datum is None:
            return 0
        return max(elevation(self.terrain, self.datum, *self.frame.unproject(x, z)) for x, z in polygon.exterior.coords)

    def is_home(self, index):
        """An ordinary home. In a large or tall house nobody decorates the whole roof, and what stands in its windows is for each
        flat to say. A hand-made model has a roof and windows of its own, which this does not read yet."""
        feature, polygon = self.features[index], self.polygons[index]
        props = feature["properties"]
        fabric, height = props.get("fabric") or {}, props.get("height_m") or 0
        return (props.get("use") == "residential" and feature["id"] not in self.modelled and not props.get("roof_plan")
                and not props.get("vacant_treatment") and fabric.get("roof") and fabric.get("family") != "canopy"
                and 2.5 <= height <= TALL_M and (props.get("floors") or 0) <= 3
                and polygon.is_valid and SMALL_M2 <= polygon.area <= LARGE_M2)

    def windows(self, index):
        """The panes of a home that face the street, in the open and large enough for a thing. A flat panel or rendered building over
        7 m may have a unit on its roof (fabric-roofs.js finds the place), which lowers its storeys, so it is left out."""
        polygon, props = self.polygons[index], self.features[index]["properties"]
        fabric = props["fabric"]
        if (fabric.get("family") not in PANES or fabric.get("apartment_entrances")
                or (fabric["roof"] == "flat" and props["height_m"] > 7 and fabric["family"] in ("panel", "rendered"))):
            return []
        street = self.to_street(polygon)
        return [(a, b, high, out) for a, b, high, out in panes(polygon, props) if high > 0.6 and math.dist(a, b) > 0.5
                and (not street or out[0] * street[0] + out[1] * street[1] > 0.45)
                and all(self.in_the_open(index, a, (b[0], b[1] + high, b[2]), out, away) for away in (0.5, 3, 6))]

    def to_street(self, polygon):
        """The unit vector to the nearest road, or None."""
        middle = polygon.centroid
        nearest = self.near_roads.query_nearest(middle, max_distance=STREET_M, all_matches=False)
        if not len(nearest):
            return None
        road = self.roads[nearest[0]]
        spot = road.interpolate(road.project(middle))
        away = middle.distance(spot)
        return ((spot.x - middle.x) / away, (spot.y - middle.y) / away) if away else None

    def in_the_open(self, index, a, b, out, away=0.5):
        """Whether no other building of this height stands against the edge, as in a terrace, or `away` metres in front of it."""
        spot = Point((a[0] + b[0]) / 2 + away * out[0], (a[2] + b[2]) / 2 + away * out[1])
        return not any(i != index and (self.features[i]["properties"].get("height_m") or 0) > (a[1] + b[1]) / 2
                       for i in self.near_buildings.query(spot, predicate="within"))


def strings_of(town, index, things, roll):
    """The strings of one home as (a, b): the first of its things that its roof has room for."""
    polygon, props = town.polygons[index], town.features[index]["properties"]
    if props["fabric"]["roof"] not in {*CROSS_SECTIONS, *ENVELOPES}:
        return []                           # a flat roof has no eaves, and a dome has no edges
    edges = [e for e in roof_edges(polygon, props["height_m"], props["fabric"]["roof"]) if town.in_the_open(index, *e[:3])]
    street = town.to_street(polygon)
    front = [e for e in edges if not street or e[2][0] * street[0] + e[2][1] * street[1] > 0.45]
    choices = dict(eaves=[e for e in front if e[3]], gable=[e for e in front if not e[3]], outline=edges)
    chosen = next((choices[thing] for thing in ranking(things, roll) if choices[thing]), ())
    foot = town.foot(polygon)
    return [[(p[0] + OFF_M * out[0], foot + p[1] - 0.02, p[2] + OFF_M * out[1]) for p in (a, b)] for a, b, out, _ in chosen]


def things_of(town, index, things, roll):
    """(left end of the foot, right end, height, number of the thing) in one to three windows of a home."""
    windows = [w for _, w in sorted(enumerate(town.windows(index)), key=lambda row: roll(f"window {row[0]}"))]
    thing, foot = ranking(things, lambda name: roll(f"{name} in a window"))[0], town.foot(town.polygons[index])
    most, shape = WINDOW_THINGS[thing]
    for a, b, high, out in windows[: (1, 1, 2, 3)[int(4 * roll("windows with things"))]]:
        pane = math.dist(a, b)
        tall = min(most, 0.9 * high, 0.9 * pane / shape)
        lift = 0.55 * (high - tall) if thing == "star" else 0           # a star hangs, the others stand on the sill
        part = 0.5 * tall * shape / pane
        ends = ([a[k] + s * (b[k] - a[k]) for k in range(3)] for s in (0.5 - part, 0.5 + part))
        left, right = ((x + 0.02 * out[0], foot + y + lift, z + 0.02 * out[1]) for x, y, z in ends)
        yield left, right, tall, list(WINDOW_THINGS).index(thing)


def compile_homes(spec, scene, name):
    """(the `homes` of the group's file, [([longitude, latitude, height] of a cell, content of its file)], how many are lit)."""
    where = f"the homes of {name!r}"
    fields(spec, where, optional=("seed", "neighbourhoods", "without", "note", *DEFAULTS))
    seed = spec.get("seed", name)
    if not isinstance(seed, str):
        raise ValueError(f"The seed of {where} needs to be a text, got {seed!r}")
    town, base, zones = Town(scene), rules_of(spec, where), []
    for k, row in enumerate(spec.get("neighbourhoods", ())):
        there = f"neighbourhood {k} of {where}"
        fields(row, there, ("polygon",), ("note", *DEFAULTS))
        zone = Polygon([town.frame.project(*p) for p in points(row["polygon"], there, 3, 2)])
        if not zone.is_valid:
            raise ValueError(f"The polygon of {there} crosses itself")
        zones.append((zone, rules_of(row, there, base)))
    without = set(spec.get("without", ()))
    if missing := sorted(without - {f["id"] for f in scene["buildings"]["features"]}):
        raise ValueError(f"No building has the id {', '.join(missing)}, left out in {where}. Did the map change it?")
    cells, lit = defaultdict(lambda: ([], [])), 0
    for index, feature in enumerate(town.features):
        if feature["id"] in without or not town.is_home(index):
            continue
        polygon = town.polygons[index]
        spot = polygon.representative_point()
        rules = next((rules for zone, rules in zones if zone.covers(spot)), base)
        roll = lambda question: dice(seed, feature["id"], question)  # noqa: B023, E731  used within this turn only
        palette, strings, things = list(PALETTES).index(ranking(rules["palettes"], roll)[0]), [], []
        if roll("lights") < rules["share"]:
            look = [palette, (22, 34, 50)[int(3 * roll("gap"))], int(256 * roll("phase"))]
            strings = [(a, b, 0, look) for a, b in strings_of(town, index, rules["things"], roll)]
        if rules["windows"] and roll("windows") < rules["windows"]["share"]:
            things = [(a, b, high, [palette, thing, int(256 * roll(f"thing {k}"))])
                      for k, (a, b, high, thing) in enumerate(things_of(town, index, rules["windows"]["things"], roll))]
        for rows, more in zip(cells[round(spot.x / CELL_M), round(spot.y / CELL_M)], (strings, things)):
            rows += more
        lit += bool(strings or things)
    files = []
    for (east, south), layers in sorted(cells.items()):
        if not any(layers):
            continue
        x0, z0 = east * CELL_M, south * CELL_M      # the first cell is around the middle of the scene
        content = dict(version=1)
        for name, rows in zip(("strings", "windows"), layers):
            flat = []
            for a, b, high, look in rows:
                start, end = ([round(100 * v) for v in (p[0] - x0, p[1], p[2] - z0)] for p in (a, (b[0], b[1] + high, b[2])))
                flat += [*start, *(q - p for p, q in zip(start, end)), *look]
            if flat:
                content[name] = flat
        lon, lat = town.frame.unproject(x0, z0)
        feet = [a[1] for rows in layers for a, *_ in rows]
        files.append(([round(lon, 7), round(lat, 7), round(sum(feet) / len(feet))], content))
    return dict(version=1, status="Synthetic", cell_m=CELL_M, palettes=list(PALETTES.values())), files, lit
