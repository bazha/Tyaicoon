# SPDX-License-Identifier: GPL-3.0-or-later
"""Offline selection cards. No live GIS, district build or city-specific text in the viewer."""

import json
import math
import os
from collections import Counter, defaultdict
from datetime import date
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlparse

from . import city_facts as facts
from .context import DEFAULT_CACHE, ROOT, digest

PROFILE_VERSION = 1
BUNDLE_VERSION = 2


def value(row, key):
    return row.get(key, {}).get("value")


def editorial(profile, buildings, views, destinations=None):
    """One short, attributed thread per host. Reject stale or shared copy."""
    stories, texts = {}, set()
    for item in profile.get("stories", []):
        key = item["host"]
        if key in stories or key not in buildings:
            raise ValueError(f"Unknown or repeated card host {key}")
        if not 1 <= len(item["lines"]) <= 3:
            raise ValueError(f"Expected 1–3 lines on {key}")
        lines = []
        for label, body, source, *target in item["lines"]:
            if target and (len(target) != 1 or target[0] not in views):
                raise ValueError(f"Unknown card destination {target}")
            ref = profile.get("sources", {}).get(source, {})
            if not ref.get("name") or urlparse(ref.get("url", "")).scheme != "https" or not ref.get("terms"):
                raise ValueError(f"Missing card reference {source}")
            date.fromisoformat(ref["checked"])
            if not 1 <= len(label) <= 9 or not 1 <= len(body.strip()) <= 80 or body.casefold() in texts:
                raise ValueError(f"Empty, long or duplicate card text on {key}")
            texts.add(body.casefold())
            line = [label, body, source] + [views[t] for t in target]
            if target and destinations is not None:
                if not destinations.get(target[0]):
                    raise ValueError(f"Unnamed card destination {target[0]}")
                line.append(destinations[target[0]])
            lines.append(line)
        stories[key] = lines
    return stories


def service(scene, sources, config, cache, profile):
    """Build only a platform vocabulary. Use the actual trip and game clock in the client."""
    live = scene.get("liveTransit") or {}
    meta = {"districts": {}, "themes": {}}
    if not live.get("file"):
        return meta, {}, {}
    path = Path(config["_scene"]).parent / live["file"]
    if digest(path) != live["sha256"]:
        raise ValueError("Transit file differs from scene")
    data = json.loads(path.read_bytes())
    if (
        data["date"] != sources["gtfs"]["service_date"]
        or data["source"]["sha256"] != sources["gtfs"]["sha256"]
    ):
        raise ValueError("Cards and scene use different timetables")
    stops = data["stops"]
    spec = config["adapters"].get("districts", {})
    if spec.get("kind") == "polygons":
        import shapely

        receipt = sources["districts"]
        polygons = Path(cache).expanduser() / receipt["key"]
        if digest(polygons) != receipt["sha256"]:
            raise ValueError("District polygons differ from facts")
        matches = defaultdict(list)
        for f in json.loads(polygons.read_bytes())["features"]:
            area = shapely.geometry.shape(f["geometry"])
            shapely.prepare(area)
            for key, (_, x, y) in stops.items():
                if area.contains(shapely.Point(x, y)):
                    matches[key].append(f["properties"][spec["name_field"]])
        meta["districts"] = {k: v[0] for k, v in matches.items() if len(v) == 1}
    topics = {name: topic for topic, names in profile.get("destinations", {}).items() for name in names}
    meta["themes"] = {k: topics[name] for k, (name, _, _) in stops.items() if name in topics}
    meta["date"] = data["date"]
    # One-seat suggestions are valid on the service day, never advertised as the next departure.
    rides = defaultdict(set)
    used = {(t[4], t[1], t[2]) for t in data["trips"]}
    for index, route, mode in sorted(used):
        calls = data["patterns"][index]["stops"]
        for j, dest in enumerate(calls):
            if dest not in meta["themes"] and j != len(calls) - 1:
                continue
            for start_index, start in enumerate(calls[: max(0, j - 1)]):
                if stops[start][0] != stops[dest][0]:
                    rides[start].add((j - start_index, route, mode, dest))
    return meta, stops, {s: sorted(r) for s, r in rides.items()}


