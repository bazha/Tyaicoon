# SPDX-License-Identifier: GPL-3.0-or-later
"""Join a reviewed rail timetable and directed track paths to an existing tiled city."""

import argparse
import json
import math
from urllib.parse import urlsplit
from pathlib import Path

from .rail_station import _coordinate, _seconds, validate_rail_station


def validate_crossings(crossings, tracks):
    """Validate reviewed road crossings against the actual track vertices."""
    if not isinstance(crossings, list):
        raise ValueError("Expected a list of railway crossings")
    ids = set()
    for site in crossings:
        if not isinstance(site, dict):
            raise ValueError("Invalid railway crossing")
        key = site.get("id")
        if not isinstance(key, str) or not key.strip() or key in ids:
            raise ValueError("Missing or duplicate railway crossing id")
        ids.add(key)
        if not isinstance(site.get("name"), str) or not site["name"].strip():
            raise ValueError(f"Missing crossing name for {key}")
        if site.get("grade") != "level" or site.get("bridge") or site.get("tunnel"):
            raise ValueError(f"Crossing {key} must be at level without a bridge or tunnel")
        tags = site.get("tags", {})
        if not isinstance(tags, dict) or tags.get("bridge") or tags.get("tunnel"):
            raise ValueError(f"Crossing {key} has invalid structure tags")
        line = site.get("line")
        point = site.get("point")
        road = site.get("road")
        if (not isinstance(line, str) or line not in tracks or not _coordinate(point)
                or point not in tracks[line]):
            raise ValueError(f"Crossing {key} must be a track vertex on its line")
        if (not isinstance(road, list) or len(road) < 3 or not all(map(_coordinate, road))
                or road[1:-1].count(point) != 1 or road.count(point) != 1
                or any(a == b for a, b in zip(road, road[1:]))):
            raise ValueError(f"Crossing {key} needs a road through its track vertex")
        if type(site.get("approachSurface", False)) is not bool:
            raise ValueError(f"Invalid approach surface setting for {key}")
        width = site.get("width")
        if type(width) not in (int, float) or not math.isfinite(width) or width <= 0:
            raise ValueError(f"Invalid road width for crossing {key}")
        if site.get("barrier") not in ("half", "no", "unknown"):
            raise ValueError(f"Invalid barrier for crossing {key}")
        if type(site.get("walkers")) is not int or not 0 <= site["walkers"] <= 12:
            raise ValueError(f"Invalid walker count for crossing {key}")
        if type(site.get("walkSide")) is not int or site["walkSide"] not in (-1, 1):
            raise ValueError(f"Invalid walking side for crossing {key}")
        if road[road.index(point)-1] == road[road.index(point)+1]:
            raise ValueError(f"Degenerate crossing direction for {key}")
        for field in ("walkOffset", "walkLift"):
            value = site.get(field, 0)
            if type(value) not in (int, float) or not 0 <= value <= 25:
                raise ValueError(f"Invalid {field} for crossing {key}")
        alignments = site.get("alignments", [])
        if not isinstance(alignments, list):
            raise ValueError(f"Bad crossing alignments for {key}")
        offsets = set()
        for anchor in alignments:
            offset = anchor.get("runningOffset") if isinstance(anchor, dict) else None
            if (type(offset) not in (int, float) or not math.isfinite(offset) or offset in offsets
                    or anchor.get("point") not in road):
                raise ValueError(f"Bad crossing alignment for {key}")
            x, y = anchor["point"]
            if math.hypot((x-point[0])*math.cos(math.radians(y)), y-point[1])*111320 > 20:
                raise ValueError(f"Crossing alignment too far from {key}")
            offsets.add(offset)
        source = site.get("source")
        if not isinstance(source, str) or urlsplit(source).scheme != "https" or not urlsplit(source).hostname:
            raise ValueError(f"Invalid crossing source for {key}")


