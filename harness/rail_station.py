# SPDX-License-Identifier: GPL-3.0-or-later
"""Validate a local, directed railway station profile for the scene."""

import json
import math
import re
from datetime import date
from urllib.parse import urlsplit


def _text(value):
    return isinstance(value, str) and bool(value.strip())


def _coordinate(value):
    return (
        isinstance(value, list) and len(value) == 2
        and all(type(n) in (int, float) and math.isfinite(n) for n in value)
        and -180 <= value[0] <= 180 and -90 <= value[1] <= 90
    )


def _seconds(value):
    if not isinstance(value, str) or not re.fullmatch(r"(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]", value):
        raise ValueError(f"Expected a local HH:MM:SS time, got {value!r}")
    hours, minutes, seconds = map(int, value.split(":"))
    return hours * 3600 + minutes * 60 + seconds


def _check_platform(track, stop):
    """Project the stop onto the polyline in a local metre frame."""
    scale = math.pi * 6_371_000 / 180
    longitude_scale = scale * math.cos(math.radians(stop[1]))

    def local(point):
        delta_lon = (point[0] - stop[0] + 180) % 360 - 180
        return delta_lon * longitude_scale, (point[1] - stop[1]) * scale

    points = [local(point) for point in track]
    best_distance = math.inf
    best_position = 0
    length = 0
    for (ax, ay), (bx, by) in zip(points, points[1:]):
        dx, dy = bx - ax, by - ay
        segment = math.hypot(dx, dy)
        if segment == 0:
            raise ValueError("Rail station track has a zero-length segment")
        t = max(0, min(1, -(ax * dx + ay * dy) / (segment * segment)))
        distance = math.hypot(ax + t * dx, ay + t * dy)
        if distance < best_distance:
            best_distance, best_position = distance, length + t * segment
        length += segment
    if best_distance > 3:
        raise ValueError("Rail station stop must be within 3 metres of the track")
    if min(best_position, length - best_position) < 44:
        raise ValueError("Rail station needs at least 44 metres of track on both sides of the stop")


