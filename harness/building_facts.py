# SPDX-License-Identifier: GPL-3.0-or-later
"""Building facts a city supplies from outside the map (the optional `building_facts_file`).

A register, a field survey or classified street imagery can say what a mapped footprint does not: the year a building
was built, its wall material, whether it was renovated. The file holds one record per observation, each located by a
feature id or by a point inside the footprint, with a status per fact. This module reads and checks the file, matches
the records to footprints and merges them. The fabric rules (building_fabric.py) read the result as rule facts, and the
scene keeps what was used in `properties.fabric.facts`.
"""

import json
import math
from collections import Counter

from shapely import STRtree
from shapely.geometry import Point, shape

EVIDENCE = ("Observed", "Derived", "Estimated", "Synthetic")
# The facts a record can carry, in the order a scene lists them.
FIELDS = ("year_built", "wall", "finish", "renovated", "renovated_year", "floors")
RECORD_KEYS = {"id", "lon", "lat", "status", "source", "reference", "note", *FIELDS}
SOURCE_KEYS = {"name", "url", "license", "licence", "retrieved", "note"}
# A spelling of a wall or finish that the file may use for the value the engine already reads from mapped walls.
ALIASES = {"timber": "wood", "render": "plaster"}
# Walls the mapped tags give are Observed. Every other supplied fact stands alone.
MAPPED_STATUS = "Observed"
# The rule fact each supplied fact feeds. A rule that reads a rule fact has used the supplied fact behind it.
RULE_FACT = dict(
    year_built="year", wall="wall", finish="finish", renovated="renovated", floors="floors"
)
USED_BY = {"year": ("year_built",), "era": ("year_built",), **{v: (k,) for k, v in RULE_FACT.items()}}
YEARS = (1000, 2100)


def _number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _integer(value, where, key, low, high):
    if not isinstance(value, int) or isinstance(value, bool) or not low <= value <= high:
        raise ValueError(f"{where}: {key} must be a whole number from {low} to {high}")
    return value


def _text(value, where, key):
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{where}: {key} must be text")
    return value.strip()


def weakest(*statuses):
    """The weakest of the given evidence statuses (Observed is the strongest, Synthetic the weakest)."""
    return max(statuses, key=EVIDENCE.index)


def _record(index, record, sources, source):
    where = f"{source} records[{index}]"
    if not isinstance(record, dict):
        raise ValueError(f"{where}: expected an object")
    if bad := set(record) - RECORD_KEYS:
        raise ValueError(f"{where}: unknown key {sorted(bad)[0]!r}")
    identifier = record.get("id")
    has_point = "lon" in record or "lat" in record
    if identifier is None and not has_point:
        raise ValueError(f"{where}: give an id or a lon and lat inside the footprint")
    if identifier is not None:
        _text(identifier, where, "id")
    if has_point:
        for key, bound in (("lon", 180), ("lat", 90)):
            if not _number(record.get(key)) or abs(record[key]) > bound:
                raise ValueError(f"{where}: {key} must be a number within {bound} degrees")
    facts = {}
    if "year_built" in record:
        facts["year_built"] = _integer(record["year_built"], where, "year_built", *YEARS)
    for key in ("wall", "finish"):
        if key in record:
            value = _text(record[key], where, key).lower()
            facts[key] = ALIASES.get(value, value)
    if "renovated" in record:
        if not isinstance(record["renovated"], bool):
            raise ValueError(f"{where}: renovated must be true or false")
        facts["renovated"] = record["renovated"]
    if "renovated_year" in record:
        facts["renovated_year"] = _integer(record["renovated_year"], where, "renovated_year", *YEARS)
        if facts.get("renovated") is False:
            raise ValueError(f"{where}: renovated_year contradicts renovated false")
        facts.setdefault("renovated", True)
    if "floors" in record:
        facts["floors"] = _integer(record["floors"], where, "floors", 1, 200)
    if not facts:
        raise ValueError(f"{where}: no fact. Give at least one of {', '.join(FIELDS)}")
    named = record.get("status", {})
    if not isinstance(named, dict) or (bad := set(named) - set(FIELDS)):
        raise ValueError(f"{where}: status must be an object keyed by fact names ({', '.join(FIELDS)})")
    if bad := next((v for v in named.values() if v not in EVIDENCE), None):
        raise ValueError(f"{where}: unknown status {bad!r}. Known: {', '.join(EVIDENCE)}")
    origin = record.get("source")
    if origin is not None and origin not in sources:
        raise ValueError(f"{where}: source {origin!r} is not listed under sources")
    if "reference" in record:
        _text(record["reference"], where, "reference")
    statuses = {field: named.get(field, "Observed") for field in facts}
    if "renovated_year" in facts and "renovated_year" not in named:
        statuses["renovated_year"] = named.get("renovated", "Observed")
    if "renovated" in facts and "renovated" not in named and "renovated_year" in named:
        statuses["renovated"] = named["renovated_year"]
    for field in facts:
        facts[field] = dict(value=facts[field], status=statuses[field], **({"source": origin} if origin else {}))
    point = (record["lon"], record["lat"]) if has_point else None
    return dict(id=identifier, point=point, facts=facts)