def terrain_at(terrain, lon, lat):
    """Match the viewer's terrain triangles. Do not clamp an off-map point to a tile edge."""
    from .scene_tiles import elevation

    if not terrain or not terrain.get("elevations") or not terrain.get("bbox"):
        return None
    w, s, e, n = terrain["bbox"]
    if w <= lon <= e and s <= lat <= n and terrain["rows"] > 1 and terrain["columns"] > 1:
        z = elevation(terrain, 0, lon, lat)
        if math.isfinite(z) and z != 0:
            return z
    return None


def relief_points(entry):
    """The two terrain samples belong to the comparison, never to the host house."""
    if "{relief}" not in entry["clue"]:
        return ()
    if not entry.get("compare") or entry["clue"].count("{relief}") != 1:
        raise ValueError(f"Expected a single height comparison at {entry['feature']}")
    return tuple(entry["point"]), tuple(entry["compare"]["point"])


def resolve_relief(entry, heights):
    points = relief_points(entry)
    if not points:
        return entry
    start, end = (heights.get(pt) for pt in points)
    if start is None or end is None or abs(end - start) < 10:
        raise ValueError(f"Missing or insufficient terrain difference at {entry['feature']}")
    change = round((end - start) / 5) * 5
    reading = f"about {abs(change)} m {'higher' if change > 0 else 'lower'}"
    text = entry["clue"].replace("{relief}", reading)
    if len(text) > 80:
        raise ValueError(f"Long terrain clue at {entry['feature']}")
    return dict(entry, clue=text, ground_change_m=change)


def resolve_counts(entry, centres, metric):
    """Use the same citywide main footprints as the walk score, even at tile seams."""
    text = entry["clue"]
    if "{here}" not in text and "{there}" not in text:
        return entry
    if (
        text.count("{here}") != 1
        or text.count("{there}") != 1
        or not entry.get("compare")
        or "ground_change_m" in entry
    ):
        raise ValueError(f"Expected two building counts at {entry['feature']}")
    points = [metric.xy(*pin["point"]) for pin in (entry, entry["compare"])]
    here, there = map(int, centres.query_ball_point(points, r=100, return_length=True))
    if here == there:
        raise ValueError(f"Building counts no longer differ at {entry['feature']}")
    text = text.replace("{here}", str(here)).replace("{there}", str(there))
    if len(text) > 80:
        raise ValueError(f"Long count clue at {entry['feature']}")
    return dict(entry, clue=text, building_counts=[here, there])


def local_clues(config, profile):
    """Pin each authored discovery to an actual feature in the offline scene."""
    if not profile.get("local_clues"):
        return {}
    doc = json.loads(facts.reference(config, profile["local_clues"]).read_bytes())
    if doc.get("version") != 1 or not doc.get("terms") or not doc.get("source"):
        raise ValueError("Invalid local clue metadata")
    date.fromisoformat(doc["checked"])
    clues, names, copy = {}, set(), set()
    for entry in doc["clues"] + [{"from_topics": 2, **v} for v in doc.get("neighbours", [])]:
        if entry.get("from_topics", 1) not in (1, 2, 3, 4, 5):
            raise ValueError("Unsupported starting topic count")
        host, name, text = entry["feature"], entry["name"], entry["clue"]
        if (
            not host
            or host in clues
            or not name
            or name in names
            or text in copy
            or not 1 <= len(text.strip()) <= 80
        ):
            raise ValueError(f"Missing, duplicate or long local clue at {host}")
        if entry.get("reference") and urlparse(entry["reference"]).scheme != "https":
            raise ValueError(f"Invalid local clue URL at {host}")
        if entry.get("extend_repeated") and not entry.get("compare"):
            raise ValueError(f"Missing retained destination at {host}")
        names.add(name)
        copy.add(text)
        clues[host] = entry
    return clues


