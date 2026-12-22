# SPDX-License-Identifier: GPL-3.0-or-later
import hashlib
import json
import math
import random
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from shapely import union_all
from shapely.geometry import LineString, Point, box

from harness import airfield_objects as ao
from harness import airfield_service as sv
from harness.airfield_features import Feature
from harness.airfield_network import airfield_network
from harness.airfield_stands import envelope, lead_zone

BIG = (-3000, -3000, 3000, 3000)


def line(fid, role, points, **tags):
    return Feature(fid, role, tags, LineString(points))


def area(fid, role, x0, y0, x1, y1, **tags):
    return Feature(fid, role, tags, box(x0, y0, x1, y1))


def apron():
    """A fictional apron: runway along y=0, a taxiway at y=-150, an apron with a taxilane at y=-260 and a terminal to the
    south. Stands: "w10" (ref 1) is a contact stand (south, one jet bridge); "w11" (ref 2) a south remote stand 60 m away;
    "w12" and "w13" (7 and 5A) two adjacent remote stands facing north; "w14" and "w15" (20, 21) two alternatives of a
    stand with a mapped wingspan of 36 m, 20 m apart, whose aircraft overlap; "w16" (30) a light aircraft stand (class A);
    "w17" (40) a stand with a long lead-in (a 65 m way from the taxilane)."""
    return [
        line("w1", "runway", [(-900, 0), (900, 0)], aeroway="runway", width="45"),
        line("w2", "taxiway", [(-700, -150), (700, -150)], aeroway="taxiway"),
        line("w3", "taxiway", [(0, -150), (0, -260)], aeroway="taxiway"),
        line("w4", "taxilane", [(-245, -260), (245, -260)], aeroway="taxilane"),
        area("w5", "apron", -260, -350, 260, -190, aeroway="apron"),
        area("w6", "terminal", -120, -392, 120, -335, aeroway="terminal", building="terminal"),
        line("w10", "stand", [(-20.5, -260), (-20.5, -305)], aeroway="parking_position", ref="1"),
        line("w11", "stand", [(40.0, -260), (40.0, -305)], aeroway="parking_position", ref="2"),
        line("w12", "stand", [(-102.5, -260), (-102.5, -215)], aeroway="parking_position", ref="7"),
        line("w13", "stand", [(-61.5, -260), (-61.5, -215)], aeroway="parking_position", ref="5A"),
        line("w14", "stand", [(120.0, -260), (120.0, -215)], aeroway="parking_position", ref="20", maxspan="36"),
        line("w15", "stand", [(140.0, -260), (140.0, -215)], aeroway="parking_position", ref="21", maxspan="36"),
        line("w16", "stand", [(-215.0, -260), (-215.0, -240)], aeroway="parking_position", ref="30", maxspan="11"),
        line("w17", "stand", [(-160.0, -260), (-160.0, -195)], aeroway="parking_position", ref="40"),
        line("w30", "jet_bridge", [(-11.5, -335), (-17.3, -307)], aeroway="jet_bridge"),
    ]


CONFIG = {}


def build(features=None, config=None, bounds=BIG, blocked=None):
    service, debug = {}, {}
    objects, summary = ao.airfield_objects(features if features is not None else apron(), config or CONFIG, bounds, blocked,
                                           debug=debug, service=service)
    return objects, summary, service, debug


def keep_out(debug, features=None):
    """The keep-outs a home slot must stay clear of, rebuilt from the stands, independently of the code under test."""
    stands = debug["stands"]
    taxi = [line.buffer(w / 2 + ao.TAXI_MARGIN_M) for line, w in debug["taxis"]]
    runways = [line.buffer(w / 2 + ao.TAXI_MARGIN_M, cap_style="flat") for _, line, w, _ in debug["runways"]]
    return dict(envelopes=[(s.id, envelope(s)) for s in stands], leads=[(s.id, lead_zone(s)) for s in stands],
                taxi=union_all([*taxi, *runways]))


