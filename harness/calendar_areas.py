# SPDX-License-Identifier: GPL-3.0-or-later
"""The decorations and the calendar of a city joined from districts (docs/SCENES.md, Calendar areas).

Each district keeps its own, in one small file that the game reads when the camera comes near. The manifest holds only a short
index, so the cost of a view does not grow with the number of districts. The sources of the decorations and the calendar are in
that file too."""

import hashlib
import json
import math
from collections import defaultdict

from deploy.scene_assets import decoration_references, read_calendar_areas

from .bundle_io import store
from .decorations import drawn_ground, stand_together
from .geo import METRES_PER_DEGREE_LAT, METRES_PER_DEGREE_LON_EQUATOR
from .scene_tiles import overlaps, record_key
from .validation import checked_file

BLOCKS = ("decorations", "calendar")
PROFILE_KEYS = ("decorations_file", "calendar_file")
_GRID = 1e7               # bounds are widened to 7 decimals, about a centimetre


def refuse_profile(config):
    """The profile of a city may not have the files itself: only a district knows its ground and its days."""
    if named := [key for key in PROFILE_KEYS if config.get(key)]:
        raise ValueError(f"The city profile {config['id']!r} may not have {' or '.join(named)}. "
                         f"Put it in the profile of each district that it names in details: {', '.join(config['details'])}")


def refuse_homes(key, groups):
    """`groups`: those of a district, as its file or its scene has them. Its lights on homes hang on roofs in the plane and on the
    ground of the district, and the city may draw a home as another district has it, so they cannot be carried as they are."""
    if found := [group["id"] for group in groups if isinstance(group, dict) and ("homes" in group or "parts" in group) and "id" in group]:
        raise ValueError(f"District {key!r} has lights on homes in decoration group {found[0]!r}, which a joined city cannot carry yet. "
                         "Take `homes` out of the decorations_file that the city uses for this district (docs/MUNICIPAL.md)")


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


def area_sources(source, credited):
    """The sources that only the decorations and the calendar of a district have, without those the city credits anyway."""
    own = {record_key(record, "url"): record for record in reversed(source.calendar_sources)}      # the first of each URL
    return [record for key, record in reversed(own.items()) if key not in credited]


def compile_areas(sources, directory, manifest, ground=None):
    """Write the files of the areas and return their index. `ground` gives the drawn height of the merged ground above its datum,
    or is None where the bundle keeps the ground of the districts."""
    zone = (manifest.get("clock") or {}).get("timeZone")
    credited = {record_key(record, "url") for record in manifest.get("sources", ())}
    index, put_up = [], defaultdict(list)
    for source in sources:
        scene = source.scene
        found = {key: scene[key] for key in BLOCKS if scene.get(key)}
        if not found:
            continue
        own = (scene.get("clock") or {}).get("timeZone")
        if own and own != zone:
            raise ValueError(f"District {source.key!r} has the time zone {own!r} and the city has {zone!r}, from its first district. "
                             "Give each district with decorations or a calendar the clock of the first one")
        refuse_homes(source.key, scene.get("decorations", ()))
        before = drawn_ground(scene) if ground else None
        rows = []
        for row in decoration_references(scene):
            content = checked_file(source.folder, row["file"], row["sha256"])
            # Without the heights: the same things put up by two districts can stand on two different grounds.
            places = [site[:3] + site[4:] for site in content["sites"]]
            same = hashlib.sha256(json.dumps([content["models"], places], sort_keys=True).encode()).hexdigest()
            for owner, other in put_up[same]:
                if owner != source.key and stand_together(other, row):
                    raise ValueError(f"Districts {owner!r} and {source.key!r} put up the same things in the same places on the same days: "
                                     f"decoration groups {other['id']!r} and {row['id']!r}. Keep the group in one of them")
            put_up[same].append((source.key, row))
            if ground:
                content = moved(content, scene["bbox"], before, ground)
            rows.append({**row, **store(directory, "decorations", content), "bbox": group_bounds(content)})
        area = {"version": 1, "id": source.key, "decorations": rows}
        if "calendar" in found:
            area["calendar"] = found["calendar"]
        if records := area_sources(source, credited):
            area["sources"] = records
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