def check_pins(tile, unmatched, metric):
    from shapely.geometry import shape

    if not unmatched:
        return
    for layer in ("geography", "buildings"):
        for feature in tile.get(layer, []):
            key = feature["id"]
            if key not in unmatched:
                continue
            entry = unmatched[key]
            geometry = shape(feature["geometry"])
            point = geometry.centroid if layer == "buildings" else geometry.representative_point()
            if math.dist(metric.xy(*entry["point"]), metric.xy(point.x, point.y)) < 2:
                if "area_m2" in entry:
                    area = metric.geometry(geometry).area
                    if area <= 0 or not math.isclose(area, entry["area_m2"], rel_tol=0.01):
                        raise ValueError(f"Clue area changed at {key}, now {area:.1f} m²")
                del unmatched[key]


def clue_pins(clues):
    """Check both ends of a comparison even when several clues share a destination."""
    pins = dict(clues)
    for entry in clues.values():
        other = entry.get("compare")
        if not other:
            continue
        key = other["feature"]
        if not key or not other["name"] or key == entry["feature"] or entry["point"] == other["point"]:
            raise ValueError(f"Invalid comparison at {entry['feature']}")
        known = pins.setdefault(key, other)
        if known["point"] != other["point"] or known["name"] != other["name"]:
            raise ValueError(f"Conflicting destination for {key}")
    return pins


def clue_options(key, point, tree, candidates, metric):
    for n in tree.query_ball_point(point, 2200):
        entry = candidates[n]
        if key in (entry["feature"], entry.get("compare", {}).get("feature")):
            continue
        x, y = metric.xy(*entry["point"])
        dx, dy = x - point[0], y - point[1]
        d = math.hypot(dx, dy)
        if d >= 45:
            yield round(d), n, round(math.atan2(dx, dy) * 4 / math.pi) % 8


def clue_card(entry, distance, bearing):
    card = {
        "place": [entry["name"], *entry["point"], round(distance / 10) * 10, bearing, "osm"],
        "clue": entry["clue"],
        "feature": entry["feature"],
    }
    if "building_counts" in entry:
        card["buildingCounts"] = entry["building_counts"]
    if "ground_change_m" in entry:
        card["groundChange"] = entry["ground_change_m"]
    if "reference" in entry:
        card["reference"] = entry["reference"]
    if "compare" in entry:
        card["compare"] = entry["compare"]["point"]
        if entry["compare"].get("name"):
            card["compareName"] = entry["compare"]["name"]
    return card