class ServiceTest(unittest.TestCase):
    def setUp(self):
        self.objects, self.summary, self.service, self.debug = build()
        self.stands = {s.id: s for s in self.debug["stands"]}

    def test_the_fixture_has_the_stands_it_describes(self):
        self.assertEqual({s.id: s.cls for s in self.debug["stands"]}["w16"], "A")
        self.assertEqual(len(self.stands), 8)
        self.assertEqual(self.stands["w14"].cls, self.stands["w15"].cls)
        self.assertTrue(envelope(self.stands["w14"]).intersects(envelope(self.stands["w15"])))     # the alternatives overlap
        self.assertGreater(self.stands["w17"].lead.length, 55.0)

    def test_every_stand_of_class_b_and_above_has_slots_or_a_counted_drop(self):
        by = {}
        for r in self.service["rows"]:
            by.setdefault(r["stand"], set()).add(r["kind"])
        drops = {(s, k) for s, k, _ in self.service["dropped"]}
        for stand in self.stands.values():
            if stand.cls == "A":
                continue
            for kind in sv.STAND_KINDS:
                self.assertTrue(kind in by.get(stand.id, ()) or (stand.id, kind) in drops, (stand.id, kind))
                self.assertFalse(kind in by.get(stand.id, ()) and (stand.id, kind) in drops, (stand.id, kind))
        self.assertGreaterEqual(len({r["stand"] for r in self.service["rows"]}), 6)
        self.assertEqual({r["kind"] for r in self.service["rows"]}, set(sv.STAND_KINDS))

    def test_the_whole_share_is_served_not_only_the_equipped_stands(self):
        none, _, service, _ = build(config={"equipment_share": 0.0})
        self.assertEqual([o for o in none if o["kind"] in ("stairs", "baggage", "gpu", "beltloader")], [])
        self.assertEqual(sorted((r["stand"], r["kind"]) for r in service["rows"]),
                         sorted((r["stand"], r["kind"]) for r in self.service["rows"]))
        self.assertEqual([r["x"] for r in service["rows"]], [r["x"] for r in self.service["rows"]])

    def test_a_light_aircraft_stand_has_no_record_and_is_counted(self):
        self.assertNotIn("w16", {r["stand"] for r in self.service["rows"]} | {d[0] for d in self.service["dropped"]})
        self.assertNotIn("w16", {b["stand"] for b in self.service["bridges"]})
        self.assertEqual(self.service["light"], ["w16"])

    def test_no_slot_stands_in_an_aircraft_a_lead_in_or_on_a_taxiway(self):
        zones = keep_out(self.debug)
        for r in self.service["rows"]:
            shape = sv.footprint(r["kind"], r["x"], r["y"], r["heading"], r["carts"])
            for stand_id, place in zones["envelopes"]:
                self.assertFalse(shape.intersects(place), (r["stand"], r["kind"], "aircraft of", stand_id))
            for stand_id, lead in zones["leads"]:
                self.assertFalse(shape.intersects(lead), (r["stand"], r["kind"], "lead-in of", stand_id))
            self.assertFalse(shape.intersects(zones["taxi"]), (r["stand"], r["kind"]))
            self.assertFalse(shape.intersects(LineString([(-11.5, -335), (-17.3, -307)]).buffer(1.6)), (r["stand"], r["kind"], "bridge"))
            self.assertTrue(box(-260, -350, 260, -190).buffer(ao.APRON_TOLERANCE_M).contains(shape), (r["stand"], r["kind"]))
            self.assertIn(r["zone"], sv.HOME_ZONES)

    def test_no_slot_stands_on_a_stand_number(self):
        from harness.airfield_stands import stand_paint

        numbers = union_all([n.buffer(ao.NUMBER_KEEP_M) for n in stand_paint(self.debug["stands"], 0.4, None, {})[1]])
        for r in self.service["rows"]:
            self.assertFalse(sv.footprint(r["kind"], r["x"], r["y"], r["heading"], r["carts"]).intersects(numbers), (r["stand"], r["kind"]))

    def test_slots_do_not_overlap_each_other(self):
        shapes = [(r["stand"], r["kind"], sv.footprint(r["kind"], r["x"], r["y"], r["heading"], r["carts"])) for r in self.service["rows"]]
        for i, a in enumerate(shapes):
            for b in shapes[i + 1:]:
                self.assertFalse(a[2].intersects(b[2]), (a[:2], b[:2]))

    def test_the_recorded_footprint_is_the_one_rebuilt_from_the_row(self):
        for r in self.service["rows"]:
            rebuilt = sv.footprint(r["kind"], r["x"], r["y"], r["heading"], r["carts"])
            self.assertLess(r["footprint"].symmetric_difference(rebuilt).area, 0.05, (r["stand"], r["kind"]))

    def test_the_tug_waits_ahead_of_the_nose_near_the_axis_and_the_rest_outside_the_service_zone(self):
        tugs = {r["stand"]: r for r in self.service["rows"] if r["kind"] == "tug"}
        self.assertTrue(tugs)
        for stand_id, r in tugs.items():
            stand = self.stands[stand_id]
            dx, dy = r["x"] - stand.xy[0], r["y"] - stand.xy[1]
            ahead = dx * stand.direction[0] + dy * stand.direction[1]
            if r["zone"] == "head":
                self.assertGreater(ahead, ao.NOSE_WHEEL_FRACTION * stand.size["length"], stand_id)
        # A stand with clear apron ahead puts its tug on the axis, facing the aircraft.
        r = tugs["w12"]
        stand = self.stands["w12"]
        across = -(r["x"] - stand.xy[0]) * stand.direction[1] + (r["y"] - stand.xy[1]) * stand.direction[0]
        self.assertAlmostEqual(across, 0.0, places=6)
        self.assertEqual(r["zone"], "head")
        self.assertAlmostEqual((r["heading"] - stand.bearing - 180.0) % 360.0, 0.0, delta=0.1)

    def test_a_tug_beside_the_wingtip_faces_the_nose_wheel_stop_and_one_ahead_of_the_nose_faces_back_along_the_stand(self):
        flank = 0
        for stand in self.stands.values():
            if stand.cls == "A":
                continue
            for zone, f, l, yaw, length, width, _ in sv._tug_candidates(stand):
                x, y = stand.to_world(f, l)
                if zone == "head":
                    self.assertEqual(yaw, 180.0)
                    continue
                flank += 1
                b = math.radians(stand.bearing + yaw)
                to_stop = (stand.xy[0] - x, stand.xy[1] - y)
                cosine = (math.sin(b) * to_stop[0] + math.cos(b) * to_stop[1]) / math.hypot(*to_stop)
                self.assertGreater(cosine, math.cos(math.radians(0.6)), (stand.id, f, l))     # the front points at the stop point
                self.assertNotEqual(yaw, 180.0)
        self.assertGreater(flank, 0)
        # The clearance footprint is the rotated one: the flank candidate's rectangle is the row's.
        stand = self.stands["w12"]
        zone, f, l, yaw, length, width, _ = next(c for c in sv._tug_candidates(stand) if c[0] == "flank")
        x, y = stand.to_world(f, l)
        self.assertLess(ao._rect(x, y, stand.bearing + yaw, length, width).symmetric_difference(
            sv.footprint("tug", x, y, stand.bearing + yaw)).area, 1e-6)
        self.assertGreater(ao._rect(x, y, stand.bearing + 180.0, length, width).symmetric_difference(
            sv.footprint("tug", x, y, stand.bearing + yaw)).area, 0.1)

    def test_stairs_are_included_at_the_contact_stand_too(self):
        self.assertIn(("w10", "stairs"), {(r["stand"], r["kind"]) for r in self.service["rows"]})
        self.assertFalse([o for o in self.objects if o["kind"] == "stairs" and o["id"] == "stairs-w10"])   # the static row has none

    def test_the_contact_stand_has_its_bridge_record(self):
        self.assertEqual([b["stand"] for b in self.service["bridges"]], ["w10"])
        record = self.service["bridges"][0]
        row = next(o for o in self.objects if o["kind"] == "jetbridge")
        self.assertEqual(record["object"], row["id"])
        self.assertEqual((round(record["rotunda"][0], 6), round(record["rotunda"][1], 6)), (round(row["x"], 6), round(row["y"], 6)))
        self.assertLess(Point(record["cab"]).distance(Point(-17.3, -307)), 1e-6)
        self.assertGreater(Point(record["rotunda"]).distance(Point(record["cab"])), 20.0)
        self.assertEqual(self.summary["stands"]["contact"], 1)

    def test_stand_ids_are_the_ones_the_taxi_network_publishes_and_so_is_the_contact_flag(self):
        network, _ = airfield_network(apron(), [], CONFIG)
        published = {s["id"]: s for rec in network for s in rec["stands"]}
        served = {r["stand"] for r in self.service["rows"]} | {d[0] for d in self.service["dropped"]} | set(self.service["light"])
        self.assertEqual(served, set(published))
        self.assertEqual({s for s, rec in published.items() if rec["bridge"]}, {b["stand"] for b in self.service["bridges"]})
        self.assertEqual({s for s, rec in published.items() if rec["size_class"] == "A"}, set(self.service["light"]))

    def test_a_crowded_stand_drops_a_slot_and_counts_it_by_kind_and_reason(self):
        blocked = {"inside a building": [box(-300, -400, 300, -186)]}
        _, _, service, _ = build(blocked=blocked)
        self.assertEqual(service["rows"], [])
        kinds = {k for _, k, _ in service["dropped"]}
        self.assertEqual(kinds, set(sv.STAND_KINDS))
        table = sv.encode_service(service, lambda x, y: (x / 1e5, y / 1e5))
        self.assertEqual(table["summary"]["dropBuckets"]["tug"], {"building": 7})
        self.assertEqual(table["summary"]["stands"], 7)

    def test_a_slot_is_the_same_in_every_window_that_holds_its_stand(self):
        whole = {(r["stand"], r["kind"]): (round(r["x"], 3), round(r["y"], 3), r["heading"]) for r in self.service["rows"]}
        window = (-3000, -3000, 100.0, 3000)                  # cuts through the stands: those east of x=100 are out
        _, _, part, _ = build(bounds=window)
        inside = {s for s, stand in self.stands.items() if stand.xy[0] <= 100.0}
        keep = {(r["stand"], r["kind"]): (round(r["x"], 3), round(r["y"], 3), r["heading"]) for r in part["rows"]}
        self.assertEqual(keep, {k: v for k, v in whole.items() if k[0] in inside})
        self.assertTrue(keep and len(keep) < len(whole))
        east = (100.0001, -3000, 3000, 3000)
        _, _, other, _ = build(bounds=east)
        both = {**keep, **{(r["stand"], r["kind"]): (round(r["x"], 3), round(r["y"], 3), r["heading"]) for r in other["rows"]}}
        self.assertEqual(both, whole)                          # two windows together are the whole table
        self.assertEqual(sorted(d for d in part["dropped"] + other["dropped"]), sorted(self.service["dropped"]))

    def test_a_bridge_outside_the_window_still_makes_its_stand_a_contact_stand(self):
        whole = self.service["bridges"]
        _, _, part, _ = build(bounds=(-3000, -312, 3000, 3000))        # the rotunda (y=-335) is outside, the stand (y=-305) inside
        self.assertEqual(part["bridges"], whole)
        self.assertNotIn("jetbridge-w30", {o["id"] for o in build(bounds=(-3000, -312, 3000, 3000))[0]})
        _, _, part, _ = build(bounds=(-3000, -3000, 3000, -306))       # the bridge is inside, the stand (nose at y=-305) is not
        self.assertEqual(part["bridges"], [])

    def test_the_result_does_not_depend_on_the_order_of_the_input(self):
        reference = json.dumps(sv.encode_service(self.service, lambda x, y: (x / 1e5, y / 1e5)), sort_keys=True)
        for seed in range(4):
            shuffled = apron()
            random.Random(seed).shuffle(shuffled)
            service = build(shuffled)[2]
            self.assertEqual(json.dumps(sv.encode_service(service, lambda x, y: (x / 1e5, y / 1e5)), sort_keys=True), reference)


