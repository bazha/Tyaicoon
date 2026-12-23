# SPDX-License-Identifier: GPL-3.0-or-later
"""Readable names for the airports a timetable refers to (docs/FLIGHT-DAY.md, "Place names").

`places_table` looks up the codes of a compiled timetable in the OurAirports `airports.csv` (public domain) and returns
one row per airport: city, country code, the airport's own name and, where a city has several airports with scheduled
services, a label that tells them apart. The table never holds an airport the timetable does not name. A code with no
match, or with more than one, gets no row: a name is never guessed. `basis` tells where the city comes from. Nothing here
uses the network.
"""

import json
import re
import unicodedata
from collections import defaultdict
from math import asin, cos, radians, sin, sqrt
from pathlib import Path

from .airports_inventory import ourairports_source, read_ourairports
from .context import write_json

COLUMNS = ("iata", "icao", "city", "country", "name", "label", "basis")
NAMESAKE_KM = 120.0              # how far the city an airport is named for may be ("London Luton", in Luton)
TAIL = re.compile(r"[\s,]+(international\s+)?(airport|airfield|aerodrome)\b.*$", re.IGNORECASE)
AIRPORT = re.compile(r"\b(airport|airfield|aerodrome)$", re.IGNORECASE)
MAX_TEXT = 120
MAX_OWN = 22                     # characters that tell an airport from the others of its city
PLAIN = {"international", "airport", "airfield", "intl", "taiwan", "domestic", "regional", "municipal",
         "terminal"}                     # tell nothing apart
ARTICLES = {"al", "at", "da", "de", "del", "do", "el", "la", "le", "of"}
UNPRINTABLE = {"Cc", "Cf", "Cs", "Co", "Zl", "Zp"}
# Letters, marks and symbols that show nothing: fillers, the empty Braille pattern, joiners and variation selectors.
BLANK = re.compile("[\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u2800\u3164\ufe00-\ufe0f\uffa0\U000e0100-\U000e01ef]")
# Reviewed names (airport_cities.json): the city of airports whose record does not lead to it, and the English names of cities
# the source also spells in the local language, so that two airports of one city share it. A study corrects its own with --overrides.
REVIEWED = json.loads(Path(__file__).with_name("airport_cities.json").read_text(encoding="utf-8"))
CITIES = {code: city for code, (city, _) in REVIEWED["cities"].items()}
LABELS = REVIEWED["labels"]
ENGLISH = {(country, local): english for country, local, english in REVIEWED["english"]}


def _hidden(char):
    return unicodedata.category(char) in UNPRINTABLE or bool(BLANK.match(char))


def printable(text):
    """Text for a page, the rule of `plainText` in game/src/flight-places.js: up to MAX_TEXT code points, at least one of them
    not a space, and no control, format, separator or invisible characters."""
    return len(text) <= MAX_TEXT and not any(map(_hidden, text)) and any(unicodedata.category(c) != "Zs" for c in text)


def _clean(text):
    """A cell of the source without the characters `printable` refuses; None when nothing is left or it is too long."""
    text = " ".join("".join(" " if unicodedata.category(c) in {"Cc", "Zl", "Zp"} else c for c in text or ""
                            if unicodedata.category(c) in {"Cc", "Zl", "Zp"} or not _hidden(c)).split())
    return text if printable(text) else None


def _fold(text):
    text = unicodedata.normalize("NFKD", text).casefold()
    return " ".join(re.findall(r"\w+", "".join(c for c in text if not unicodedata.combining(c))))


def _key(country, name):
    """One key for the spellings of a city."""
    fold = _fold(name)
    return country, _fold(ENGLISH.get((country, fold), fold))


def _municipality(text):
    """The town of a municipality cell: "Paris (Orly, Val-de-Marne)" is Paris, "London, Essex" is London."""
    return re.split(r"[(,/]", text or "")[0].strip() or None


def _serves(text):
    """Whether the cell names a city and, in brackets, the place where the airport lies: "Buenos Aires (Ezeiza)". Then the
    city is stated. Two capitals are a province: "Segrate (MI)"."""
    inside = re.search(r"\(([^)]*)\)?", text or "")
    return bool(inside and not re.fullmatch(r"[A-Z]{2}", inside[1].strip()))


def _short(name):
    return TAIL.sub("", name).strip() or name


def _km(a, b):
    lon1, lat1, lon2, lat2 = map(radians, (*a, *b))
    h = sin((lat2 - lat1) / 2) ** 2 + cos(lat1) * cos(lat2) * sin((lon2 - lon1) / 2) ** 2
    return 12742 * asin(sqrt(min(1, h)))


def _position(row):
    return float(row["longitude_deg"]), float(row["latitude_deg"])


def _words(name):
    return re.sub(r"[–—/-]", " ", _short(name)).split()