def enrich_walks(ids, points, walks, chosen, by_tile, rows, clues, metric, *, starting_topics):
    """Add variety to low-variety walks without reducing the score of any intersecting walk."""
    from scipy.spatial import cKDTree

    targets = {
        i
        for i, walk in enumerate(walks)
        if len({chosen.get(ids[j]) for j in walk} - {None}) == starting_topics
    }
    if not targets:
        return {}
    hosts = {j for i in targets for j in walks[i]}
    membership = defaultdict(list)
    counts = {}
    for i, walk in enumerate(walks):
        touched = hosts.intersection(walk)
        if touched:
            counts[i] = Counter(chosen[ids[j]] for j in walk if ids[j] in chosen)
            for j in touched:
                membership[j].append(i)
    candidates = list(clues.values())
    tree = cKDTree([metric.xy(*e["point"]) for e in candidates])
    # A new pair may retain an older pin as its second jump. Only consider these
    # after normal assignments, and never take the last copy from another walk.
    extensions = {
        v["compare"]["feature"]
        for v in candidates
        if v.get("extend_repeated") and v.get("from_topics") == starting_topics
    }
    options, rides, repeats = {}, set(), set()
    for j in hosts:
        key = ids[j]
        original = by_tile.get(rows[key][0], {}).get(key, {})
        if "ride" in original:
            rides.add(j)
        if "story" in original:
            continue
        if "clue" not in original:
            options[j] = list(clue_options(key, points[j], tree, candidates, metric))
        elif original.get("feature") in extensions and "compare" not in original and j not in rides:
            repeats.add(j)
            options[j] = [
                item
                for item in clue_options(key, points[j], tree, candidates, metric)
                if candidates[item[1]].get("extend_repeated")
                and candidates[item[1]]["compare"]["feature"] == original["feature"]
            ]

    themes = {v["name"]: v["theme"] for v in candidates if v.get("theme")}
    used = Counter()
    linked = 0
    # Prefer keeping direct rides. Otherwise allocate scarce options first.
    for j in sorted(
        options, key=lambda j: (j in repeats, j in rides, len(options[j]), -len(membership[j]), ids[j])
    ):
        key = ids[j]
        old = chosen.get(key)
        affected = membership[j]
        if j in repeats and any(counts[i][old] < 2 for i in affected):
            continue
        best = None
        for distance, n, bearing in options[j]:
            entry = candidates[n]
            topic = entry["name"]
            if topic == old:
                continue
            gain = echoes = 0
            theme = themes.get(topic)
            for i in affected:
                group = counts[i]
                delta = int(topic not in group) - int(group[old] == 1)
                if delta < 0:
                    break
                if i in targets and len(group) < 7:
                    gain += delta
                    if theme:
                        echoes += sum(themes.get(t) == theme for t in group)
            else:
                if gain:
                    # Prefer a different subject before using distance and clickable comparisons.
                    cost = distance + 45 * used[n] - 200 * ("compare" in entry)
                    score = (-gain, echoes, cost, n, bearing)
                    if best is None or score < best[0]:
                        best = score, distance
        if best is None:
            continue
        (_, _, _, n, bearing), distance = best
        entry = candidates[n]
        used[n] += 1
        linked += "compare" in entry
        chosen[key] = entry["name"]
        cards = by_tile[rows[key][0]]
        card = clue_card(entry, distance, bearing)
        if j in rides:
            card["ride"] = cards[key]["ride"]
        cards[key] = card
        for i in affected:
            group = counts[i]
            if old in group:
                group[old] -= 1
                if not group[old]:
                    del group[old]
            group[entry["name"]] += 1
    distribution = Counter(len(counts[i]) for i in targets)
    return dict(
        groups=len(targets),
        hosts=sum(used.values()),
        topics=len(used),
        comparisons=linked,
        minimum=min(distribution),
        after=dict(sorted(distribution.items())),
    )


def diversify(ids, points, near, chosen, by_tile, rows, clues, metric):
    """Repair sparse walks across tile boundaries. Preserve authored hosts and stronger walks."""
    from scipy.spatial import cKDTree

    if not clues:
        return {}
    # Start with exactly the groups used by the report. Optimise their union, not the entire city.
    walks = []
    memberships = defaultdict(list)
    for i, group in enumerate(near):
        ten = sorted(group, key=lambda j: (math.dist(points[i], points[j]), ids[j]))[:10]
        if len({chosen.get(ids[j]) for j in ten} - {None}) > 1:
            continue
        walks.append(ten)
        for j in ten:
            memberships[j].append(len(walks) - 1)
    # Also serve isolated hosts that have no link of their own in an otherwise varied group.
    for i, key in enumerate(ids):
        if key not in chosen and i not in memberships:
            memberships[i] = []
    if not memberships:
        return {}
    candidates = list(clues.values())
    tree = cKDTree([metric.xy(*e["point"]) for e in candidates])
    options = {}
    for j in memberships:
        key = ids[j]
        tile, _ = rows[key]
        if "story" in by_tile.get(tile, {}).get(key, {}):
            continue
        possible = list(clue_options(key, points[j], tree, candidates, metric))
        if possible:
            options[j] = sorted(possible)
    used = [Counter() for _ in walks]
    for j in sorted(options, key=lambda j: (len(options[j]), -len(memberships[j]), ids[j])):

        def score(item):
            distance, n, _ = item
            echoes = sum(used[i][n] for i in memberships[j])
            return (echoes / max(1, len(memberships[j])), distance, n)

        best = min(options[j], key=score)
        d, n, bearing = best
        entry = candidates[n]
        for i in memberships[j]:
            used[i][n] += 1
        key = ids[j]
        tile = rows[key][0]
        chosen[key] = entry["name"]
        by_tile[tile][key] = clue_card(entry, d, bearing)
    minimum = min((len({chosen.get(ids[j]) for j in group} - {None}) for group in walks), default=None)
    return dict(
        groups=len(walks), hosts=len(options), topics=len({chosen[ids[j]] for j in options}), minimum=minimum
    )