class ExistingRowsTest(unittest.TestCase):
    """The service table is additive: the static rows and the summary of any input stay byte-identical."""

    # sha1 of the JSON of (objects without footprints, summary) of `apron()` before the table existed.
    BASELINE = {
        "default": "80226369ab90782a32e5f1902e66dfa2f06316f5",
        "full": "6275e4c8fc277c759d1b3ac732ecbc728ff5d099",
        "windowed": "a5a200b00bad75050c9fb6305fe79959388c633a",
    }

    @staticmethod
    def digest(objects, summary):
        rows = [[o["id"], round(o["x"], 4), round(o["y"], 4), o["kind"], o["heading"], list(o["p"]), o["status"], o["param_status"]] for o in objects]
        return hashlib.sha1(json.dumps([rows, summary], sort_keys=True, default=str).encode()).hexdigest()

    def runs(self):
        return {"default": ao.airfield_objects(apron(), {}, BIG, None), "full": ao.airfield_objects(apron(), {"equipment_share": 1.0}, BIG, None),
                "windowed": ao.airfield_objects(apron(), {"equipment_share": 0.5}, (-80, -3000, 3000, 3000), None)}

    def test_rows_and_summary_are_the_ones_computed_before_the_table(self):
        for name, (objects, summary) in self.runs().items():
            self.assertEqual(self.digest(objects, summary), self.BASELINE[name], name)

    def test_asking_for_the_table_changes_nothing_else(self):
        for share in (0.0, 0.6, 1.0):
            plain = ao.airfield_objects(apron(), {"equipment_share": share}, BIG, None)
            asked = ao.airfield_objects(apron(), {"equipment_share": share}, BIG, None, service={})
            self.assertEqual(self.digest(*plain), self.digest(*asked))
            self.assertEqual([o["id"] for o in plain[0]], [o["id"] for o in asked[0]])


