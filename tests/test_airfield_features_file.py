# SPDX-License-Identifier: GPL-3.0-or-later
"""`airfield.features_file`: a city's local airfield features (a fictional airfield, a fictional supplement)."""

import json
import math
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from harness import airfield_features as af
from harness import airfield_network as an
from harness import airfield_objects as ao
from harness.geography_osm import _document

LON0, LAT0 = -2.0, 39.0
KX, KY = 111320 * math.cos(math.radians(LAT0)), 110574.0


def lonlat(x, y):
    return [round(LON0 + x / KX, 7), round(LAT0 + y / KY, 7)]


def osm():
    """Origin (-2.0, 39.0), metres east and north. A runway, a taxilane at y=-100, an apron, a terminal to the south and a
    stand node n20 with ref 3 at (0, -150) that is mapped 15 m beyond the real nose wheel stop (the supplement moves it)."""
    nodes, ways = [], []

    def n(i, x, y, tags=""):
        lon, lat = lonlat(x, y)
        nodes.append(f'<node id="{i}" lat="{lat}" lon="{lon}">{tags}</node>')

    def w(i, refs, tags):
        ways.append(f'<way id="{i}">' + "".join(f'<nd ref="{r}"/>' for r in refs) +
                    "".join(f'<tag k="{k}" v="{v}"/>' for k, v in tags.items()) + "</way>")

    points = ((-500, 0), (500, 0), (-100, -100), (100, -100), (-120, -60), (120, -60), (120, -230), (-120, -230),
              (-100, -230), (100, -230), (100, -200), (-100, -200))
    for i, (x, y) in enumerate(points):
        n(i + 1, x, y)
    n(20, 0, -150, '<tag k="aeroway" v="parking_position"/><tag k="ref" v="3"/>')
    w(100, [1, 2], {"aeroway": "runway", "width": "45"})
    w(101, [3, 4], {"aeroway": "taxilane"})
    w(102, [5, 6, 7, 8, 5], {"aeroway": "apron"})
    w(103, [9, 10, 11, 12, 9], {"aeroway": "terminal", "building": "terminal"})
    return '<?xml version="1.0"?><osm version="0.6">' + "".join(nodes + ways) + "</osm>"


def supplement(**more):
    """A bridge for stand 3 (rotunda at the terminal, cab at the stand end) and the stop 15 m nearer the taxilane."""
    return {
        "type": "FeatureCollection", "name": "Fictional field",
        "features": [
            {"type": "Feature", "properties": {"id": "lab-pbb-3", "tags": {"aeroway": "jet_bridge", "ref": "3"}, "stand": "3",
                                               "status": {"position": "estimated", "stand": "derived"}, "note": "a made-up bridge"},
             "geometry": {"type": "LineString", "coordinates": [lonlat(6, -200), lonlat(6, -165)]}},
            {"type": "Feature", "properties": {"id": "lab-stop-3", "tags": {"aeroway": "parking_position", "ref": "3"},
                                               "replaces": ["n20", "n999"], "status": {"position": "observed"}},
             "geometry": {"type": "Point", "coordinates": lonlat(0, -135)}},
        ], **more}


class Fixture:
    def __init__(self, folder, features_file=None, document=None, text=None):
        self.folder = Path(folder)
        (self.folder / "district.osm").write_text(osm())
        if document is not None:
            (self.folder / "supplement.geojson").write_text(json.dumps(document))
        if text is not None:
            (self.folder / "supplement.geojson").write_text(text)
        airfield = {"equipment_share": 0.0}
        if features_file:
            airfield["features_file"] = features_file
        self.context = SimpleNamespace(config=dict(osm_file="district.osm", airfield=airfield, _directory=str(self.folder)),
                                       bbox=[-2.01, 38.99, -1.99, 39.01], reference=lambda name: self.folder / name)
        self.document = _document(self.folder / "district.osm")
        self.metres = lambda lon, lat: ((lon - LON0) * KX, (lat - LAT0) * KY)
        self.wgs84 = lambda x, y: (LON0 + x / KX, LAT0 + y / KY)

    def features(self):
        return af.from_extract(self.context, *self.document, self.metres)

    def layer(self):
        return ao.object_layer(self.context, self.document, self.metres, self.wgs84)

    def stands(self):
        """The published stands of the taxi network as dicts (the first airfield)."""
        block = an.network_layer(self.context, self.document, self.metres, [LON0, LAT0])["airfields"]
        airfield = block[0] if isinstance(block, list) else next(iter(block.values()))
        cols = airfield["stands"]["cols"]
        return [dict(zip(cols, row)) for row in airfield["stands"]["rows"]]


class FeaturesFileTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.folder = self.directory.name

    def test_without_the_key_nothing_changes(self):
        plain = Fixture(self.folder).features()
        self.assertEqual([(f.id, f.role) for f in plain if f.role in ("stand", "jet_bridge")], [("n20", "stand")])
        again = Fixture(self.folder, document=supplement()).features()          # the file is there but the key is not
        self.assertEqual([(f.id, f.role, f.tags, f.geometry.wkb) for f in plain], [(f.id, f.role, f.tags, f.geometry.wkb) for f in again])
        self.assertFalse([f for f in plain if "x-supplement" in f.tags])

    def test_the_supplement_adds_its_features_with_their_own_ids_and_statuses_and_replaces_the_listed_ones(self):
        features = Fixture(self.folder, "supplement.geojson", supplement()).features()
        by = {f.id: f for f in features}
        self.assertNotIn("n20", by)                                             # replaced; n999 is not in the extract: ignored
        self.assertEqual(by["lab-stop-3"].role, "stand")
        self.assertEqual(by["lab-pbb-3"].role, "jet_bridge")
        self.assertEqual(by["lab-pbb-3"].tags["x-supplement"], "supplement.geojson")
        self.assertEqual(by["lab-pbb-3"].tags["x-status-position"], "Estimated")
        self.assertEqual(by["lab-pbb-3"].tags["x-status-stand"], "Derived")
        self.assertEqual(by["lab-stop-3"].tags["x-status-position"], "Observed")
        self.assertEqual(by["lab-pbb-3"].tags["aeroway"], "jet_bridge")
        x, y = by["lab-stop-3"].geometry.x, by["lab-stop-3"].geometry.y
        self.assertAlmostEqual(x, 0.0, delta=0.05)
        self.assertAlmostEqual(y, -135.0, delta=0.05)
        self.assertEqual([f.id for f in features], sorted((f.id for f in features), key=af._order))   # the order is by id, as ever

    def test_the_stand_moves_and_becomes_a_contact_stand_in_the_network_and_the_service_table(self):
        plain = Fixture(self.folder)
        stand = plain.stands()[0]
        self.assertEqual((stand["id"], stand["bridge"]), ("n20", 0))
        self.assertEqual(round(stand["z"]), 150)   # z points south
        self.assertNotIn("bridges", json.dumps(plain.layer()["service"]["bridges"]["rows"]))
        self.assertEqual(plain.layer()["service"]["bridges"]["rows"], [])
        with_file = Fixture(self.folder, "supplement.geojson", supplement())
        stands = with_file.stands()
        self.assertEqual(len(stands), 1)
        stand = stands[0]
        self.assertEqual((stand["id"], stand["bridge"]), ("lab-stop-3", 1))
        self.assertAlmostEqual(stand["z"], 135.0, delta=0.1)
        self.assertEqual(stand["ref"], "3")
        layer = with_file.layer()
        service = layer["service"]
        self.assertEqual([b[:2] for b in service["bridges"]["rows"]], [["lab-stop-3", "jetbridge-lab-pbb-3"]])
        self.assertEqual({r[0] for r in service["rows"]}, {"lab-stop-3"})
        self.assertEqual(service["summary"]["contact"], 1)
        row = next(r for r in layer["rows"] if r[3] == ao.KINDS.index("jetbridge"))
        self.assertEqual(row[0], "jetbridge-lab-pbb-3")
        self.assertEqual(ao.STATUSES[row[8]], "Estimated")                       # the supplement's own status of the bridge
        self.assertEqual(ao.STATUSES[row[9]], "Derived")

    def test_a_feature_outside_the_window_is_not_added_but_what_it_replaces_is_left_out(self):
        document = supplement()
        far = [lonlat(5000, 5000), lonlat(5000, 5030)]
        document["features"].append({"type": "Feature", "properties": {"id": "lab-far", "tags": {"aeroway": "jet_bridge"}},
                                     "geometry": {"type": "LineString", "coordinates": far}})
        features = Fixture(self.folder, "supplement.geojson", document).features()
        self.assertNotIn("lab-far", {f.id for f in features})
        self.assertIn("lab-pbb-3", {f.id for f in features})

    def test_a_stage_that_reads_airfield_features_depends_on_the_file(self):
        from harness.stages import Recorder, _file_label

        fixture = Fixture(self.folder, "supplement.geojson", supplement())
        fixture.context.records = {}
        fixture.context.fetch = lambda *a, **k: None
        with Recorder(fixture.context) as recorder:
            af.from_extract(fixture.context, *fixture.document, fixture.metres)
        path = (Path(self.folder) / "supplement.geojson").resolve()
        self.assertIn(str(path), {str(Path(p).resolve()) for p in recorder.files})
        self.assertIn("airfield", recorder.config_keys)
        self.assertEqual(_file_label(path, None, Path(self.folder).resolve(), recorder.catalogues), "config:supplement.geojson")

    def test_a_missing_file_is_a_clear_error(self):
        with self.assertRaisesRegex(ValueError, r"airfield\.features_file 'nope\.geojson': no such file"):
            Fixture(self.folder, "nope.geojson").features()

    def test_a_malformed_file_is_a_clear_error(self):
        cases = [
            ("{not json", r"cannot be read as JSON"),
            ("[]", r"expected a GeoJSON FeatureCollection"),
            (json.dumps({"type": "FeatureCollection"}), r"expected a GeoJSON FeatureCollection"),
        ]
        for text, message in cases:
            with self.subTest(text=text), self.assertRaisesRegex(ValueError, message):
                Fixture(self.folder, "supplement.geojson", text=text).features()

        def broken(edit):
            document = supplement()
            edit(document["features"])
            return document

        cases = [
            (lambda f: f[0]["properties"].pop("id"), r"feature 0: `properties.id`"),
            (lambda f: f[1]["properties"].update(id="lab-pbb-3"), r"the id is used twice"),
            (lambda f: f[0]["properties"].update(tags={}), r"`properties.tags` must be an object"),
            (lambda f: f[0]["properties"].update(tags={"highway": "footway"}), r"give no airfield role"),
            (lambda f: f[0].pop("geometry"), r"`geometry` is missing"),
            (lambda f: f[0].update(geometry={"type": "LineString", "coordinates": []}), r"geometry is empty or of an unusable type"),
            (lambda f: f[1]["properties"].update(replaces="n20"), r"`replaces` must be a list"),
            (lambda f: f[1]["properties"].update(replaces=["node 20"]), r"`replaces` must be a list"),
            (lambda f: f[0]["properties"].update(status={"position": "certain"}), r"`status` must map"),
            (lambda f: f[0]["properties"].update(id="w100"), r"also an id of the extract"),
        ]
        for edit, message in cases:
            with self.subTest(message=message), self.assertRaisesRegex(ValueError, message):
                Fixture(self.folder, "supplement.geojson", broken(edit)).features()

    def test_the_key_is_validated_with_the_airfield_configuration(self):
        for value in ("", "/etc/x.geojson", "../x.geojson", 3, None, " a.geojson"):
            with self.subTest(value=value):
                with self.assertRaisesRegex(ValueError, "airfield.features_file must be a file name"):
                    ao.validate_config({"features_file": value})
                with self.assertRaisesRegex(ValueError, "airfield.features_file must be a file name"):
                    an.validate_config({"features_file": value})
        self.assertEqual(ao.validate_config({"features_file": "a/b.geojson"})["features_file"], "a/b.geojson")
        self.assertEqual(an.validate_config({"features_file": "a.geojson"}), {"features_file": "a.geojson"})


if __name__ == "__main__":
    unittest.main()