def compile_network(spec):
    """Expand shared track references once per service at runtime, never per tile."""
    tracks = spec["tracks"]
    if spec["version"] != 1 or not tracks:
        raise ValueError("Expected rail network version 1 and mapped tracks")
    for line, track in tracks.items():
        if (len(track) < 2 or not all(map(_coordinate, track))
                or any(a == b for a, b in zip(track, track[1:]))):
            raise ValueError(f"Bad railway geometry for {line}")
    if "crossings" in spec:
        validate_crossings(spec["crossings"], tracks)
    stations = {}
    for station in spec["stations"]:
        validate_rail_station(station, connected=True)
        if station["id"] in stations:
            raise ValueError("Duplicate rail station")
        stations[station["id"]] = station
    repeat = spec.get("repeatDaily", False)
    if type(repeat) is not bool:
        raise ValueError("repeatDaily must be a boolean")
    if repeat and len({station["date"] for station in stations.values()}) != 1:
        raise ValueError("Daily repetition requires one shared source date")
    by_call = {}
    for key, station in stations.items():
        for call in station["calls"]:
            identity = (station["date"], call["number"], key)
            if identity in by_call:
                raise ValueError(f"Duplicate station call {identity}")
            by_call[identity] = call
    journeys = []
    used = set()
    for service in spec["services"]:
        line, number, date = service["line"], service["number"], service["date"]
        if (date, number) in used:
            raise ValueError(f"Duplicate rail service {number}")
        used.add((date, number))
        track = tracks[line]
        marks = []
        last = -1
        for key in service["stations"]:
            call = by_call.pop((date, number, key), None)
            if not call or _seconds(call["arrival"]) <= last:
                raise ValueError(f"Missing or out-of-order call for {number} at {key}")
            last = _seconds(call["departure"])
            marks.append(track.index(stations[key]["stop"]))
        if len(marks) < 2:
            raise ValueError(f"Train {number} needs two distinct stops")
        reverse = marks[0] > marks[-1]
        if any((a <= b if reverse else a >= b) for a, b in zip(marks, marks[1:])):
            raise ValueError(f"Disconnected stop order for {number}")
        stops = [dict(station=key, at=abs(at - marks[0])) for key, at in zip(service["stations"], marks)]
        trip = dict(number=number, date=date, line=line, reverse=reverse,
                    start=min(marks), end=max(marks), stops=stops)
        offset = service.get("runningOffset", 0)
        if type(offset) not in (int, float) or not math.isfinite(offset):
            raise ValueError("Invalid running track offset")
        if offset:
            trip["runningOffset"] = offset
        if family := service.get("family"):
            cars = {"ej575": 2, "ej": 2, "730ml": 3, "flirt": 3, "620m": 1}.get(family)
            if not cars:
                raise ValueError("Unknown railway vehicle family")
            if cars == 1:
                trip["consist"] = {**stations[service["stations"][0]].get("consist", {}),
                                   "style": "dmu", "cars": 1, "family": family}
            else:
                trip["consist"] = {"style": "regional", "cars": cars, "family": family}
        elif service.get("regional"):
            trip["consist"] = {"style": "regional", "cars": 2}
        journeys.append(trip)
    if by_call:
        raise ValueError(f"Unpaired station call {next(iter(by_call))}")
    network = {"version": 1, "gaugeMm": spec["gaugeMm"], "tracks": tracks, "journeys": journeys}
    if repeat:
        network["repeatDaily"] = True
    if "decks" in spec:
        if not isinstance(spec["decks"], list):
            raise ValueError("Invalid rail decks")
        for deck in spec["decks"]:
            ends = deck.get("ends") if isinstance(deck, dict) else None
            if (not isinstance(ends, list) or len(ends) != 2 or not all(map(_coordinate, ends))
                    or ends[0] == ends[1] or not any(all(p in path for p in ends) for path in tracks.values())
                    or type(deck.get("lift")) not in (int, float) or not 0 <= deck["lift"] <= 10):
                raise ValueError("Invalid railway deck endpoints or lift")
        network["decks"] = spec["decks"]
    if "demonstrations" in spec:
        demos = spec["demonstrations"]
        if not isinstance(demos, list):
            raise ValueError("Expected a list of railway demonstrations")
        names = {str(number) for _, number in used}
        for demo in demos:
            if not isinstance(demo, dict) or not all(isinstance(demo.get(k), str) and demo[k].strip()
                    for k in ("id", "label", "route", "date", "line", "start", "kind")):
                raise ValueError("Missing railway demonstration fields")
            key = demo["id"]
            if (key in names or demo["kind"] not in ("freight", "sleeper")
                    or demo["date"] not in {d for d, _ in used}
                    or type(demo.get("cars")) is not int or not 1 <= demo["cars"] <= 24
                    or type(demo.get("duration")) is not int or demo["duration"] < 1
                    or _seconds(demo["start"]) + demo["duration"] >= 86400
                    or type(demo.get("highViewAfter", 0)) not in (int, float)
                    or not 0 <= demo.get("highViewAfter", 0) <= 1
                    or type(demo.get("end")) is not int
                    or not 1 <= demo["end"] < len(tracks.get(demo["line"], []))):
                raise ValueError(f"Invalid railway demonstration {key}")
            excerpt = tracks[demo["line"]][:demo["end"] + 1]
            metres = sum(math.hypot((x-u)*math.cos(math.radians((y+v)/2)), y-v)*111132
                         for (x,y), (u,v) in zip(excerpt, excerpt[1:]))
            if metres <= 20 + demo["cars"] * (20.45 if demo["kind"] == "freight" else 24.45):
                raise ValueError(f"Demonstration track too short for {key}")
            names.add(key)
        network["demonstrations"] = demos
    if "crossings" in spec:
        network["crossings"] = spec["crossings"]
    return {"rail_stations": list(stations.values()), "rail_network": network}


def attach(scene, spec):
    update = compile_network(spec)
    west, south, east, north = scene["bbox"]
    for line, path in update["rail_network"]["tracks"].items():
        if any(not (west <= x <= east and south <= y <= north) for x, y in path):
            raise ValueError(f"Rail corridor {line} leaves the scene")
    scene.pop("rail_station", None)
    scene.update(update)
    for view in spec.get("landmarks", []):
        landmarks = scene.setdefault("landmarks", [])
        landmarks[:] = [old for old in landmarks if old["id"] != view["id"]]
        landmarks.append(view)
    return scene


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("profile", type=Path)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    if args.out.resolve() == args.manifest.resolve():
        parser.error("Choose a separate output manifest")
    scene = attach(json.loads(args.manifest.read_bytes()), json.loads(args.profile.read_bytes()))
    args.out.write_text(json.dumps(scene, ensure_ascii=False, separators=(",", ":")) + "\n")
    print(len(scene["rail_stations"]), "stations,", len(scene["rail_network"]["journeys"]), "trains")


if __name__ == "__main__":
    main()