def osm_airfield():
    """A fictional airfield as OSM XML, origin (-2.0, 39.0): a runway, a taxilane, an apron and two stands."""
    kx, ky = 111320 * math.cos(math.radians(39.0)), 110574.0
    nodes, ways = [], []

    def n(i, x, y, tags=""):
        nodes.append(f'<node id="{i}" lat="{39.0 + y / ky:.7f}" lon="{-2.0 + x / kx:.7f}">{tags}</node>')

    def w(i, refs, tags):
        ways.append(f'<way id="{i}">' + "".join(f'<nd ref="{r}"/>' for r in refs) +
                    "".join(f'<tag k="{k}" v="{v}"/>' for k, v in tags.items()) + "</way>")

    for i, (x, y) in enumerate(((-500, 0), (500, 0), (-100, -100), (100, -100), (-120, -60), (120, -60), (120, -160), (-120, -160),
                                (0, -100), (0, -140), (60, -100), (60, -140))):
        n(i + 1, x, y)
    w(100, [1, 2], {"aeroway": "runway", "width": "45", "ref": "09/27"})
    w(101, [3, 4], {"aeroway": "taxilane"})
    w(102, [5, 6, 7, 8, 5], {"aeroway": "apron"})
    w(103, [9, 10], {"aeroway": "parking_position", "ref": "3"})
    w(104, [11, 12], {"aeroway": "parking_position", "ref": "4"})
    return ('<?xml version="1.0"?><osm version="0.6">' + "".join(nodes + ways) + "</osm>"), kx, ky


