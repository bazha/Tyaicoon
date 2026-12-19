# SPDX-License-Identifier: GPL-3.0-or-later
import json
import pickle
import tempfile
import unittest
from pathlib import Path

from harness.context import area, recording_profile_reads, unread_profile_keys


def fictional_profile(folder, **extra):
    """A small synthetic area profile in its own folder."""
    profile = dict(
        id="fictional-quay",
        title="Fictional Quay",
        bbox=[10.0, 50.0, 10.01, 50.01],
        osm_file="quay.osm",
        tile_size_m=125,
        **extra,
    )
    path = Path(folder) / "area.json"
    path.write_text(json.dumps(profile))
    return path


class ProfileReadsTest(unittest.TestCase):
    def test_lookups_are_recorded_present_or_absent(self):
        with tempfile.TemporaryDirectory() as folder, recording_profile_reads() as reads:
            profile = area(str(fictional_profile(folder)))
            profile.get("tile_size_m")
            profile.get("stories_file")
            "transit" in profile
        self.assertTrue({"id", "bbox", "title", "tile_size_m", "stories_file", "transit"} <= reads)
        self.assertNotIn("osm_file", reads)

    def test_outside_a_recording_area_returns_a_plain_dict(self):
        with tempfile.TemporaryDirectory() as folder:
            self.assertIs(type(area(str(fictional_profile(folder)))), dict)

    def test_a_copy_does_not_count_as_reading_every_key(self):
        with tempfile.TemporaryDirectory() as folder, recording_profile_reads() as reads:
            profile = area(str(fictional_profile(folder)))
            copied = dict(profile)
            restored = pickle.loads(pickle.dumps(profile))
        self.assertEqual(copied, restored)
        self.assertIs(type(restored), dict)
        self.assertNotIn("osm_file", reads)

    def test_a_misspelt_key_is_reported_with_the_key_the_code_asked_for(self):
        profile = {"id": "x", "_directory": "/tmp", "tile_size_mm": 125, "stories_flie": "s.json", "spare": 1}
        reads = {"id", "tile_size_m", "stories_file"}
        self.assertEqual(
            unread_profile_keys(profile, reads),
            [("tile_size_mm", "tile_size_m"), ("stories_flie", "stories_file"), ("spare", None)],
        )

    def test_private_and_derived_keys_are_not_reported(self):
        profile = {"id": "x", "_directory": "/tmp", "monuments_file": "m.json", "monuments": [], "road_views": []}
        self.assertEqual(unread_profile_keys(profile, {"id", "monuments_file"}), [])


if __name__ == "__main__":
    unittest.main()