def validate_rail_station(station, *, connected=False):
    if not isinstance(station, dict) or type(station.get("version")) is not int or station["version"] != 1:
        raise ValueError("Rail station profile must have version 1")
    for key in ("id", "name", "source", "sourceUrl", "date"):
        if not _text(station.get(key)):
            raise ValueError(f"Rail station needs {key}")
    if not urlsplit(station["sourceUrl"]).scheme:
        raise ValueError("Rail station sourceUrl must be an absolute URI")
    try:
        if date.fromisoformat(station["date"]).isoformat() != station["date"]:
            raise ValueError()
    except ValueError as exc:
        raise ValueError("Rail station date must be YYYY-MM-DD") from exc
    track = station.get("track")
    if not isinstance(track, list) or len(track) < 2 or not all(_coordinate(p) for p in track):
        raise ValueError("Rail station track needs at least two WGS84 coordinates")
    if any(a == b for a, b in zip(track, track[1:])):
        raise ValueError("Rail station track has a zero-length segment")
    if not _coordinate(station.get("stop")):
        raise ValueError("Rail station stop must be a WGS84 coordinate")
    _check_platform(track, station["stop"])
    if "cameraOffset" in station:
        offset = station["cameraOffset"]
        if (not isinstance(offset, list) or len(offset) != 3
                or any(type(n) not in (int, float) or not math.isfinite(n) for n in offset)
                or offset[1] <= 0):
            raise ValueError("Rail station cameraOffset needs three finite numbers with positive height")
    for key in ("side",):
        if type(station.get(key)) is not int or station[key] not in (-1, 1):
            raise ValueError(f"Rail station {key} must be 1 or -1")
    for key in ("platformHeight", "platformWidth"):
        value = station.get(key)
        if type(value) not in (int, float) or not math.isfinite(value) or value <= 0:
            raise ValueError(f"Rail station {key} must be a positive finite number")
    if station["platformWidth"] < 1:
        raise ValueError("Rail station platformWidth must be at least 1 metre")
    if not isinstance(station.get("color"), str) or not re.fullmatch(r"#[0-9a-fA-F]{6}", station["color"]):
        raise ValueError("Rail station color must be a six-digit hex color")
    if type(station.get("crowd")) is not int or not 0 <= station["crowd"] <= 36:
        raise ValueError("Rail station crowd must be an integer from 0 to 36")
    if "consist" in station:
        spec = station["consist"]
        if (not isinstance(spec, dict) or spec.get("style") != "dmu"
                or type(spec.get("cars")) is not int or spec["cars"] != 1):
            raise ValueError("Rail station supports a single DMU or the default regional train")
        for key in ("length_m", "width_m", "height_m"):
            if key in spec and (type(spec[key]) not in (int, float)
                                or not math.isfinite(spec[key]) or spec[key] <= 0):
                raise ValueError(f"Rail station consist needs a positive {key}")
        for key in ("body", "accent", "roof", "lower", "door", "windows"):
            if key in spec and (not isinstance(spec[key], str)
                                or not re.fullmatch(r"#[0-9a-fA-F]{6}", spec[key])):
                raise ValueError(f"Rail station consist needs a six-digit hex color for {key}")
    calls = station.get("calls")
    if not isinstance(calls, list):
        raise ValueError("Rail station calls must be an array")
    offsets = station.get("tracks", [0])
    if (not isinstance(offsets, list) or not offsets or offsets[0] != 0
            or any(type(v) not in (int, float) or not math.isfinite(v) for v in offsets)
            or any(b - a < station["platformWidth"] + 3.3
                   for a, b in zip(sorted(offsets), sorted(offsets)[1:]))):
        raise ValueError("Station tracks need distinct lateral positions with platform clearance")
    assigned = [[] for _ in offsets]
    intervals = []
    for call in calls:
        if not isinstance(call, dict) or not all(_text(call.get(k)) for k in ("number", "destination")):
            raise ValueError("Rail station calls need a number and destination")
        if type(call.get("direction")) is not int or call["direction"] not in (-1, 1):
            raise ValueError("Rail station call direction must be 1 or -1")
        if any(type(call.get(k)) is not bool for k in ("estimatedArrival", "estimatedDeparture")):
            raise ValueError("Rail station calls need boolean estimation flags")
        if call.get("kind", "through") not in ("origin", "through", "terminal"):
            raise ValueError("Rail station call kind must be origin, through or terminal")
        if call.get("kind") == "terminal" and not _text(call.get("origin")):
            raise ValueError("Rail station terminal calls need an origin for the board")
        start, end = _seconds(call.get("arrival")), _seconds(call.get("departure"))
        index = call.get("trackIndex", 0)
        if type(index) is not int or not 0 <= index < len(offsets):
            raise ValueError("Rail call references a missing track")
        assigned[index].append((start, end))
        if connected and call.get("pass") and start == end:
            continue
        if end - start < 60:
            raise ValueError("Rail station calls need at least 60 seconds of dwell")
        intervals.append((start, end))
    intervals.sort()
    if connected:
        # A connected train leaves the platform along the measured path.
        for track_calls in assigned:
            track_calls.sort()
            if any(b[0] <= a[1] for a, b in zip(track_calls, track_calls[1:])):
                raise ValueError("Connected rail services overlap on a platform")
        return station
    # The train occupies the track from arrival - 90 to departure + 40.
    if any(b[0] - a[1] < 130 for a, b in zip(intervals, intervals[1:])) or (
        intervals and intervals[0][0] + 86400 - intervals[-1][1] < 130
    ):
        raise ValueError("Rail station calls need at least 130 seconds between departure and next arrival")
    return station


def load_rail_station(path):
    return validate_rail_station(json.loads(path.read_text(encoding="utf-8")))


def compile_rail_station(context, scene):
    if path := context.config.get("rail_station_file"):
        scene["rail_station"] = load_rail_station(context.reference(path))