class Facts:
    """A checked facts file: its sources and records, ready to match against footprints."""

    def __init__(self, document, source="building facts"):
        if not isinstance(document, dict) or document.get("version") != 1:
            raise ValueError(f"{source}: expected an object with version 1")
        if bad := set(document) - {"version", "sources", "records", "note"}:
            raise ValueError(f"{source}: unknown key {sorted(bad)[0]!r}")
        sources = document.get("sources", {})
        if not isinstance(sources, dict):
            raise ValueError(f"{source}: sources must be an object")
        for key, entry in sources.items():
            if not isinstance(entry, dict) or set(entry) - SOURCE_KEYS:
                raise ValueError(
                    f"{source} source {key!r}: expected an object with {', '.join(sorted(SOURCE_KEYS))}"
                )
            _text(entry.get("name"), f"{source} source {key!r}", "name")
        records = document.get("records")
        if not isinstance(records, list):
            raise ValueError(f"{source}: records must be a list")
        self.source = source
        self.sources = sources
        self.records = [_record(i, record, sources, source) for i, record in enumerate(records)]

    def match(self, features, bbox=None):
        """Merge the records onto the footprints: ({feature id: {fact: entry}}, report).

        A record with an `id` goes to that feature. Otherwise (or when the id names no footprint) its point must lie
        inside exactly one footprint. A record that matches none, or several, is counted and not applied. A point
        outside `bbox` belongs to another area and is counted as `outside`, not as unmatched. When several records
        reach one building the better status of a fact wins, then the later record."""
        shapes = [shape(f["geometry"]) for f in features]
        tree = STRtree(shapes)
        by_id = {f["id"]: i for i, f in enumerate(features)}
        found = {}
        report = Counter(records=len(self.records))
        for record in self.records:
            index = by_id.get(record["id"]) if record["id"] is not None else None
            if index is None and record["point"] is not None:
                x, y = record["point"]
                if bbox is not None and not (bbox[0] <= x <= bbox[2] and bbox[1] <= y <= bbox[3]):
                    report["outside"] += 1
                    continue
                hits = tree.query(Point(x, y), predicate="covered_by")
                if len(hits) > 1:
                    report["ambiguous"] += 1
                    continue
                index = int(hits[0]) if len(hits) else None
            if index is None:
                report["unmatched"] += 1
                continue
            report["matched"] += 1
            merged = found.setdefault(features[index]["id"], {})
            for field, entry in record["facts"].items():
                if field not in merged or EVIDENCE.index(entry["status"]) <= EVIDENCE.index(merged[field]["status"]):
                    merged[field] = entry
        report["buildings"] = len(found)
        return found, {key: report.get(key, 0) for key in ("records", "matched", "unmatched", "ambiguous", "outside", "buildings")}

    def credits(self, used):
        """Scene source credits for the sources behind the facts that were used."""
        credits = []
        for key in sorted(used):
            entry = self.sources[key]
            credit = dict(name=entry["name"], url=entry.get("url") or f"urn:tyaicoon:facts:{key}")
            if licence := entry.get("license") or entry.get("licence"):
                credit["license"] = licence
            if entry.get("retrieved"):
                credit["date"] = entry["retrieved"]
            credits.append(credit)
        return credits


def mapped_fact(props, field):
    """(value, status) the map already gives a building for a fact, or None."""
    if field == "wall":
        value = (props.get("finish") or {}).get("wall_material")
        return (value, MAPPED_STATUS) if value else None
    if field == "floors":
        value = props.get("floors")
        return (value, MAPPED_STATUS) if isinstance(value, int) and not isinstance(value, bool) else None
    if field == "year_built":
        value = props.get("year_built")
        if isinstance(value, int) and not isinstance(value, bool):
            return value, props.get("year_built_status") or MAPPED_STATUS
    return None


def resolve(props, entries):
    """The supplied facts that stand for a building: a fact from the file wins over the mapped one only when its
    status is at least as good (mapped tags count as Observed). In the order of FIELDS."""
    winners = {}
    for field in FIELDS:
        entry = entries.get(field) if entries else None
        if entry is None:
            continue
        mapped = mapped_fact(props, field)
        if mapped is not None and EVIDENCE.index(entry["status"]) > EVIDENCE.index(mapped[1]):
            continue
        winners[field] = entry
    return winners


def used_facts(winners, keys):
    """The supplied facts a rule read: those behind the rule facts named in its conditions."""
    return [field for key in keys for field in USED_BY.get(key, ()) if field in winners]


def record_year(props, winners, sources):
    """Where the engine and the game read the construction year: `year_built`, with its status and source."""
    entry = winners.get("year_built")
    if entry is None:
        return
    props["year_built"] = entry["value"]
    props["year_built_status"] = entry["status"]
    source = sources.get(entry.get("source"), {})
    if source.get("url"):
        props["year_source"] = source["url"]
    else:
        props.pop("year_source", None)


def load(path):
    return Facts(json.loads(path.read_text(encoding="utf-8")), path.name)


def load_for(context):
    """The facts named by `building_facts_file` in the configuration, else None."""
    name = context.config.get("building_facts_file")
    if not name:
        return None
    path = context.reference(name)
    return Facts(json.loads(path.read_text(encoding="utf-8")), str(name))


def metrics(features):
    """Buildings per supplied fact and status, from the facts the scene kept."""
    counts = {}
    for feature in features:
        for field, entry in (feature["properties"].get("fabric") or {}).get("facts", {}).items():
            counts.setdefault(field, Counter())[entry["status"]] += 1
    return {
        field: {status: counts[field][status] for status in EVIDENCE if counts[field][status]}
        for field in FIELDS
        if field in counts
    }