class LayerTest(unittest.TestCase):
    def layer(self, config, folder):
        path = Path(folder) / "district.osm"
        text, kx, ky = osm_airfield()
        path.write_text(text)
        from harness.geography_osm import _document

        document = _document(path)
        lon0, lat0 = -2.0, 39.0
        metres = lambda x, y: ((x - lon0) * kx, (y - lat0) * ky)  # noqa: E731
        wgs84 = lambda x, y: (lon0 + x / kx, lat0 + y / ky)  # noqa: E731
        context = SimpleNamespace(config=dict(config, osm_file="district.osm"), bbox=[-2.01, 38.99, -1.99, 39.01],
                                  reference=lambda name: Path(folder) / name)
        return ao.object_layer(context, document, metres, wgs84)

    def test_the_layer_gains_a_service_table_and_keeps_its_other_keys(self):
        with tempfile.TemporaryDirectory() as folder:
            layer = self.layer({"airfield": {"equipment_share": 0.0}}, folder)
        self.assertEqual(list(layer)[:7], ["version", "columns", "kinds", "params", "statuses", "rows", "summary"])
        service = layer["service"]
        self.assertEqual(service["version"], 1)
        self.assertEqual(service["kinds"], ["stairs", "beltloader", "baggage", "gpu", "tug"])
        self.assertEqual(service["columns"], ["stand", "kind", "lon", "lat", "heading", "carts"])
        self.assertEqual(service["bridges"]["columns"], ["stand", "object", "rotundaLon", "rotundaLat", "cabLon", "cabLat"])
        self.assertEqual({r[0] for r in service["rows"]}, {"w103", "w104"})
        self.assertEqual({r[1] for r in service["rows"]}, set(range(5)))
        for row in service["rows"]:
            self.assertEqual(len(row), 6)
            self.assertEqual(row[5] is not None, row[1] == 2)                    # carts for baggage only
            self.assertEqual(row[2], round(row[2], 7))
        self.assertEqual(ao.KINDS.count("tug"), 0)                               # the tug is not an object kind
        self.assertNotIn("tug", {ao.KINDS[r[3]] for r in layer["rows"]})
        self.assertEqual(service["summary"]["stands"], 2)
        json.dumps(layer, allow_nan=False)

    def test_the_static_rows_are_the_same_with_or_without_the_table_and_the_layer_is_deterministic(self):
        with tempfile.TemporaryDirectory() as folder:
            a = self.layer({"airfield": {"markings": True}}, folder)
            b = self.layer({"airfield": {"markings": True}}, folder)
        self.assertEqual(json.dumps(a, sort_keys=True), json.dumps(b, sort_keys=True))
        self.assertEqual(a["summary"]["count"], len(a["rows"]))
        self.assertNotIn("service", a["summary"])

    def test_the_table_stays_small_a_stand_costs_a_few_hundred_bytes(self):
        with tempfile.TemporaryDirectory() as folder:
            service = self.layer({"airfield": {"markings": True}}, folder)["service"]
        per_stand = len(json.dumps(service["rows"], separators=(",", ":"))) / service["summary"]["stands"]
        self.assertLess(per_stand, 400)


