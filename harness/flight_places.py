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
UNPRINTABLE = {"Cc", "Cf", "Cs", "Co", "Zl", "Zp"}
# The city of airports whose record alone does not tell it: neither the municipality nor the airport's name leads to the
# city it serves. Checked by hand. Everything else goes by rule; a study corrects its own with --overrides.
CITIES = {
    # The municipality is a suburb or a village and the source lists nothing else in the city or on the island.
    "ACE": "Lanzarote", "ADB": "Izmir", "AOI": "Ancona", "ATH": "Athens", "BAY": "Baia Mare", "BEM": "Beni Mellal",
    "BWK": "Brač", "CHQ": "Chania", "CRV": "Crotone", "CUF": "Cuneo", "EAS": "San Sebastián", "KNO": "Medan", "LUG": "Lugano",
    "DJE": "Djerba", "EBL": "Erbil", "EDI": "Edinburgh", "EFL": "Kefalonia", "ESM": "Esmeraldas", "FMO": "Münster",
    "FUE": "Fuerteventura", "GJL": "Jijel", "HEA": "Herat", "IAR": "Yaroslavl", "IOM": "Isle of Man", "KGS": "Kos",
    "LLW": "Lilongwe", "LPA": "Gran Canaria", "MVD": "Montevideo", "NGO": "Nagoya", "NOC": "Knock", "OUD": "Oujda",
    "PAD": "Paderborn", "RMU": "Murcia", "SAG": "Shirdi", "SPX": "Cairo", "TZL": "Tuzla",
    # The name leads elsewhere or nowhere.
    "GOI": "Goa", "GOX": "Goa",                         # a state, not a town: Vasco da Gama and Mopa in the source
    "KUL": "Kuala Lumpur", "SZB": "Kuala Lumpur",       # Sepang and Subang
    "KUT": "Kutaisi",                                   # Kopitnari, a village; the name begins with a king
    "MFM": "Macau",                                     # Nossa Senhora do Carmo, a parish
    "PKC": "Petropavlovsk-Kamchatsky",                  # named for Yelizovo, the town beside it
    "TPE": "Taipei",                                    # Taoyuan
}
# English names of cities that the source also spells in the local language, so that two airports of one city share it.
ENGLISH = {
    ("AT", "wien"): "Vienna", ("BE", "antwerpen"): "Antwerp", ("BE", "bruxelles"): "Brussels", ("CH", "geneve"): "Geneva",
    ("CZ", "praha"): "Prague", ("DE", "frankfurt am main"): "Frankfurt", ("DE", "koln"): "Cologne",
    ("DE", "munchen"): "Munich", ("DE", "nurnberg"): "Nuremberg", ("DK", "kobenhavn"): "Copenhagen",
    ("ES", "sevilla"): "Seville", ("GR", "athina"): "Athens", ("IT", "firenze"): "Florence", ("IT", "genova"): "Genoa",
    ("IT", "milano"): "Milan", ("IT", "napoli"): "Naples", ("IT", "roma"): "Rome", ("IT", "torino"): "Turin",
    ("IT", "venezia"): "Venice", ("PL", "warszawa"): "Warsaw", ("PT", "lisboa"): "Lisbon", ("RO", "bucuresti"): "Bucharest",
    ("RS", "beograd"): "Belgrade", ("RU", "moskva"): "Moscow", ("SE", "goteborg"): "Gothenburg", ("UA", "kiev"): "Kyiv",
}


def printable(text):
    """Text for a page, the rule of `plainText` in game/src/flight-places.js: no control, format or separator characters."""
    return 0 < len(text) <= MAX_TEXT and not any(unicodedata.category(c) in UNPRINTABLE for c in text)


def _clean(text):
    """A cell of the source without the characters `printable` refuses; None when nothing is left or it is too long."""
    text = " ".join("".join(" " if unicodedata.category(c) in {"Cc", "Zl", "Zp"} else c for c in text or ""
                            if unicodedata.category(c) not in {"Cf", "Cs", "Co"}).split())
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

    A municipality of the source is where the airport lies or the city it serves. The name of an airport begins with its
    city, with a region or with a person. So a name is taken for the city only on evidence: the place is listed nearby and
    another scheduled airport serves it too, or it has more airports and heliports than the municipality, which the
    record mentions nowhere else. In doubt the municipality stays: it is what the source says.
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
            return observed if town or not lead else (lead, "Derived")
        same = _key(row["iso_country"], town)
        if not lead or _key(row["iso_country"], lead) == same:
            # The record's other names: "Milan Bergamo Airport", "Tokyo Narita Airport".
            other = self.other_name(row)
            return (self._leading(other, row), "Derived") if other else observed
        if self._near(self.served, lead, row):
            return lead, "Derived"
        said = f" {_fold(row['name'])} {_fold(row.get('keywords') or '')} "
        if f" {_fold(town)} " in said or len(self._near(self.towns, lead, row)) <= len(self._near(self.towns, town, row)):
            return observed
        return lead, "Derived"

    def other_name(self, row):
        """A keyword that names the airport for a city other than its municipality, which another airport serves too."""
        town = _key(row["iso_country"], _municipality(row["municipality"]) or "")
        for other in (row.get("keywords") or "").split(","):
            city = self._leading(other.strip(), row) if AIRPORT.search(other.strip()) else None
            if city and _key(row["iso_country"], city) != town and self._near(self.served, city, row):
                return other.strip()
        return None

    def of(self, row):
        """`(city, basis)`: Observed is the municipality of the source, Derived is by rule, Override is from a table here."""
        if row["ident"] not in self.known:
            override = CITIES.get(row["iata_code"])
            city, status = (override, "Override") if override else self._judge(row)
            english = ENGLISH.get((row["iso_country"], _fold(city or "")))
            self.known[row["ident"]] = (english, "Override") if english and english != city else (city, status)
        return self.known[row["ident"]]


def _label(row, city, shared, other=None):
    """What tells the airports of one city apart: "London Luton", "Milan Bergamo"."""
    if not city or not shared:
        return None
    short = _short(other or row["name"])
    words = _words(short)
    for n in range(min(4, len(words)), 0, -1):
        if _key(row["iso_country"], " ".join(words[:n])) == _key(row["iso_country"], city):
            # The local spelling at the beginning gives way to the city: "Milano Linate" is Milan Linate.
            if n == len(words):
                return None
            return short if _fold(" ".join(words[:n])) == _fold(city) else f"{city} {' '.join(words[n:])}"
    return short if _fold(city).split()[0] in _fold(short).split() else f"{city} {short}"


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
        label = change.get("label") or _clean(_label(row, city, shared, judge.other_name(row) if basis == "Derived" else None))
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