def build(config, scene_path, tiles, city, sources, cache):
    from scipy.spatial import cKDTree
    from shapely.geometry import shape

    profile = json.loads(facts.reference(config, config["cards"]).read_bytes()) if config.get("cards") else {}
    scene = json.loads(Path(scene_path).read_bytes())
    metro, stops, rides = service(scene, sources, dict(config, _scene=str(scene_path)), cache, profile)
    rows = {
        k: (tile, v)
        for tile, things in tiles.items()
        for k, v in things.items()
        if k.startswith("building-") and "outbuilding" not in v
    }
    if profile and profile.get("version") != PROFILE_VERSION:
        raise ValueError("Unsupported cards profile")
    views_by_id = {v["id"]: [v["lon"], v["lat"]] for v in scene.get("landmarks", [])}
    destinations = {v["id"]: v.get("name") for v in scene.get("landmarks", [])}
    stories = editorial(profile, rows, views_by_id, destinations)
    clues = local_clues(config, profile)
    unmatched = clue_pins(clues)
    metric = facts.Metric(scene.get("origin") or config["_origin"])
    coords, anchors = {}, []
    views = (
        "landmarks",
        "fountain_views",
        "monument_views",
        "education_views",
        "water_views",
        "street_views",
    )
    for landmark in (v for group in views for v in scene.get(group, [])):
        name = landmark.get("name")
        if name and len(name) <= 43 and "lon" in landmark and "lat" in landmark:
            anchors.append((name, landmark["lon"], landmark["lat"], "scene", None))
    # Read each terrain tile once. Keep only the ground heights of actual endpoints.
    from .scene_tiles import Frame

    frame = Frame(scene.get("origin") or config["_origin"], scene.get("tile_size_m") or 500)
    samples, heights = defaultdict(list), {}
    for _, x, y, _, _ in anchors:
        samples[frame.cell(x, y)].append((x, y))

    terrain_points = {pt for entry in clues.values() for pt in relief_points(entry)}
    for pt in terrain_points:
        samples[frame.cell(*pt)].append(pt)

    def footprints():
        if scene.get("version") == 3:
            from .tile_packs import Reader

            reader = Reader(Path(scene_path).parent)
            for entry in scene["tiles"]:
                tile = reader.json(entry)
                check_pins(tile, unmatched, metric)
                terrain = tile.get("terrain")
                # A trimmed tile (tile_trim.py) leaves samples out only far from its square, where no anchor is.
                if terrain and not terrain.get("absent") and None in terrain.get("elevations", []):
                    terrain = None
                for pt in samples.get((entry["column"], entry["row"]), ()):
                    heights[pt] = terrain_at(terrain, *pt)
                for b in tile.get("buildings", []):
                    yield b, terrain
        else:
            for pt in terrain_points:
                heights[pt] = terrain_at(scene.get("terrain"), *pt)
            check_pins(
                {name: scene.get(name, {}).get("features", []) for name in ("geography", "buildings")},
                unmatched,
                metric,
            )
            for b in scene["buildings"]["features"]:
                yield b, scene.get("terrain")

    for b, terrain in footprints():
        key = b["id"]
        if key not in rows:
            continue
        point = shape(b["geometry"]).centroid
        coords[key] = metric.xy(point.x, point.y)
        heights[key] = terrain_at(terrain, point.x, point.y)
        record = rows[key][1]
        name = value(record, "name")
        if (
            name
            and 3 <= len(name) <= 38
            and not record.get("state")
            and any(k in record for k in ("architect", "wikipedia", "religion", "inception", "named_after"))
        ):
            anchors.append((name, point.x, point.y, "osm", key))
            heights[point.x, point.y] = heights[key]
    if unmatched:
        raise ValueError(f"Local clue targets no longer match the scene: {sorted(unmatched)}")
    clues = {key: resolve_relief(entry, heights) for key, entry in clues.items()}
    if set(stories) - coords.keys():
        raise ValueError("Missing card footprint")
    ids = sorted(coords)
    points = [coords[key] for key in ids]
    city["cards"] = dict(version=BUNDLE_VERSION, transit=metro)
    if profile.get("glosses"):
        city["cards"]["glosses"] = profile["glosses"]
    if not ids:
        return {}, {"buildings": 0}
    centres = cKDTree(points)
    clues = {key: resolve_counts(entry, centres, metric) for key, entry in clues.items()}
    near = centres.query(points, k=list(range(1, min(11, len(ids)) + 1)))[1]
    destinations = None
    if anchors:
        tree = cKDTree([metric.xy(x, y) for _, x, y, _, _ in anchors])
        destinations = tree.query(
            points, k=list(range(1, min(9, len(anchors)) + 1)), distance_upper_bound=1250
        )
    by_tile, chosen, reasons = defaultdict(dict), {}, Counter()
    groups = defaultdict(Counter)
    # A distant, familiar point at a similar ground elevation gives context to flatter areas.
    references = {}
    for item in scene.get("landmarks", []):
        pt = (item["lon"], item["lat"])
        if item["id"] in profile.get("levels", []) and heights.get(pt) is not None:
            references[item["id"]] = [item["name"], *pt]
    city["cards"]["levels"] = references
    for i, key in enumerate(ids):
        tile, row = rows[key]
        district = (value(row, "district") or {}).get("name", "Unresolved")
        groups[district]["homes_and_other_buildings"] += 1
        options = []
        if destinations:
            for d, j in zip(destinations[0][i], destinations[1][i]):
                if not math.isfinite(d) or d < 60:
                    continue
                name, x, y, source, host = anchors[j]
                if host == key or name == value(row, "name"):
                    continue
                dx, dy = metric.xy(x, y)
                bearing = round(math.atan2(dx - points[i][0], dy - points[i][1]) * 4 / math.pi) % 8
                options.append((d / 500, name, {"place": [name, x, y, round(d / 10) * 10, bearing, source]}))
        stop = value(row, "nearest_stop") or {}
        if stop.get("distance_m", 9999) <= 450 and stop.get("stop") in rides:
            sid = stop["stop"]
            if stops[sid][0] == stop.get("name"):
                for count, route, mode, dest in rides[sid]:
                    name = stops[dest][0]
                    options.append(
                        (
                            (0.7 if dest in metro["themes"] else 1.65)
                            + count / 18
                            + stop["distance_m"] / 600,
                            name,
                            {"ride": [route, mode, dest]},
                        )
                    )
        # A specific connection wins over a nearby name repeated on each door.
        previous = Counter(chosen.get(ids[j]) for j in near[i] if j != i)
        if key in stories:
            card = {
                "story": stories[key],
                "sources": {line[2]: profile["sources"][line[2]] for line in stories[key]},
            }
            chosen[key] = key
        elif options:
            _, name, card = min(options, key=lambda a: (previous[a[1]] * 3 + a[0], a[1]))
            chosen[key] = name
        else:
            card = {}
        if "place" in card:
            x, y = card["place"][1:3]
            a, b = heights.get(key), heights.get((x, y))
            if a is not None and b is not None and abs(a - b) >= 15:
                card["place"].append(round((b - a) / 5) * 5)
            elif a is not None:
                close = [
                    (abs(a - heights[u, v]), code)
                    for code, (label, u, v) in references.items()
                    if label != card["place"][0]
                    and abs(a - heights[u, v]) <= 3
                    and math.dist(points[i], metric.xy(u, v)) >= 2500
                ]
                if close:
                    card["level"] = min(close)[1]
            card["place"][1:3] = [round(x, 6), round(y, 6)]
        if card:
            by_tile[tile][key] = card
    primary = {key: v for key, v in clues.items() if v.get("from_topics", 1) == 1}
    coverage = diversify(ids, points, near, chosen, by_tile, rows, primary, metric)
    windows = [
        sorted(group, key=lambda j: (math.dist(points[i], points[j]), ids[j]))[:10]
        for i, group in enumerate(near)
    ]
    for threshold, label in ((2, "two_topics"), (3, "three_topics"), (4, "four_topics"), (5, "five_topics")):
        if any(v.get("from_topics") == threshold for v in clues.values()):
            available = {k: v for k, v in clues.items() if v.get("from_topics", 1) <= threshold}
            coverage[label] = enrich_walks(
                ids, points, windows, chosen, by_tile, rows, available, metric, starting_topics=threshold
            )
    relief = level_matches = 0
    for key in ids:
        tile, row = rows[key]
        district = (value(row, "district") or {}).get("name", "Unresolved")
        card = by_tile.get(tile, {}).get(key, {})
        kind = "clue" if "clue" in card else next(iter(card), "local_facts_only")
        relief += len(card.get("place", [])) == 7
        level_matches += "level" in card
        reasons[kind] += 1
        groups[district][kind] += 1
    walks = Counter()
    weakest = []
    for i, key in enumerate(ids):
        window = windows[i]
        topics = [chosen[ids[j]] for j in window if ids[j] in chosen]
        unique = len(set(topics))
        walks[unique] += 1
        if unique <= 5:
            weakest.append(
                dict(
                    host=key,
                    district=(value(rows[key][1], "district") or {}).get("name"),
                    with_links=len(topics),
                    unique=unique,
                )
            )
    return by_tile, dict(
        local_clues=coverage,
        relief=relief,
        levels=level_matches,
        buildings=len(ids),
        types=dict(reasons),
        districts=groups,
        missing_geometry=len(rows.keys() - coords.keys()),
        platform_districts=len(metro["districts"]),
        themed_stops=len(metro["themes"]),
        unique_topics_in_ten=dict(sorted(walks.items())),
        review_queue=weakest,
    )


