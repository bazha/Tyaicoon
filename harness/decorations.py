# SPDX-License-Identifier: GPL-3.0-or-later
"""Decorations that a place puts up for some days of the year (docs/BUILD.md, Festive decorations).

A study describes groups. Each has its own first and last day, a few models in metres (east, north, up), the places where they
stand and strings of bulbs from post to post. The build writes one small file per group beside the scene. The manifest gives the
days, so the game asks for a file only while its group stands."""

import json
import math
import re
from calendar import isleap
from datetime import date

from .bundle_io import store
from .geo import METRES_PER_DEGREE_LAT, METRES_PER_DEGREE_LON_EQUATOR
from .scene_tiles import elevation, terrain_weld_sampler

SQUARE_M = 0.46           # a square is drawn this much above the measured ground (game/src/geometry.js, landStyles)
WIRE = dict(color="#202022", radius_m=0.012)
_EVERY_YEAR = re.compile(r"[0-9]{2}-[0-9]{2}")
_ONE_YEAR = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")
_COLOR = re.compile(r"#[0-9a-f]{6}")
_ID = re.compile(r"[a-z0-9]+(-[a-z0-9]+)*")


def fields(record, where, required=(), optional=()):
    """`record` with only the keys it may have, so that a misspelt one is not lost without a word."""
    if not isinstance(record, dict):
        raise ValueError(f"{where} needs to be an object")
    if missing := [k for k in required if k not in record]:
        raise ValueError(f"{where} needs {', '.join(missing)}")
    if unknown := sorted(set(record) - {*required, *optional}):
        raise ValueError(f"{where} has unknown keys: {', '.join(unknown)}")
    return record


def number(value, where, low=-math.inf):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value < low:
        raise ValueError(f"{where} needs a finite number{f' of at least {low:g}' if low > -math.inf else ''}, got {value!r}")
    return value


def color(value, where):
    if not isinstance(value, str) or not _COLOR.fullmatch(value):
        raise ValueError(f"{where} needs a colour as #rrggbb in lower case, got {value!r}")
    return value


def points(rows, where, least=1, width=3):
    if not isinstance(rows, list) or len(rows) < least:
        raise ValueError(f"{where} needs {least} or more points")
    if any(not isinstance(p, (list, tuple)) or len(p) != width for p in rows):
        raise ValueError(f"Each point of {where} needs {width} numbers")
    return [[number(v, where) for v in p] for p in rows]


def flat(rows):
    return [round(v, 3) for p in rows for v in p]


def window(group, where):
    """The first and the last day of a group, both included: MM-DD every year, or YYYY-MM-DD once."""
    first, last = group["from"], group["to"]
    for day in (first, last):
        if not isinstance(day, str) or not (_EVERY_YEAR.fullmatch(day) or _ONE_YEAR.fullmatch(day)):
            raise ValueError(f"{where} needs from and to as MM-DD or YYYY-MM-DD, got {day!r}")
        try:
            date.fromisoformat(day if len(day) == 10 else "2000-" + day)
        except ValueError:
            raise ValueError(f"{where} has a day that is not in the calendar: {day}") from None
    if len(first) != len(last):
        raise ValueError(f"{where} mixes a day of every year with a day of one year: {first} and {last}. Use MM-DD or YYYY-MM-DD for both")
    if len(first) == 10 and first > last:
        raise ValueError(f"{where} ends before it begins: {first} and {last}")
    return {"from": first, "to": last}


def spans(group, years):
    """The days on which a group stands, as the first and the last of each time: once, or in each of the years."""
    first, last = group["from"], group["to"]
    if len(first) == 10:
        return [(first, last)]

    def day(year, value, leap):
        return f"{year:04d}-{leap if value == '02-29' and not isleap(year) else value}"

    return [(day(y, first, "03-01"), day(y + (first > last), last, "02-28")) for y in years]


def stand_together(a, b):
    """Whether two groups stand on a common day."""
    once = [int(day[:4]) for group in (a, b) for day in (group["from"], group["to"]) if len(day) == 10]
    # Groups of every year are compared around a leap year, which has all days.
    years = range(min(once, default=2000) - 1, max(once, default=2000) + 2)
    return any(max(s, t) <= min(e, u) for s, e in spans(a, years) for t, u in spans(b, years))