class MergeTest(unittest.TestCase):
    def table(self, bounds):
        service = build(bounds=bounds)[2]
        return sv.encode_service(service, lambda x, y: (x / 1e5, y / 1e5))

    def test_tables_of_two_windows_merge_into_the_table_of_the_whole(self):
        whole = self.table(BIG)
        west, east = self.table((-3000, -3000, 100.0, 3000)), self.table((100.0001, -3000, 3000, 3000))
        self.assertEqual(sv.merge_service([west, east]), whole)
        self.assertEqual(sv.merge_service([east, whole, west]), whole)      # overlapping windows count a stand once
        self.assertIsNone(sv.merge_service([None]))

    def test_windows_that_disagree_about_one_stand_merge_to_one_layout_whatever_the_order(self):
        whole = self.table(BIG)
        stand = next(r[0] for r in whole["rows"])
        other = json.loads(json.dumps(whole))
        for row in other["rows"]:                                   # another window put this stand's slots tens of metres away
            if row[0] == stand:
                row[2] += 30 / 1e5
                row[3] -= 20 / 1e5
        # ... and it lost the stand's gpu slot (another layout: fewer rows)
        gpu = sv.STAND_KINDS.index("gpu")
        other["rows"] = [r for r in other["rows"] if not (r[0] == stand and r[1] == gpu)]
        other["summary"]["dropped"] = [*other["summary"]["dropped"], [stand, "gpu", "other"]]
        merged = sv.merge_service([whole, other])
        self.assertEqual(sv.merge_service([other, whole]), merged)
        mine = [r for r in merged["rows"] if r[0] == stand]
        self.assertEqual(mine, [r for r in whole["rows"] if r[0] == stand])             # most rows wins: one whole layout
        self.assertEqual([d for d in merged["summary"]["dropped"] if d[0] == stand],
                         [d for d in whole["summary"]["dropped"] if d[0] == stand])
        self.assertEqual({r[0] for r in merged["rows"]}, {r[0] for r in whole["rows"]})
        self.assertEqual(merged, whole)
        # Equal row counts: the table whose rows sort first wins, in either order, and never a mixture.
        moved = json.loads(json.dumps(whole))
        for row in moved["rows"]:
            if row[0] == stand and row[1] % 2:
                row[2] += 5 / 1e5                                   # only some kinds differ
        for a, b in ((whole, moved), (moved, whole)):
            result = sv.merge_service([a, b])
            expected = min((whole, moved), key=lambda t: [r for r in t["rows"] if r[0] == stand])
            self.assertEqual([r for r in result["rows"] if r[0] == stand], [r for r in expected["rows"] if r[0] == stand])

    def test_a_stand_light_in_one_window_and_served_in_another_is_served(self):
        whole = self.table(BIG)
        stand = next(r[0] for r in whole["rows"])
        clipped = json.loads(json.dumps(whole))
        clipped["rows"] = [r for r in clipped["rows"] if r[0] != stand]
        clipped["bridges"]["rows"] = [b for b in clipped["bridges"]["rows"] if b[0] != stand]
        clipped["summary"]["dropped"] = [d for d in clipped["summary"]["dropped"] if d[0] != stand]
        clipped["summary"]["lightStands"] = sorted({*clipped["summary"]["lightStands"], stand})
        for order in ((whole, clipped), (clipped, whole)):
            merged = sv.merge_service(order)
            self.assertEqual(merged, whole)
            self.assertNotIn(stand, merged["summary"]["lightStands"])
        only = sv.merge_service([clipped])                          # nobody served it: it stays light
        self.assertIn(stand, only["summary"]["lightStands"])

    def test_tables_of_different_versions_are_refused(self):
        whole = self.table(BIG)
        with self.assertRaises(ValueError):
            sv.merge_service([whole, dict(whole, version=2)])