def add_command(commands):
    p = commands.add_parser("cards", help="Rebuild the discovery cards from a local facts bundle and scene.")
    p.add_argument("area")
    p.add_argument("--builds", type=Path, default=ROOT / "generated")
    p.add_argument("--facts", type=Path, help="Input facts folder. Defaults to <builds>/<area>-facts.")
    p.add_argument("--out", type=Path, help="Separate output bundle. Defaults to <builds>/<area>-cards.")
    p.add_argument("--cache", default=os.environ.get("CITY_CACHE", DEFAULT_CACHE))
    p.add_argument(
        "--check", action="store_true", help="Recompute and compare the bundle without replacing it."
    )


def command(args):
    config = facts.facts_config(args.area)
    scene = args.builds / config["scene"] / "scene.json"
    original = args.facts or args.builds / (config["area"] + "-facts")
    out = args.out or args.builds / (config["area"] + "-cards")
    if out.exists() and any(out.iterdir()) and not (out / "cards-report.json").is_file() and not args.check:
        raise ValueError("Choose an empty directory or a previous cards output")
    if out.resolve() == original.resolve():
        raise ValueError("Keep the input facts separate")
    names = {}
    bundle = facts.read_bundle(original, names)
    if not bundle:
        raise ValueError(f"Run ./city municipal facts {args.area} first")
    manifest, tiles, streets, routes, city, sources = bundle
    if manifest["area"] != config["area"] or facts.scene_digest(scene) != manifest["scene"]["sha256"]:
        raise ValueError("Facts belong to a different area or scene")
    config["_origin"] = manifest["scene"]["origin"]
    cards, report = build(config, scene, tiles, city, sources, args.cache)
    base = {k: manifest[k] for k in ("area", "built", "scene", "service_date")}
    with TemporaryDirectory() as temp:
        target = Path(temp) if args.check else out
        result = facts.write_bundle(target, base, tiles, streets, routes, city, sources, names, cards)
        (target / "cards-report.json").write_bytes(facts.encoded(report))
        if args.check:
            if not facts.read_bundle(out) or any(
                (target / name).read_bytes() != (out / name).read_bytes()
                for name in ("manifest.json", "cards-report.json")
            ):
                raise ValueError(f"Stale cards at {out}")
    print(f"{out}: {report['buildings']} buildings, {report.get('types')}, {len(result['tiles'])} tiles")
    return 0
