# SPDX-License-Identifier: GPL-3.0-or-later
"""Fictional airports only."""

import csv
import io
import json
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

from harness import municipal
from harness.flight_places import places_table

FIELDS = ("ident", "type", "name", "latitude_deg", "longitude_deg", "iso_country", "municipality", "scheduled_service",
          "icao_code", "gps_code", "iata_code")


def airport(ident, iata, name, town, lat=50.0, lon=1.0, served="yes", kind="large_airport"):
    return dict(zip(FIELDS, (ident, kind, name, str(lat), str(lon), "ZZ", town, served, ident, ident, iata)))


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


class FlightPlacesTests(unittest.TestCase):
    def rows(self, *codes, **options):
        table, missing = places_table(schedule(*codes), AIRPORTS, **options)
        return {r[0] or r[1]: r for r in table["rows"]}, missing

    def test_only_referenced_airports_and_one_row_for_both_codes(self):
        rows, missing = self.rows(("QBA", "ZZBA"), ("QBA", None), (None, "ZZCA"))
        self.assertEqual(sorted(rows), ["QBA", "ZZCA"])
        self.assertEqual(rows["QBA"], ["QBA", "ZZBA", "Lakeford", "ZZ", "Lakeford Airport", None])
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
        self.assertEqual(rows["QBB"][2:], ["Lakeford", "ZZ", "Lakeford Hill Airport", "Lakeford Hill"])
        with self.assertRaises(ValueError):
            self.rows(("QBB", None), overrides={"QBB": {"country": "QQ"}})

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
