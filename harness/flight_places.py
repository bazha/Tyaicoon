# SPDX-License-Identifier: GPL-3.0-or-later
"""Readable names for the airports a timetable refers to (docs/FLIGHT-DAY.md, "Place names").

`places_table` looks up the codes of a compiled timetable in the OurAirports `airports.csv` (public domain) and returns
one row per airport: city, country code, the airport's own name and, where a city has several airports with scheduled
services, a label that tells them apart. The table never holds an airport the timetable does not name. A code with no
match, or with more than one, gets no row: a name is never guessed. Nothing here uses the network.
"""

import json
import re
import unicodedata
from collections import defaultdict
from math import asin, cos, radians, sin, sqrt
from pathlib import Path

from .airports_inventory import ourairports_source, read_ourairports
from .context import write_json

COLUMNS = ("iata", "icao", "city", "country", "name", "label")
NAMESAKE_KM = 120.0              # an airport may carry the name of a place this near ("London Luton", in Luton)
TAIL = re.compile(r"[\s,]+(international\s+)?(airport|airfield|aerodrome)$", re.IGNORECASE)


def _fold(text):
    text = unicodedata.normalize("NFKD", text).casefold()
    return " ".join(re.findall(r"\w+", "".join(c for c in text if not unicodedata.combining(c))))


def _municipality(text):
    """The town of a municipality cell: "Paris (Orly, Val-de-Marne)" is Paris, "London, Essex" is London."""
    return re.split(r"[(,/]", text or "")[0].strip() or None


def _short(name):
    return TAIL.sub("", name).strip() or name


def _km(a, b):
    lon1, lat1, lon2, lat2 = map(radians, (*a, *b))
    h = sin((lat2 - lat1) / 2) ** 2 + cos(lat1) * cos(lat2) * sin((lon2 - lon1) / 2) ** 2
    return 12742 * asin(sqrt(min(1, h)))


def _position(row):
    return float(row["longitude_deg"]), float(row["latitude_deg"])


def _towns(rows):
    towns = defaultdict(list)
    for row in rows:
        town = _municipality(row["municipality"])
        if town:
            towns[row["iso_country"], _fold(town)].append((town, _position(row)))
    return towns


def _city(row, towns):
    """The place the airport is named for, when OurAirports lists that place nearby, else its municipality."""
    words = _short(row["name"]).replace("–", " ").replace("-", " ").split()
    for n in range(min(4, len(words)), 0, -1):
        for town, position in towns.get((row["iso_country"], _fold(" ".join(words[:n]))), ()):
            if _km(position, _position(row)) <= NAMESAKE_KM:
                return town
    return _municipality(row["municipality"])


def _label(row, city, shared):
    if not city or not shared:
        return None
    short = _short(row["name"])
    first, own = _fold(city).split(), _fold(short).split()
    if own == first:
        return None
    return short if first[0] in own else f"{city} {short}"


def referenced(schedule):
    """The IATA codes and the other codes a timetable names, without its own airport."""
    iata, icao = set(), set()
    for flight in schedule["flights"]:
        iata.add(flight.get("other_iata"))
        icao.update(flight.get(key) for key in ("other_airport", "origin", "destination"))
    return iata - {None}, icao - {None, schedule["airport"]}


def places_table(schedule, airports, overrides=None):
    """`(table, missing codes)`. `overrides` maps a code to {"city"?, "label"?, "name"?}, reviewed by the study."""
    overrides = overrides or {}
    for code, values in overrides.items():
        if not isinstance(values, dict) or not values or not set(values) <= {"city", "label", "name"} or not all(
            isinstance(v, str) and v.strip() for v in values.values()
        ):
            raise ValueError(f"Invalid place override {code}")
    iata, icao = referenced(schedule)
    active = [r for r in airports if r["type"] != "closed"]
    by_iata, by_icao = defaultdict(list), defaultdict(list)
    for row in active:
        if row["iata_code"] in iata:
            by_iata[row["iata_code"]].append(row)
        for code in {row["ident"], row.get("icao_code"), row.get("gps_code")} & icao:
            by_icao[code].append(row)

    def single(rows):
        served = [r for r in rows if r["scheduled_service"] == "yes"]
        rows = served or rows
        return rows[0] if len(rows) == 1 else None

    found, missing = {}, []
    for codes, table, column in ((iata, by_iata, 0), (icao, by_icao, 1)):
        for code in sorted(codes):
            row = single(table[code])
            if row is None:
                missing.append(code)
                continue
            entry = found.setdefault(row["ident"], [row, None, None])
            entry[column + 1] = entry[column + 1] or code
    towns = _towns(active) if found else {}
    cities = defaultdict(int)
    for row in active:
        if row["scheduled_service"] == "yes" and row["iata_code"] and row["type"].endswith("_airport"):
            cities[row["iso_country"], _fold(_city(row, towns) or "")] += 1
    rows = []
    for row, three, four in found.values():
        change = overrides.get(three) or overrides.get(four) or {}
        city = change.get("city") or _city(row, towns)
        shared = bool(city) and cities[row["iso_country"], _fold(city)] > 1
        name = change.get("name") or row["name"] or None
        rows.append([three, four, city, row["iso_country"] or None, name, change.get("label") or _label(row, city, shared)])
    rows.sort(key=lambda r: (r[0] or "", r[1] or ""))
    return dict(status="Derived", columns=list(COLUMNS), rows=rows), sorted(set(missing) - set(overrides))


def command(args):
    schedule = json.loads(args.week.read_text())
    if schedule.get("version") != 1 or not isinstance(schedule.get("flights"), list):
        raise ValueError("Expected a compiled timetable, version 1.")
    overrides = json.loads(args.overrides.read_text()) if args.overrides else None
    table, missing = places_table(schedule, read_ourairports(args.ourairports)["airports"], overrides)
    source = ourairports_source(args.ourairports, args.date)
    table["source"] = dict(url=source["url"], date=args.date, license=source["license"], attribution=source["name"],
                           sha256=source["files"]["airports.csv"])
    out = Path(args.out or args.week)
    write_json(out, schedule | dict(places=table))
    print(f"{len(table['rows'])} places in {out}")
    if missing:
        print("No name for " + ", ".join(missing))