def scene_tests():
    """tests/test_scene_tiles.py as a module, wherever the tests run from: its synthetic scene and export helpers."""
    import importlib.util

    path = Path(__file__).with_name("test_scene_tiles.py")
    spec = importlib.util.spec_from_file_location("service_scene_tiles_fixture", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class ManifestTest(unittest.TestCase):
    """The table travels whole to `manifest["airfield_objects"]["service"]`, never split by tile."""

    def layer(self, bounds):
        objects, summary, service, _ = build(bounds=bounds)
        wgs84 = lambda x, y: (5.0 + x / 66900.0, 53.0 + y / 111200.0)  # noqa: E731
        rows = ao.encode(objects, wgs84)
        return dict(version=1, columns=list(ao.COLUMNS), kinds=list(ao.KINDS), params={}, statuses=list(ao.STATUSES), rows=rows,
                    service=sv.encode_service(service, wgs84))

    def test_the_service_table_arrives_in_the_manifest_whole_and_the_rows_are_still_tiled(self):
        from harness.validation import verify

        t = scene_tests()
        scene = t.synthetic()
        scene["airfield_objects"] = self.layer(BIG)
        with tempfile.TemporaryDirectory() as directory:
            manifest = t.export(scene, directory)
            verify(directory, scene)
            block = manifest["airfield_objects"]
            self.assertEqual(block["service"], scene["airfield_objects"]["service"])
            self.assertNotIn("rows", block)
            self.assertEqual(block["count"], len(scene["airfield_objects"]["rows"]))
            self.assertIn("stand service table", manifest["layers"]["global"]["airfield_objects"]["reason"])
            for entry, render, props in t.tiles.load_bundle(directory)[1]:
                self.assertNotIn("service", json.dumps(render.get("airfield_objects", [])))
            self.assertEqual(len(json.dumps(block["service"], separators=(",", ":"))), len(json.dumps(scene["airfield_objects"]["service"], separators=(",", ":"))))

    def test_windows_that_overlap_give_one_table(self):
        t = scene_tests()
        first, second = t.synthetic(), t.synthetic()
        first["airfield_objects"] = self.layer((-3000, -3000, 100.0, 3000))
        second["airfield_objects"] = self.layer((100.0001, -3000, 3000, 3000))
        whole = self.layer(BIG)["service"]
        sources = [t.tiles.Source(first, 0, "a"), t.tiles.Source(second, 1, "b")]
        with tempfile.TemporaryDirectory() as directory:
            manifest = t.tiles.export(sources, directory, t.ORIGIN)
            self.assertEqual(manifest["airfield_objects"]["service"], whole)


if __name__ == "__main__":
    unittest.main()