class Cities:
    """Which city each airport serves.

    A municipality of the source is where the airport lies or the city it serves, and the name of an airport begins with its
    city, with a region or with a person. The name's place is taken for the city when the source lists it nearby and one of
    these holds: another scheduled airport serves it, the name goes on with the municipality ("Rostock-Laage"), or the
    municipality has no more airports and heliports than it. Otherwise the municipality stays, as the source says it.
    Airports for which this is wrong are in the reviewed table.
    """

    def __init__(self, rows):
        self.towns, self.served = defaultdict(list), defaultdict(list)
        self.rows = [r for r in rows if r["type"] != "closed"]
        for row in self.rows:
            town, country = _municipality(row["municipality"]), row["iso_country"]
            if town:
                self.towns[_key(country, town)].append((town, row["ident"], _position(row)))
            if row["scheduled_service"] == "yes" and row["iata_code"]:
                words, names = _words(row["name"]), {_key(country, town)} if town else set()
                names |= {_key(country, " ".join(words[:n])) for n in range(1, min(4, len(words)) + 1)}
                for name in names:
                    self.served[name].append((row["ident"], _position(row)))
        self.known = {}

    def _near(self, table, name, row):
        """The other airports of a place within reach."""
        return [e for e in table.get(_key(row["iso_country"], name), ())
                if e[-2] != row["ident"] and _km(e[-1], _position(row)) <= NAMESAKE_KM]

    def _leading(self, name, row, listed=True):
        """The longest beginning of a name that is a place nearby."""
        words = _words(name)
        for n in range(min(4, len(words)), 0, -1):
            if n < len(words) and _fold(words[n]) == "county":
                continue
            found = self._near(self.towns if listed else self.served, " ".join(words[:n]), row)
            if found:
                return found[0][0] if listed else " ".join(words[:n])
        return None

    def _judge(self, row):
        town = _municipality(row["municipality"])
        observed = (town, "Observed" if town else None)
        lead = self._leading(row["name"], row)
        if not town or _serves(row["municipality"]):
            if town:
                return observed
            # Without a municipality the airport's own short name is that of its place: "Birdsville Airport".
            short = _short(row["name"])
            own = short if short != row["name"] and len(short.split()) <= 2 else None
            return (lead or own, "Derived") if lead or own else observed
        same = _key(row["iso_country"], town)
        if not lead or _key(row["iso_country"], lead) == same:
            # The record's other names: "Milan Bergamo Airport", "Tokyo Narita Airport".
            other = self.other_name(row)
            return (self._leading(other, row), "Derived") if other else observed
        if self._near(self.served, lead, row):
            return lead, "Derived"
        rest = f" {_fold(' '.join(_words(row['name'])[len(lead.split()):]))} "
        if f" {_fold(town)} " in rest or len(self._near(self.towns, lead, row)) >= len(self._near(self.towns, town, row)):
            return lead, "Derived"
        return observed

    def other_name(self, row):
        """A keyword that names the airport for a city other than its municipality, which another airport serves too."""
        town = _key(row["iso_country"], _municipality(row["municipality"]) or "")
        for other in (row.get("keywords") or "").split(","):
            city = self._leading(other.strip(), row) if AIRPORT.search(other.strip()) else None
            if city and _key(row["iso_country"], city) != town and self._near(self.served, city, row):
                return other.strip()
        return None

    def led_by(self, row):
        """The other name of an airport whose own name does not tell its city."""
        return None if row["iata_code"] in CITIES or self._leading(row["name"], row) else self.other_name(row)

    def of(self, row):
        """`(city, basis)`: Observed is the municipality of the source, Derived is by rule, Override is from a table here."""
        if row["ident"] not in self.known:
            override = CITIES.get(row["iata_code"])
            city, status = (override, "Override") if override else self._judge(row)
            english = ENGLISH.get((row["iso_country"], _fold(city or "")))
            self.known[row["ident"]] = (english, "Override") if english and english != city else (city, status)
        return self.known[row["ident"]]


def _label(row, city, shared, other=None):
    """What tells the airports of one city apart, as short as it can be: "London Luton", "Rome Ciampino"."""
    if not city or not shared:
        return None
    key = _key(row["iso_country"], city)
    # Only the first of several names: "Ciampino–G. B. Pastine", "Ezeiza International Airport - Ministro Pistarini".
    for name in re.split(r"\s[–—-]\s|[–—/(\"]", other or row["name"]):
        parts = re.split(r"(\s+|-)", name.strip())           # words at the even places, what joins them between
        words, joins = parts[::2], ["", *parts[1::2]]
        # The city goes from the beginning, also in the local language: "Milano Linate" is Milan Linate.
        for n in range(len(words), 0, -1):
            if _key(row["iso_country"], " ".join(words[:n])) == key:
                words, joins = words[n:], joins[n:]
                break
        inside = _fold(city).split()
        own = [(w, j) for w, j in zip(words, joins) if _fold(w) and _fold(w) not in inside]
        while own and _fold(own[0][0]) in PLAIN:
            own.pop(0)
        text = ""
        for word, join in own:
            if text and len(text) + len(join) + len(word) > MAX_OWN:
                break
            if _fold(word) not in PLAIN:
                text += (join if text else "") + word
        while text and _fold(text.split()[-1]) in ARTICLES:
            text = text[:-len(text.split()[-1])].strip()
        if text:
            return f"{city} {text}"
    return None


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
            isinstance(v, str) and v.strip() and printable(v) for v in values.values()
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
    judge = Cities(active if found else [])
    cities = defaultdict(int)
    for row in active:
        if row["scheduled_service"] == "yes" and row["iata_code"] and row["type"].endswith("_airport"):
            cities[_key(row["iso_country"], judge.of(row)[0] or "")] += 1
    rows = []
    for row, three, four in found.values():
        change = overrides.get(three) or overrides.get(four) or {}
        city, basis = judge.of(row)
        if change.get("city"):
            city, basis = change["city"], "Override"
        city = _clean(city)
        shared = bool(city) and cities[_key(row["iso_country"], city)] > 1
        label = change.get("label") or (LABELS.get(row["iata_code"]) if shared else None) or _clean(_label(row, city, shared, judge.led_by(row)))
        rows.append([three, four, city, row["iso_country"] or None, change.get("name") or _clean(row["name"]), label,
                     basis if city else None])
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
