# SPDX-License-Identifier: GPL-3.0-or-later
"""Fictional airports, and a table of real ones: tests/fixtures/ourairports-places.csv is an excerpt of the public domain
OurAirports airports.csv (2026-12, https://ourairports.com/data/), each airport below with the records near it that the rule reads."""

import csv
import io
import json
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

from harness import municipal
from harness.flight_places import CITIES, ENGLISH, LABELS, REVIEWED, places_table, printable

FIELDS = ("ident", "type", "name", "latitude_deg", "longitude_deg", "iso_country", "municipality", "scheduled_service",
          "icao_code", "gps_code", "iata_code", "keywords")


def airport(ident, iata, name, town, lat=50.0, lon=1.0, served="yes", kind="large_airport", keywords="", country="ZZ"):
    return dict(zip(FIELDS, (ident, kind, name, str(lat), str(lon), country, town, served, ident, ident, iata,
                             keywords)))


AIRPORTS = [
    airport("ZZAA", "QAA", "Sampleton North Airport", "Sampleton, Shire"),
    airport("ZZAB", "QAB", "Sampleton Mill International Airport", "Milltown", lat=50.3),
    airport("ZZAC", "QAC", "Old Admiral International Airport", "Sampleton (Quay)", lat=50.1),
    airport("ZZBA", "QBA", "Lakeford Airport", "Lakeford", lat=54),
    airport("ZZBB", "QBB", "Lakeford Hill Airport", "Hill", lat=10),
    airport("ZZCA", "QCA", "Nameless Strip", "", lat=20),
    airport("ZZDA", "QDA", "Twin One", "Twin"), airport("ZZDB", "QDA", "Twin Two", "Twin"),
    airport("ZZEA", "QEA", "Unused Airport", "Unused"),
    airport("ZZFA", "QFA", "Lakeford Pier Heliport", "Lakeford", lat=54, kind="heliport"),
]


def schedule(*codes):
    return dict(version=1, airport="ZZZZ", flights=[
        dict(direction="arrival", other_iata=iata, origin=icao, destination="ZZZZ") for iata, icao in codes])


# Code: the city, or the city and the label where it has several airports.
REAL = {
    "TIA": "Tirana", "LIL": "Lille", "TRS": "Trieste", "BNX": "Banja Luka", "ORN": "Oran", "LXA": "Lhasa", "KCZ": "Kochi", "CAY": "Cayenne",
    "NTL": "Newcastle", "HAU": "Haugesund", "KSU": "Kristiansund", "MOL": "Molde", "RLG": "Rostock", "TLN": "Toulon", "OGZ": "Vladikavkaz",
    "PTY": ("Panama City", "Panama City Tocumen"), "CCS": "Caracas", "LEJ": "Leipzig", "RZE": "Rzeszów", "OSR": "Ostrava", "KSF": "Kassel",
    "FEZ": "Fes", "USM": "Ko Samui", "BEN": "Benghazi", "MRU": "Mauritius", "SUV": "Suva", "BSL": "Basel", "CND": "Constanța",
    "ICN": ("Seoul", "Seoul Incheon"), "EZE": ("Buenos Aires", "Buenos Aires Ezeiza"), "DMK": ("Bangkok", "Bangkok Don Mueang"), "TQO": "Tulum",
    "BFI": ("Seattle", "Seattle King County"), "MSN": "Madison", "BJV": "Bodrum", "LTX": "Latacunga", "BGY": ("Milan", "Milan Bergamo"),
    "KUT": "Kutaisi", "MXP": ("Milan", "Milan Malpensa"), "LIN": ("Milan", "Milan Linate"), "STN": ("London", "London Stansted"),
    "LTN": ("London", "London Luton"), "TPE": ("Taipei", "Taipei Taoyuan"), "TSA": ("Taipei", "Taipei Songshan"),
    "FRA": ("Frankfurt", "Frankfurt"), "HHN": ("Frankfurt", "Frankfurt Hahn"), "CIA": ("Rome", "Rome Ciampino"), "FCO": ("Rome", "Rome Fiumicino"),
    "ORY": ("Paris", "Paris Orly"), "CDG": ("Paris", "Paris Charles de Gaulle"), "ZBR": "Chabahar", "HGI": "Itanagar", "YEI": "Bursa",
    "BVI": "Birdsville",
}


