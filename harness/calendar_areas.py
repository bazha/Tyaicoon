# SPDX-License-Identifier: GPL-3.0-or-later
"""The decorations and the calendar of a city joined from districts (docs/SCENES.md, Calendar areas).

Each district keeps its own, in one small file that the game reads when the camera comes near. The manifest holds only a short
index, so the cost of a view does not grow with the number of districts."""

import hashlib
import json
import math

from deploy.scene_assets import decoration_references, read_calendar_areas

from .bundle_io import store
from .decorations import relief
from .geo import METRES_PER_DEGREE_LAT, METRES_PER_DEGREE_LON_EQUATOR
from .scene_tiles import overlaps, terrain_weld_sampler
from .validation import checked_file

BLOCKS = ("decorations", "calendar")
PROFILE_KEYS = ("decorations_file", "calendar_file")
_GRID = 1e7               # bounds are widened to 7 decimals, about a centimetre


def refuse_profile(config):
    """The profile of a city may not have the files itself: only a district knows its ground and its days."""
    if named := [key for key in PROFILE_KEYS if config.get(key)]:
        raise ValueError(f"The city profile {config['id']!r} may not have {' or '.join(named)}. "
                         f"Put it in the profile of each district that it names in details: {', '.join(config['details'])}")


def drawn_ground(scene):
    """The height at which the game draws the ground of a district, above its own datum."""
    ground, detail = relief(scene), scene.get("terrain_detail_height")
    if not detail:
        return ground
    plain = terrain_weld_sampler(scene["terrain"], None, None)
    refined = terrain_weld_sampler(scene["terrain"], detail, None)
    return lambda lon, lat: ground(lon, lat) + refined(lon, lat) - plain(lon, lat)


def extent(model, degrees):
    """[west, south, east, north] of a model in metres from its site, turned clockwise as the game turns it."""
    turn = math.radians(degrees)
    c, s = math.cos(turn), math.sin(turn)
    out = [0.0, 0.0, 0.0, 0.0]
    for values, pad in (
        *((part["vertices"], 0) for part in model.get("solids", ())),
        *((part["path"], part["radius"]) for part in model.get("tubes", ())),
        *((part["at"], part["size"] / 2) for part in model.get("bulbs", ())),
        *((part["at"], part["radius"]) for part in model.get("pools", ())),
    ):
        for east, north in zip(values[::3], values[1::3]):
            x, y = east * c + north * s, north * c - east * s
            out = [min(out[0], x - pad), min(out[1], y - pad), max(out[2], x + pad), max(out[3], y + pad)]
    return out


def group_bounds(content):
    """The bounds of a group in degrees: its sites with the whole of each model, for a string has its site at the first post."""
    extents, boxes = {}, []
    for name, lon, lat, _, degrees in content["sites"]:
        if (name, degrees) not in extents:
            extents[name, degrees] = extent(content["models"][name], degrees)
        west, south, east, north = extents[name, degrees]
        scale = METRES_PER_DEGREE_LON_EQUATOR * math.cos(math.radians(lat))
        boxes.append((lon + west / scale, lat + south / METRES_PER_DEGREE_LAT, lon + east / scale, lat + north / METRES_PER_DEGREE_LAT))
    wests, souths, easts, norths = zip(*boxes)
    return [math.floor(min(wests) * _GRID) / _GRID, math.floor(min(souths) * _GRID) / _GRID,
            math.ceil(max(easts) * _GRID) / _GRID, math.ceil(max(norths) * _GRID) / _GRID]


def moved(content, bounds, before, after):
    """The group with each site as far above the ground of the city as it was above that of its district."""
    west, south, east, north = bounds
    sites = []
    for name, lon, lat, y, degrees in content["sites"]:
        # A site on the edge of the district may be rounded just past it, where the city need not have a tile.
        at = min(max(lon, west), east), min(max(lat, south), north)
        sites.append([name, lon, lat, round(y + after(*at) - before(*at), 3), degrees])
    return {**content, "sites": sites}


def compile_areas(sources, directory, clock, ground=None):
    """Write the files of the areas and return their index. `ground` gives the drawn height of the merged ground above its datum,
    or is None where the bundle keeps the ground of the districts."""
    zone = (clock or {}).get("timeZone")
    index, owners = [], {}
    for source in sources:
        scene = source.scene
        found = {key: scene[key] for key in BLOCKS if scene.get(key)}
        own = (scene.get("clock") or {}).get("timeZone")
        if own and own != zone and (zone or found):
            raise ValueError(f"District {source.key!r} has the time zone {own!r} and the city has {zone!r}, from its first district. "
                             "Give all districts of a city the same clock")
        if not found:
            continue
        before = drawn_ground(scene) if ground else None
        rows = []
        for row in decoration_references(scene):
            content = checked_file(source.folder, row["file"], row["sha256"])
            # Without the heights: the same things put up by two districts can stand on two different grounds.
            places = [site[:3] + site[4:] for site in content["sites"]]
            same = hashlib.sha256(json.dumps([content["models"], places], sort_keys=True).encode()).hexdigest()
            owner = owners.setdefault(same, (source.key, row["id"]))
            if owner[0] != source.key:
                raise ValueError(f"Districts {owner[0]!r} and {source.key!r} put up the same things in the same places: decoration groups "
                                 f"{owner[1]!r} and {row['id']!r}. Keep the group in one of them")
            if ground:
                content = moved(content, scene["bbox"], before, ground)
            rows.append({**row, **store(directory, "decorations", content), "bbox": group_bounds(content)})
        area = {"version": 1, "id": source.key, "decorations": rows}
        if "calendar" in found:
            area["calendar"] = found["calendar"]
        reference = store(directory, "calendar-area", area)
        index.append({"id": source.key, "bbox": list(scene["bbox"]), **reference, "bytes": (directory / reference["file"]).stat().st_size})
    return index


def bounds_of(record, where):
    bounds = record.get("bbox")
    if (not isinstance(bounds, list) or len(bounds) != 4
            or any(isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) for v in bounds)
            or bounds[0] > bounds[2] or bounds[1] > bounds[3]):
        raise ValueError(f"{where} needs a bbox as west, south, east, north, got {bounds!r}")
    return bounds


def check(directory, manifest):
    """Verify the areas of a manifest, their files and the files of their groups."""
    from .calendar import compile_calendar

    if "calendar_areas" not in manifest:
        return
    if inline := [key for key in BLOCKS if key in manifest]:
        raise ValueError(f"A scene with calendar_areas may not have {' or '.join(inline)} of its own")
    seen = set()
    for reference, area in read_calendar_areas(directory, manifest):
        where = f"Calendar area {area['id']!r}"
        if area["id"] in seen:
            raise ValueError(f"{where} needs an id of its own")
        seen.add(area["id"])
        bounds, groups = bounds_of(reference, where), set()
        for group in area["decorations"]:
            named = f"Decoration group {group['id']!r} of {where[0].lower()}{where[1:]}"
            if group["id"] in groups:
                raise ValueError(f"{named} needs an id of its own")
            groups.add(group["id"])
            if not overlaps(bounds_of(group, named), bounds):
                raise ValueError(f"{named} is outside the area")
        if "calendar" in area:
            scene = {"clock": manifest.get("clock"), "decorations": area["decorations"]}
            if compile_calendar(area["calendar"], scene) != area["calendar"]:
                raise ValueError(f"The calendar of {where[0].lower()}{where[1:]} is not in its compiled form")