def source_of(record, where):
    """The source that a group, or a rule or entry of the calendar, names for itself. Empty without one."""
    source = fields(record.get("source", {}), f"The source of {where}", (), ("name", "url", "license", "date", "status"))
    if source and not source.get("name"):
        raise ValueError(f"The source of {where} needs a name")
    return source


def credit(scene, source):
    """Add a source to those of the scene, once."""
    if source and source not in scene["sources"]:
        scene["sources"] = [*scene["sources"], source]


def compile_model(model, where):
    fields(model, where, optional=("solids", "tubes", "bulbs", "pools"))
    out = dict(solids=[], tubes=[], bulbs=[], pools=[])
    for s in model.get("solids", ()):
        fields(s, f"A solid of {where}", ("color", "vertices", "faces"), ("glow",))
        vertices = points(s["vertices"], f"a solid of {where}", 3)
        faces = s["faces"]
        if any(len(f) != 3 or any(type(i) is not int or not 0 <= i < len(vertices) for i in f) for f in faces):
            raise ValueError(f"The faces of a solid of {where} are triangles of its own vertices")
        out["solids"].append(dict(color=color(s["color"], where), glow=number(s.get("glow", 0), where, 0),
                                  vertices=flat(vertices), faces=[i for f in faces for i in f]))
    for t in model.get("tubes", ()):
        fields(t, f"A tube of {where}", ("color", "radius_m", "path"), ("glow",))
        out["tubes"].append(dict(color=color(t["color"], where), glow=number(t.get("glow", 0), where, 0),
                                 radius=number(t["radius_m"], where, 0.001), path=flat(points(t["path"], f"a tube of {where}", 2))))
    for b in model.get("bulbs", ()):
        fields(b, f"The bulbs of {where}", ("color", "size_m", "at"))
        out["bulbs"].append(dict(color=color(b["color"], where), size=number(b["size_m"], where, 0.01),
                                 at=flat(points(b["at"], f"the bulbs of {where}"))))
    for p in model.get("pools", ()):
        fields(p, f"A pool of light of {where}", ("color", "radius_m", "at"), ("strength",))
        out["pools"].append(dict(color=color(p["color"], where), radius=number(p["radius_m"], where, 0.01),
                                 strength=number(p.get("strength", 1), where, 0), at=flat(points([p["at"]], f"a pool of {where}"))))
    return {part: rows for part, rows in out.items() if rows}


def hang(a, b, sag_m, every_m):
    """The points of a wire from a to b: a parabola with a bulb about every `every_m`, none at the two ends."""
    n = max(2, round(math.dist(a, b) / every_m))
    return [
        [a[k] + (b[k] - a[k]) * i / n - (sag_m * 4 * (i / n) * (1 - i / n) if k == 2 else 0) for k in range(3)] for i in range(n + 1)
    ]


def drawn_ground(scene, datum=None):
    """The height at which the game draws the ground of a district, above its own datum: the lattice of its terrain and the
    finer patch some have on it. Flat without a terrain. A tile of a city has the same two, and `datum` is that of the city."""
    terrain = scene.get("terrain") or {}
    heights = terrain.get("elevations") or []
    if datum is None:
        datum = next((z for z in heights if z is not None and math.isfinite(z)), 0)
    if not heights:
        return lambda lon, lat: 0
    detail = scene.get("terrain_detail_height")
    if not detail:
        return lambda lon, lat: elevation(terrain, datum, lon, lat)
    # A sample without a height is drawn at the datum, so the patch counts as its difference from the lattice.
    plain, refined = terrain_weld_sampler(terrain, None, None), terrain_weld_sampler(terrain, detail, None)
    return lambda lon, lat: elevation(terrain, datum, lon, lat) + refined(lon, lat) - plain(lon, lat)


def ground_of(scene, drawn=None):
    """The height in the scene of a place in its area: the ground as drawn, or the paving of a square on it. `drawn` gives the
    ground where it is not that of the scene."""
    from shapely.geometry import Point, shape

    west, south, east, north = scene["bbox"]
    drawn = drawn or drawn_ground(scene)
    squares = [shape(f["geometry"]) for f in scene["geography"]["features"] if f["properties"].get("kind") == "plaza" and f.get("geometry")]

    def ground(at, where):
        lon, lat = points([at], where, width=2)[0]
        if not (west <= lon <= east and south <= lat <= north):
            raise ValueError(f"{where} is outside the area: {lon}, {lat}")
        paved = any(s.covers(Point(lon, lat)) for s in squares)
        return lon, lat, drawn(lon, lat) + (SQUARE_M if paved else 0)

    return ground