class FlightPlacesTests(unittest.TestCase):
    def rows(self, *codes, **options):
        table, missing = places_table(schedule(*codes), AIRPORTS, **options)
        return {r[0] or r[1]: r for r in table["rows"]}, missing

    def test_only_referenced_airports_and_one_row_for_both_codes(self):
        rows, missing = self.rows(("QBA", "ZZBA"), ("QBA", None), (None, "ZZCA"))
        self.assertEqual(sorted(rows), ["QBA", "ZZCA"])
        self.assertEqual(rows["QBA"], ["QBA", "ZZBA", "Lakeford", "ZZ", "Lakeford Airport", None, "Observed"])
        self.assertEqual(missing, [])

    def test_a_city_with_several_airports_gets_labels(self):
        rows, _ = self.rows(("QAA", None), ("QAB", None), ("QAC", None))
        self.assertEqual({r[2] for r in rows.values()}, {"Sampleton"})
        self.assertEqual([rows[c][5] for c in ("QAA", "QAB", "QAC")],
                         ["Sampleton North", "Sampleton Mill", "Sampleton Old Admiral"])

    def test_a_distant_namesake_and_unknown_or_ambiguous_codes_are_not_guessed(self):
        rows, missing = self.rows(("QBB", None), ("QCA", None), ("QDA", None), ("QXX", "ZZXX"))
        self.assertEqual(rows["QBB"][2], "Hill")
        self.assertIsNone(rows["QCA"][2])
        self.assertEqual(missing, ["QDA", "QXX", "ZZXX"])

    def test_reviewed_overrides(self):
        rows, _ = self.rows(("QBB", None), overrides={"QBB": {"city": "Lakeford", "label": "Lakeford Hill"}})
        self.assertEqual(rows["QBB"][2:], ["Lakeford", "ZZ", "Lakeford Hill Airport", "Lakeford Hill", "Override"])
        with self.assertRaises(ValueError):
            self.rows(("QBB", None), overrides={"QBB": {"country": "QQ"}})
        for bad in ("a\u202eb", "a\u2028b", "a\u0085b", "a\nb", "a\u200bb", "x" * 121):
            with self.assertRaises(ValueError):
                self.rows(("QBB", None), overrides={"QBB": {"city": bad}})

    def cities(self, *airports):
        """The name, label and basis of each airport of a fictional country."""
        table, _ = places_table(schedule(*((a["iata_code"], None) for a in airports if a["iata_code"])), list(airports))
        return {r[0]: (r[2], r[5], r[6]) for r in table["rows"]}

    def test_a_region_a_person_or_a_suburb_in_the_name_does_not_replace_the_city(self):
        found = self.cities(
            # Named for a person that is also a village nearby, for a county, for a volcano and for the suburb it lies in.
            airport("Z1", "QRA", "Mihal Sample International Airport", "Portville", keywords="Portville"),
            airport("Z2", None, "Mihal Sample Strip", "Mihal Sample", kind="small_airport"),
            *[airport(f"Z2{i}", None, "Pad", "Portville", kind="heliport") for i in range(3)],
            airport("Z3", "QRB", "Dane County Regional Airport", "Maddock", lat=20),
            airport("Z4", None, "Dane Strip", "Dane", lat=20.1, kind="small_airport"),
            airport("Z5", "QRC", "Edgeton International Airport", "Capital (Edgeton)", lat=30),
            *[airport(f"Z6{i}", None, "Pad", "Edgeton", lat=30, kind="heliport") for i in range(5)])
        self.assertEqual(found, {"QRA": ("Portville", None, "Observed"), "QRB": ("Maddock", None, "Observed"),
                                 "QRC": ("Capital", None, "Observed")})

    def test_a_village_gives_way_to_the_city_the_airport_is_named_for(self):
        found = self.cities(
            airport("Z1", "QRA", "Zagora Admiral International Airport", "Little Field"),
            airport("Z2", None, "Pad", "Zagora", kind="heliport"), airport("Z3", None, "Pad", "Zagora", kind="heliport"),
            # Only the record's other names tell the city.
            airport("Z4", "QRB", "The Painter International Airport", "Orion (BG)", lat=20, keywords="Orion Airport, Tilan Orion Airport"),
            airport("Z5", "QRC", "Tilan Airport", "Tilan", lat=20.2), airport("Z6", "QRD", "Quarry Airport", "Quarry", lat=30))
        self.assertEqual(found["QRA"], ("Zagora", None, "Derived"))
        self.assertEqual(found["QRB"], ("Tilan", "Tilan Orion", "Derived"))
        self.assertEqual(found["QRD"], ("Quarry", None, "Observed"))

    def test_the_municipality_in_the_name_or_the_keywords_does_not_beat_the_city_the_name_begins_with(self):
        pads = lambda ident, town, lat, n: [airport(f"{ident}{i}", None, "Pad", town, lat=lat, kind="heliport") for i in range(n)]
        found = self.cities(
            airport("Z1", "QRA", "Tiran International Airport", "Rinasa", keywords="Rinasa Airport"), *pads("P1", "Tiran", 50, 1),
            airport("Z2", "QRB", "Rostok-Lage Airport", "Lage", lat=20), *pads("P2", "Rostok", 20, 1), *pads("P3", "Lage", 20, 4),
            airport("Z3", "QRC", "Lisle Airport", "Lesk", lat=30), *pads("P4", "Lisle", 30, 1), *pads("P5", "Lesk", 30, 1),
            airport("Z4", "QRD", "Outpost Airport", "", lat=40), airport("Z5", "QRE", "Old General Whoever Airport", "", lat=60))
        self.assertEqual(found, {"QRA": ("Tiran", None, "Derived"), "QRB": ("Rostok", None, "Derived"), "QRC": ("Lisle", None, "Derived"),
                                 "QRD": ("Outpost", None, "Derived"), "QRE": (None, None, None)})

    def test_labels_are_the_city_and_what_tells_its_airports_apart(self):
        found = self.cities(*[airport(f"Z{i}", f"QR{chr(65 + i)}", name, "Sampleton") for i, name in enumerate((
            "Sampleton-Hill Airport", "Quarry–G. B. Painter International Airport", "Sampleton International Airport", "Old Mill International Airport - Admiral Whoever",
            "Sampleton Fort-Worth Regional Airport", "Governor Longname Verylongname Thirdname Airport"))])
        self.assertEqual([found[f"QR{c}"][1] for c in "ABCDEF"],
                         ["Sampleton Hill", "Sampleton Quarry", None, "Sampleton Old Mill", "Sampleton Fort-Worth", "Sampleton Governor Longname"])

    def test_real_airports_that_were_named_wrong_once(self):
        with (Path(__file__).parent / "fixtures" / "ourairports-places.csv").open(newline="", encoding="utf-8") as stream:
            rows = list(csv.DictReader(stream))
        table, missing = places_table(schedule(*((code, None) for code in REAL)), rows)
        self.assertEqual(missing, [])
        self.assertEqual({r[0]: r[2] if r[5] is None else (r[2], r[5]) for r in table["rows"]}, REAL)

    def test_the_reviewed_table(self):
        self.assertTrue(all(len(code) == 3 and code.isupper() and printable(city) for code, city in CITIES.items()))
        self.assertTrue(all(str(group) in REVIEWED["why"] for _, group in REVIEWED["cities"].values()))
        self.assertEqual(list(CITIES), sorted(CITIES))
        self.assertTrue(all(printable(label) for label in LABELS.values()))
        self.assertTrue(all(local == local.lower() and local.isascii() and english for (_, local), english in ENGLISH.items()))

    def test_two_spellings_are_one_city(self):
        found = self.cities(
            airport("Z1", "QRA", "Milan Field International Airport", "Ferro (VA)", country="IT"),
            airport("Z2", "QRB", "Milano Lake Airport", "Segro (MI)", country="IT", lat=50.1),
            airport("Z3", None, "Pad", "Milano", country="IT", kind="heliport"),
            airport("Z4", "QRC", "Venice Sample Airport", "Venezia (VE)", country="IT", lat=52))
        self.assertEqual(found, {"QRA": ("Milan", "Milan Field", "Override"), "QRB": ("Milan", "Milan Lake", "Override"),
                                 "QRC": ("Venice", None, "Override")})

    def test_characters_a_page_must_not_get_are_dropped_from_the_source(self):
        found = self.cities(airport("Z1", "QRA", "Sam\u202eple Airport", "Sam\u200bple\u2028Town"))
        self.assertEqual(found["QRA"][0], "Sample Town")

    def test_the_text_rule_is_that_of_the_game(self):
        fixture = Path(__file__).parents[1] / "game" / "tests" / "fixtures" / "plain-text.json"
        for text, shown in json.loads(fixture.read_text()):
            with self.subTest(text=ascii(text)):
                self.assertEqual(printable(text), shown)

    def test_command_updates_a_timetable(self):
        with tempfile.TemporaryDirectory() as folder:
            folder = Path(folder)
            with (folder / "airports.csv").open("w", newline="") as stream:
                writer = csv.DictWriter(stream, FIELDS)
                writer.writeheader()
                writer.writerows(AIRPORTS)
            week, out = folder / "flights.json", folder / "named.json"
            week.write_text(json.dumps(schedule(("QBA", "ZZBA"), ("QXX", None))))
            output = io.StringIO()
            with redirect_stdout(output):
                municipal.main(["flight-places", str(week), "--ourairports", str(folder), "--date", "2026-01-02", "--out", str(out)])
            result = json.loads(out.read_text())
            self.assertEqual(len(result["places"]["rows"]), 1)
            self.assertEqual(result["places"]["source"]["license"], "Public domain")
            self.assertEqual(len(result["flights"]), 2)
            self.assertNotIn("places", json.loads(week.read_text()))
            self.assertIn("QXX", output.getvalue())


if __name__ == "__main__":
    unittest.main()
