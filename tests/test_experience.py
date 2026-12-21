# SPDX-License-Identifier: GPL-3.0-or-later
import unittest

from harness import experience


class SeasonTest(unittest.TestCase):
    scene = {"bbox": [0, 0, 0.01, 0.01]}
    south = dict(spring="09-01", summer="12-01", autumn="03-01", winter="06-01")

    def test_calendar_is_optional_and_preserved_in_the_manifest(self):
        self.assertNotIn("seasons", experience.derive(self.scene))
        block = experience.derive(self.scene, {"seasons": self.south})
        experience.validate(block, self.scene)
        self.assertEqual(block["seasons"], self.south)
        self.assertEqual(block["origin"]["seasons"], "configured")

    def test_invalid_calendar(self):
        invalid = [None, {}, dict(self.south, fall="03-01")]
        for day in (3, "3-01", "02-29", "04-31", "W09-1", "06-01", "08-01"):
            invalid.append(dict(self.south, autumn=day))
        for starts in invalid:
            with self.subTest(starts=starts), self.assertRaisesRegex(ValueError, "experience.seasons"):
                experience.validate(experience.derive(self.scene, {"seasons": starts}), self.scene)


class WeatherTest(unittest.TestCase):
    scene = {"bbox": [0, 0, 0.01, 0.01]}
    snow = {"url": "/api/snow", "stations": ["00101", "00102"], "hours": 24, "attribution": "Synthetic"}

    def test_snow_feed_is_optional_and_preserved_in_the_manifest(self):
        self.assertNotIn("weather", experience.derive(self.scene))
        block = experience.derive(self.scene, {"weather": {"snow": self.snow}})
        experience.validate(block, self.scene)
        self.assertEqual(block["weather"], {"snow": self.snow})
        self.assertEqual(block["origin"]["weather"], "configured")

    def test_invalid_snow_feed(self):
        invalid = [None, {"rain": {}}, {"snow": {"stations": ["00101"]}}]
        for change in (
            {"stations": []},
            {"stations": "00101"},
            {"stations": [101]},
            {"stations": ["0101"]},
            {"stations": ["00101"] * 9},
            {"hours": 0},
            {"hours": "24"},
            {"interval": 60},
            {"colour": "white"},
            {"provider": "radar"},
            {"lat": 52.0},
            {"lat": 52.0, "lon": 21.0},
            {"provider": "open-meteo", "lat": 95, "lon": 21.0},
            {"provider": "open-meteo", "lat": True, "lon": 21.0},
        ):
            invalid.append({"snow": dict(self.snow, **change)})
        for weather in invalid:
            with self.subTest(weather=weather), self.assertRaisesRegex(ValueError, "experience.weather"):
                experience.validate(experience.derive(self.scene, {"weather": weather}), self.scene)

    def test_open_meteo_needs_no_address_or_stations(self):
        for snow in (
            {"provider": "open-meteo"},
            {"provider": "open-meteo", "lat": 53.84, "lon": 22.98, "hours": 3, "attribution": "Weather data by Open-Meteo.com"},
        ):
            with self.subTest(snow=snow):
                experience.validate(experience.derive(self.scene, {"weather": {"snow": snow}}), self.scene)
        with self.assertRaisesRegex(ValueError, "unknown stations"):
            snow = {"provider": "open-meteo", "stations": ["00101"]}
            experience.validate(experience.derive(self.scene, {"weather": {"snow": snow}}), self.scene)

    def test_report_alone_with_a_relative_url_a_station_id_and_hours_for_every_field(self):
        for report in (
            {"url": "/api/weather", "station": "vilniaus-ams", "hours": 2, "attribution": "Synthetic"},
            {"provider": "report", "url": "https://example.org/weather", "station": "00101",
             "hours": {"snow": 2, "other": 2}, "interval": 600, "source": "https://example.org/"},
            {"provider": "open-meteo", "lat": 50.0, "lon": 20.0, "hours": {"wind": 1}},
            {"provider": "open-meteo"},
        ):
            with self.subTest(report=report):
                block = experience.derive(self.scene, {"weather": {"report": report}})
                experience.validate(block, self.scene)
                self.assertEqual(block["weather"], {"report": report})
        both = {"snow": self.snow, "report": {"provider": "open-meteo"}}
        experience.validate(experience.derive(self.scene, {"weather": both}), self.scene)

    def test_invalid_report(self):
        report = {"url": "/api/weather", "station": "vilniaus-ams"}
        invalid = [{"report": None}, {"report": {}}, {"report": {"provider": "open-meteo", "stations": ["00101"]}}]
        for change in (
            {"url": ""},
            {"station": ""},
            {"station": "vilniaus ams"},
            {"station": 26730},
            {"provider": "radar"},
            {"hours": 0},
            {"hours": "2"},
            {"hours": {}},
            {"hours": {"fog": 2}},
            {"hours": {"snow": 100}},
            {"interval": 60},
            {"lat": 52.0},
            {"attribution": 1},
            {"colour": "grey"},
        ):
            invalid.append({"report": dict(report, **change)})
        for weather in invalid:
            with self.subTest(weather=weather), self.assertRaisesRegex(ValueError, "experience.weather"):
                experience.validate(experience.derive(self.scene, {"weather": weather}), self.scene)