def compile_group(group, ground, where):
    """The file of one group. A site is [model, longitude, latitude, height in the scene, degrees clockwise]."""
    if not isinstance(group.get("models", {}), dict):
        raise ValueError(f"The models of {where} need to be an object, each under its name")
    models = {name: compile_model(m, f"model {name!r} of {where}") for name, m in group.get("models", {}).items()}
    sites = []
    for site in group.get("sites", ()):
        fields(site, f"A site of {where}", ("model", "at"), ("turn_deg", "standing_m"))
        if site["model"] not in models:
            raise ValueError(f"{where} has no model {site['model']!r}")
        lon, lat, y = ground(site["at"], f"A site of {where}")
        y += number(site.get("standing_m", 0), f"standing_m of {where}")
        sites.append([site["model"], round(lon, 8), round(lat, 8), round(y, 3), number(site.get("turn_deg", 0), f"turn_deg of {where}")])
    for k, string in enumerate(group.get("strings", ())):
        named = f"A string of {where}"
        fields(string, named, ("path", "height_m", "color", "size_m", "every_m"), ("sag_m",))
        height, sag = number(string["height_m"], named), number(string.get("sag_m", 0), named, 0)
        every = number(string["every_m"], named, 0.05)
        posts = [ground(p, named) for p in points(string["path"], named, 2, 2)]
        lon0, lat0, y0 = posts[0]
        scale = METRES_PER_DEGREE_LON_EQUATOR * math.cos(math.radians(lat0))
        local = [((lon - lon0) * scale, (lat - lat0) * METRES_PER_DEGREE_LAT, y - y0 + height) for lon, lat, y in posts]
        tubes, bulbs = [], []
        for a, b in zip(local, local[1:]):
            line = hang(a, b, sag, every)
            tubes.append(dict(WIRE, path=line))
            bulbs.extend([x, n, up - 0.08] for x, n, up in line[1:-1])
        name = f"string {k}"
        if name in models:
            raise ValueError(f"{where} may not call a model {name!r}")
        models[name] = compile_model(dict(tubes=tubes, bulbs=[dict(color=string["color"], size_m=string["size_m"], at=bulbs)]), named)
        sites.append([name, round(lon0, 8), round(lat0, 8), round(y0, 3), 0])
    if not sites and "homes" not in group:
        raise ValueError(f"{where} has no sites, no strings and no homes")
    return {"version": 1, "models": models, "sites": sites}


def compile_decorations(document, scene, drawn=None):
    """[(manifest entry without its file, content of the file, source or None)], in the order of the study."""
    fields(document, "The decorations file", ("version", "groups"))
    if document["version"] != 1:
        raise ValueError("Unknown version of the decorations file")
    ground = ground_of(scene, drawn)
    out, seen = [], set()
    for group in document["groups"]:
        where = f"Decoration group {group.get('id')!r}" if isinstance(group, dict) else "A decoration group"
        fields(group, where, ("id", "from", "to"), ("models", "sites", "strings", "homes", "source"))
        if not isinstance(group["id"], str) or not _ID.fullmatch(group["id"]) or group["id"] in seen:
            raise ValueError(f"{where} needs an id of its own in small letters, digits and hyphens")
        seen.add(group["id"])
        source = source_of(group, where)
        out.append(({"id": group["id"], **window(group, where)}, compile_group(group, ground, where), source))
    return out


def decorate(context, scene, directory, drawn=None):
    """Write the files of the groups and name them in the scene, with their days and their sources. `drawn`: see ground_of."""
    document = json.loads(context.reference(context.config["decorations_file"]).read_text(encoding="utf-8"))
    rows = []
    for (entry, content, source), group in zip(compile_decorations(document, scene, drawn), document["groups"]):
        if "homes" in group:
            from .festive_homes import compile_homes

            content["homes"], cells, lit = compile_homes(group["homes"], scene, group["id"])
            entry["parts"] = [dict(at=at, **store(directory, "decorations", cell)) for at, cell in cells]
            print(f"Festive decorations {group['id']}: lights on {lit} homes in {len(cells)} files")
        rows.append({**entry, **store(directory, "decorations", content)})
        credit(scene, source)
    if rows:
        scene["decorations"] = rows
