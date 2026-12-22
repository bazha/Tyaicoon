# SPDX-License-Identifier: GPL-3.0-or-later
import hashlib
import itertools
import json
import math
import random
import unittest
from collections import defaultdict
from unittest import mock

from shapely import affinity, union_all
from shapely.geometry import LineString, Point, box
from shapely.prepared import prep

from harness import airfield_objects as ao
from harness import airfield_roads as ar
from harness import airfield_service as sv
from harness.airfield_features import Feature, extra_role, role_of
from harness.airfield_stands import envelope, lead_zone

TERMINAL = (-120, -392, 190, -335)
BLOCKED = {"inside a building": [box(*TERMINAL)]}
WGS84 = lambda x, y: (x / 1e5, y / 1e5)  # noqa: E731


def line(fid, role, points, **tags):
    return Feature(fid, role, tags, LineString(points))


def area(fid, role, x0, y0, x1, y1, **tags):
    return Feature(fid, role, tags, box(x0, y0, x1, y1))


def road(fid, points, **tags):
    return line(fid, "service_road", points, **dict({"highway": "service"}, **tags))


def airfield():
    """A fictional airfield, metres. A runway along y=0, a taxiway at y=-150 with a branch at x=0, and two aprons.
    Apron A (x -300..300, y -350..-160): taxilane at y=-260, four stands (w12 w13 w14 w15, class C, noses to the north, 60 m
    behind the apron's north edge), a stand w11 whose nose is 3.5 m from the terminal (no head point ahead: a flank point),
    a light aircraft stand w16, a terminal to the south and a fuel tank in the west. Mapped roads: w40 in front of the north row,
    w41 down the east side across the taxilane, w42 inside the taxiway (dropped), w43 across the taxiway and over the runway
    (the runway piece is dropped), w44 a residential street inside the apron, w45 one outside it (not read), w46 and w47
    one-way stubs, w48 a road that runs from w40 into the aircraft of stand w12 (the pieces inside the envelope are dropped). Apron B (x 380..860) has four stands and a fifth far east, a taxilane and no road at all."""
    f = [
        line("w1", "runway", [(-900, 0), (900, 0)], aeroway="runway", width="45"),
        line("w2", "taxiway", [(-700, -150), (700, -150)], aeroway="taxiway"),
        line("w3", "taxiway", [(0, -150), (0, -260)], aeroway="taxiway"),
        line("w4", "taxilane", [(-245, -260), (245, -260)], aeroway="taxilane"),
        line("w7", "taxilane", [(370, -260), (870, -260)], aeroway="taxilane"),
        area("w5", "apron", -300, -350, 300, -160, aeroway="apron"),
        area("w6", "apron", 380, -350, 880, -170, aeroway="apron"),
        area("w8", "terminal", *TERMINAL, aeroway="terminal", building="terminal"),
        Feature("w9", "fuel", {"man_made": "storage_tank", "content": "kerosene"}, box(-293, -188, -287, -182)),
        line("w11", "stand", [(150, -260), (150, -325)], aeroway="parking_position", ref="1"),
        line("w16", "stand", [(-215.0, -260), (-215.0, -240)], aeroway="parking_position", ref="30", maxspan="11"),
        road("w40", [(-290, -176), (-200, -176), (-100, -176), (0, -176), (100, -176), (200, -176)]),
        road("w41", [(200, -176), (200, -345)], service="driveway"),
        road("w42", [(-140, -153), (-60, -147)]),
        road("w43", [(200, -176), (215, -130), (215, 60)]),
        road("w44", [(60, -176), (60, -166)], highway="residential"),
        road("w45", [(60, -140), (60, -100)], highway="residential"),
        road("w46", [(20, -170), (20, -176)], oneway="yes"),
        road("w47", [(40, -176), (40, -170)], oneway="-1"),
        road("w48", [(-102.5, -176), (-102.5, -235)]),
    ]
    for i, x in enumerate((-102.5, -61.5, 100.0, 140.0)):
        f.append(line(f"w{12 + i}", "stand", [(x, -260), (x, -215)], aeroway="parking_position", ref=str(7 + i)))
    for i, x in enumerate((440.0, 480.0, 520.0, 560.0, 800.0)):
        f.append(line(f"w{21 + i}", "stand", [(x, -260), (x, -215)], aeroway="parking_position", ref=str(21 + i)))
    return f


def build(features=None, blocked=BLOCKED):
    service, debug = {}, {}
    ao.airfield_objects(features if features is not None else airfield(), {}, (-3000, -3000, 3000, 3000), blocked, debug=debug, service=service)
    return service, debug


def table(features=None, blocked=BLOCKED):
    service, debug = build(features, blocked)
    return sv.encode_service(service, WGS84), debug


def metres(node):
    return (node[0] * 1e5, node[1] * 1e5)


class Roads:
    """The encoded block read back as geometry (metres)."""

    def __init__(self, roads, debug):
        self.block, self.debug = roads, debug
        self.nodes = [metres(n) for n in roads["nodes"]]
        self.edges = [dict(a=a, b=b, kind=k, oneway=o, crossing=c, place=pl,
                           line=LineString([self.nodes[a], self.nodes[b]]))
                      for a, b, k, o, c, pl in roads["edges"]["rows"]]
        self.stands = {s: n for s, n in roads["stands"]["rows"]}
        self.by_id = {s.id: s for s in debug["stands"]}
        self.taxis = [(ln, w) for ln, w in debug["taxis"]]
        self.runways = [ln.buffer(w / 2, cap_style="flat") for _, ln, w, _ in debug["runways"]]
        self.terminal = box(*TERMINAL)

    def place_edges(self):
        return [e for e in self.edges if e["place"]]

    def of_kind(self, kind):
        return [e for e in self.edges if ar.KINDS[e["kind"]] == kind]


class RoadsTest(unittest.TestCase):
    def setUp(self):
        self.table, self.debug = table()
        self.block = self.table["roads"]
        self.r = Roads(self.block, self.debug)
        self.summary = self.block["summary"]

    def test_the_block_has_the_documented_shape(self):
        block = self.block
        self.assertEqual(list(block), ["version", "kinds", "depotKinds", "nodes", "edges", "stands", "depots", "summary"])
        self.assertEqual(block["version"], 1)
        self.assertEqual(block["kinds"], ["mapped", "derived", "access"])
        self.assertEqual(block["depotKinds"], ["bus", "bowser", "catering"])
        self.assertEqual(block["edges"]["columns"], ["a", "b", "kind", "oneway", "crossing", "place"])
        self.assertEqual(block["stands"]["columns"], ["stand", "node"])
        self.assertEqual(block["depots"]["columns"], ["kind", "node", "lon", "lat", "heading"])
        self.assertEqual(list(self.table)[-1], "roads")
        for n in block["nodes"]:
            self.assertEqual(n, [round(n[0], 7), round(n[1], 7)])
        self.assertEqual(block["nodes"], sorted(block["nodes"]))
        for a, b, kind, oneway, crossing, place in block["edges"]["rows"]:
            self.assertLess(a if not oneway else min(a, b), len(block["nodes"]))
            self.assertTrue(oneway or a < b)
            self.assertIn(kind, (0, 1, 2))
            self.assertIn(crossing, (0, 1))
            self.assertIn(place, (0, 1))
            self.assertEqual(place and kind, 0)                  # only mapped roads may run through an aircraft's place
            self.assertEqual(crossing and kind, 0)               # only mapped roads cross a taxiway
        json.dumps(block, allow_nan=False)

    def test_summary_numbers_are_those_of_the_rows(self):
        s, r = self.summary, self.r
        self.assertEqual(s["nodes"], len(r.nodes))
        self.assertEqual(s["edges"], len(r.edges))
        self.assertEqual(s["byKind"], {k: len(r.of_kind(k)) for k in ar.KINDS if r.of_kind(k)})
        self.assertEqual(s["crossings"], sum(e["crossing"] for e in r.edges))
        parent = list(range(len(r.nodes)))

        def find(n):
            while parent[n] != n:
                parent[n] = parent[parent[n]]
                n = parent[n]
            return n

        for e in r.edges:
            parent[find(e["a"])] = find(e["b"])
        self.assertEqual(s["components"], len({find(n) for n in range(len(r.nodes))}))
        self.assertEqual(s["stands"]["withAccess"], len(r.stands))
        self.assertEqual(s["stands"]["served"], 10)       # the 11 stands minus the light aircraft stand
        # Reachable stands by kind, recomputed along the one-way edges.
        forward = defaultdict(set)
        for e in r.edges:
            forward[e["a"]].add(e["b"])
            if not e["oneway"]:
                forward[e["b"]].add(e["a"])
        for k, name in enumerate(ar.DEPOT_KINDS):
            seen = {row[1] for row in self.block["depots"]["rows"] if row[0] == k}
            todo = list(seen)
            while todo:
                n = todo.pop()
                for m in forward[n] - seen:
                    seen.add(m)
                    todo.append(m)
            self.assertEqual(s["reachable"][name], sum(1 for node in r.stands.values() if node in seen), name)
        self.assertEqual(s["components"], 1)
        self.assertEqual(s["reachable"], {"bus": 9, "bowser": 9, "catering": 9})

    def test_stands_with_and_without_a_road(self):
        s = self.summary["stands"]
        self.assertEqual((s["served"], s["withAccess"]), (10, 9))
        self.assertEqual(s["unreached"], {"no road node within reach": 1})
        self.assertEqual(self.summary["unreached"], [["w25", "no road node within reach"]])
        self.assertNotIn("w25", self.r.stands)
        self.assertNotIn("w16", self.r.stands)               # the light aircraft stand is not served
        self.assertEqual(s["byMappedRoad"], 5)               # w12 w13 w14 w15 and the flank stand w11
        self.assertEqual(s["atFlank"], 1)
        for stand, node in self.r.stands.items():
            self.assertIn(stand, self.r.by_id)

    def test_mapped_roads_are_the_service_roads_and_the_residential_street_inside_the_apron(self):
        m = self.summary["mapped"]
        self.assertEqual(m["ways"], 8)                       # w40 w41 w42 w43 w44 w46 w47 w48 (w45 is residential and outside)
        self.assertEqual(m["dropped"], {"along a taxiway": 1, "over a runway": 1})
        self.assertEqual(self.summary["place"]["edges"], len(self.r.place_edges()))
        nodes = set(self.r.nodes)
        near = lambda p: any(math.hypot(p[0] - n[0], p[1] - n[1]) < 0.02 for n in nodes)  # noqa: E731
        self.assertTrue(near((60, -176)) and near((60, -166)))      # w44, joined to w40 by a T
        self.assertFalse(any(abs(n[0] - 60) < 1 and n[1] > -150 for n in nodes))   # w45
        self.assertFalse(any(-141 < n[0] < -59 and -154 < n[1] < -146 for n in nodes))  # w42, along the taxiway
        self.assertFalse(any(abs(n[0] - 215) < 0.1 and n[1] > -100 for n in nodes))      # w43 beyond the runway side

    def test_a_mapped_road_through_an_aircraft_envelope_is_kept_and_flagged_place_and_nothing_else_is(self):
        envelopes = [envelope(s) for s in self.debug["stands"]]
        for e in self.r.edges:
            hit = any(shape.intersects(e["line"]) for shape in envelopes)
            self.assertEqual(bool(e["place"]), hit, e)           # flagged exactly where it hits an envelope
            if hit:
                self.assertEqual(ar.KINDS[e["kind"]], "mapped")
        # w48 runs on into the aircraft of w12: its pieces inside the envelope are kept (down to y -235) and flagged.
        down = [e for e in self.r.edges if e["place"]]
        self.assertTrue(down)
        self.assertTrue(all(abs(self.r.nodes[e["a"]][0] + 102.5) < 0.02 and abs(self.r.nodes[e["b"]][0] + 102.5) < 0.02 for e in down))
        self.assertLess(min(n[1] for e in down for n in (self.r.nodes[e["a"]], self.r.nodes[e["b"]])), -230.0)
        self.assertEqual(self.summary["place"]["edges"], len(down))
        self.assertAlmostEqual(self.summary["place"]["lengthM"], sum(e["line"].length for e in down), delta=0.2)
        # Reachability counts the stands twice: with every edge, and without the `place` edges.
        self.assertEqual(self.summary["reachable"], {"bus": 9, "bowser": 9, "catering": 9})
        self.assertEqual(self.summary["reachableClear"], {"bus": 9, "bowser": 9, "catering": 9})   # the place edges are a dead-end stub
        # No depot node is on a place edge.
        ends = {n for e in down for n in (e["a"], e["b"])}
        for row in self.block["depots"]["rows"]:
            self.assertNotIn(row[1], ends)

    def test_reachable_clear_leaves_out_place_edges(self):
        features = airfield()
        features.append(road("w49", [(-61.5, -176), (-61.5, -235)]))     # a second stub into the aircraft of w13
        t, debug = table(features)
        r = Roads(t["roads"], debug)
        s = t["roads"]["summary"]
        self.assertGreaterEqual(s["place"]["edges"], 2)
        self.assertLessEqual(s["reachableClear"]["bus"], s["reachable"]["bus"])
        forward = defaultdict(set)
        for e in r.edges:
            if e["place"]:
                continue
            forward[e["a"]].add(e["b"])
            if not e["oneway"]:
                forward[e["b"]].add(e["a"])
        for k, name in enumerate(ar.DEPOT_KINDS):
            seen = {row[1] for row in t["roads"]["depots"]["rows"] if row[0] == k}
            todo = list(seen)
            while todo:
                n = todo.pop()
                for m in forward[n] - seen:
                    seen.add(m)
                    todo.append(m)
            self.assertEqual(s["reachableClear"][name], sum(1 for node in r.stands.values() if node in seen), name)

    def test_no_edge_crosses_a_runway_or_runs_along_a_taxiway(self):
        for e in self.r.edges:
            for runway in self.r.runways:
                self.assertFalse(runway.intersects(e["line"]), e)
            cores = [(ln.buffer(w / 2), ln) for ln, w in self.r.taxis]
            for core, centre in cores:
                if e["crossing"]:
                    continue
                self.assertFalse(core.intersects(e["line"]), e)
            if e["crossing"]:
                hit = [c for core, c in cores if core.intersects(e["line"])]
                self.assertTrue(hit)
                self.assertTrue(all(e["line"].crosses(c) for c in hit), e)

    def test_crossings_are_the_three_places_a_road_meets_a_taxi_centre_line_and_only_those(self):
        crossing = [e for e in self.r.edges if e["crossing"]]
        self.assertEqual(len(crossing), 3)
        mids = sorted((round(e["line"].centroid.x), round(e["line"].centroid.y)) for e in crossing)
        self.assertEqual(mids, [(0, -176), (200, -260), (208, -150)])      # the branch taxiway, the taxilane, the taxiway
        for e in crossing:
            self.assertEqual(ar.KINDS[e["kind"]], "mapped")
            self.assertGreater(e["line"].length, 10.0)            # the pavement and the approach: a short piece, not the whole road
            self.assertLess(e["line"].length, 40.0)
        # Every mapped edge that crosses a taxi centre line is flagged.
        for e in self.r.of_kind("mapped"):
            for ln, _ in self.r.taxis:
                if e["line"].crosses(ln):
                    self.assertEqual(e["crossing"], 1, e)

    def test_one_way_roads_keep_their_direction_and_roundabouts_are_one_way(self):
        rows = {(tuple(round(v) for v in self.r.nodes[e["a"]]), tuple(round(v) for v in self.r.nodes[e["b"]])): e for e in self.r.edges}
        self.assertEqual(rows[((20, -170), (20, -176))]["oneway"], 1)         # w46, along the way
        self.assertEqual(rows[((40, -170), (40, -176))]["oneway"], 1)         # w47 is oneway=-1: reversed
        self.assertEqual(sum(e["oneway"] for e in self.r.edges), 2)
        self.assertEqual(ar._oneway({"junction": "roundabout"}), 1)
        self.assertEqual(ar._oneway({"junction": "roundabout", "oneway": "no"}), 0)
        self.assertEqual(ar._oneway({"oneway": "-1"}), -1)
        self.assertEqual(ar._oneway({}), 0)

    def test_access_and_derived_segments_are_clear_of_aircraft_lead_ins_taxi_zones_and_buildings(self):
        stands = self.debug["stands"]
        envelopes = [(s.id, envelope(s)) for s in stands]
        leads = [(s.id, lead_zone(s)) for s in stands]
        taxi = union_all([ln.buffer(w / 2 + ao.TAXI_MARGIN_M) for ln, w in self.r.taxis] + self.r.runways)
        own = defaultdict(set)
        for stand, node in self.r.stands.items():
            own[node].add(stand)
        checked = 0
        for e in self.r.edges:
            if ar.KINDS[e["kind"]] == "mapped":
                continue
            checked += 1
            corridor = e["line"].buffer(ar.ROAD_HALF_WIDTH_M - 0.01, cap_style="flat")
            mine = own[e["a"]] | own[e["b"]]
            for sid, shape in envelopes:
                self.assertFalse(corridor.intersects(shape), (e, "aircraft of", sid))
            for sid, shape in leads:
                if sid not in mine:
                    self.assertFalse(corridor.intersects(shape), (e, "lead-in of", sid))
            self.assertFalse(corridor.intersects(taxi), e)
            self.assertFalse(corridor.intersects(self.r.terminal), e)
        self.assertGreater(checked, 8)

    def test_a_stand_node_is_the_head_point_ahead_of_the_nose_or_a_flank_point_beside_the_wingtip(self):
        for stand, node in self.r.stands.items():
            s = self.r.by_id[stand]
            x, y = self.r.nodes[node]
            ahead = (x - s.xy[0]) * s.direction[0] + (y - s.xy[1]) * s.direction[1]
            side = abs(-(x - s.xy[0]) * s.direction[1] + (y - s.xy[1]) * s.direction[0])
            nose = 0.12 * s.size["length"]
            if stand == "w11":
                self.assertLess(ahead, nose)
                self.assertGreater(side, s.size["span"] / 2)
            else:
                self.assertGreater(ahead, nose + ao.HEAD_GAP_M - 0.01, stand)
                self.assertAlmostEqual(side, 0.0, delta=0.02)
        # Where it can, the head point lies beyond the equipment area ahead of the nose.
        w12 = self.r.by_id["w12"]
        x, y = self.r.nodes[self.r.stands["w12"]]
        self.assertAlmostEqual(y - w12.xy[1], ar.head_offset(w12), delta=0.02)
        self.assertGreater(ar.head_offset(w12), ao.HEAD_GAP_M + ao.HEAD_ROWS * 5.0 + 0.12 * w12.size["length"])

    def test_the_second_apron_has_a_derived_lane_along_its_stand_heads_linked_to_the_roads(self):
        derived = self.r.of_kind("derived")
        self.assertEqual(self.summary["derived"], {"lanes": 1, "segments": 3, "dropped": {"longer than the join limit": 1}})
        self.assertEqual(len(derived), 6)                         # three segments of 40 m, each cut in two
        for e in derived:
            for p in (e["line"].coords[0], e["line"].coords[-1]):
                self.assertAlmostEqual(p[1], -215.0 + ar.head_offset(self.r.by_id["w21"]), delta=0.02)
                self.assertTrue(440.0 - 0.02 <= p[0] <= 560.0 + 0.02)
        self.assertLess(sum(e["line"].length for e in derived), 121.0)
        for sid in ("w21", "w22", "w23", "w24"):
            self.assertIn(sid, self.r.stands)
        self.assertEqual(self.summary["linkedLanes"], 1)
        link = [e for e in self.r.of_kind("access") if min(self.r.nodes[e["a"]][0], self.r.nodes[e["b"]][0]) < 300 < max(self.r.nodes[e["a"]][0], self.r.nodes[e["b"]][0])]
        self.assertEqual(len(link), 1)                            # the one edge between the lane and the mapped roads
        self.assertLess(link[0]["line"].length, ar.LINK_MAX_M)
        # No derived lane on apron A: a mapped road reaches its stands.
        self.assertTrue(all(self.r.nodes[e["a"]][0] > 400 for e in derived))

    def test_no_derived_lane_is_built_where_a_mapped_road_reaches_the_stands(self):
        stands_a = {"w11", "w12", "w13", "w14", "w15"}
        self.assertEqual({s for s in self.r.stands if self.r.nodes[self.r.stands[s]][0] < 300}, stands_a)
        self.assertEqual(len(self.r.of_kind("derived")), 6)

    def test_depots_are_beside_the_road_clear_and_snapped_to_a_road_node(self):
        rows = self.block["depots"]["rows"]
        self.assertEqual([r[0] for r in rows], [0, 1, 2])
        summary = self.summary["depots"]
        self.assertEqual(summary["bowser"]["basis"], ["mapped fuel store w9"])
        self.assertEqual(summary["bus"]["basis"], ["terminal face nearest the network"])
        self.assertEqual(self.summary["depotsOmitted"], {})
        stands = self.debug["stands"]
        solid = union_all([*(envelope(s) for s in stands), *(lead_zone(s) for s in stands), self.r.terminal])
        taxi = union_all([ln.buffer(w / 2 + ao.TAXI_MARGIN_M) for ln, w in self.r.taxis] + self.r.runways)
        roads = union_all([e["line"].buffer(1.0) for e in self.r.edges])
        sizes = {"bus": ao.VEHICLES["bus"], "bowser": ao.VEHICLES["bowser"], "catering": ar.CATERING_FOOTPRINT_M}
        shapes = []
        for kind, node, lon, lat, heading in rows:
            name = ar.DEPOT_KINDS[kind]
            x, y = lon * 1e5, lat * 1e5
            shape = ao._rect(x, y, heading, *sizes[name])
            self.assertFalse(shape.intersects(solid), name)
            self.assertFalse(shape.intersects(taxi), name)
            self.assertFalse(shape.intersects(roads), name)
            self.assertTrue(all(not shape.intersects(other) for other in shapes))
            shapes.append(shape)
            hop = math.hypot(x - self.r.nodes[node][0], y - self.r.nodes[node][1])
            self.assertLessEqual(hop, ar.DEPOT_SNAP_M)
            self.assertGreater(hop, 1.0)
            incident = [e for e in self.r.edges if node in (e["a"], e["b"])]
            self.assertTrue(incident)
        bowser = next(r for r in rows if r[0] == 1)
        tank = Point(-290, -185)
        self.assertLess(Point(self.r.nodes[bowser[1]]).distance(tank), 15.0)        # the road node nearest the mapped tank
        bus = next(r for r in rows if r[0] == 0)
        self.assertLess(Point(self.r.nodes[bus[1]]).distance(self.r.terminal), 20.0)     # beside the terminal face
        catering = next(r for r in rows if r[0] == 2)
        self.assertGreater(catering[2] * 1e5, 400.0)                                  # the apron edge away from the terminal

    def test_a_kind_with_no_place_is_omitted_and_counted(self):
        features = [f for f in airfield() if f.role != "terminal"]
        t, _ = table(features, blocked=None)
        summary = t["roads"]["summary"]
        self.assertEqual([d for d in t["roads"]["depots"]["rows"] if d[0] == 0], [])
        self.assertEqual(summary["depotsOmitted"], {"bus": "no terminal within reach of the network"})
        self.assertEqual(summary["depots"]["bowser"]["basis"], ["mapped fuel store w9"])
        self.assertIn("catering", summary["depots"])
        # Without the mapped tank the bowser stands at the road node farthest from the stands near the apron edge.
        t, _ = table([f for f in airfield() if f.role != "fuel"])
        self.assertEqual(t["roads"]["summary"]["depots"]["bowser"]["basis"], ["road node near the apron edge farthest from the stands"])

    def test_the_result_does_not_depend_on_the_order_of_the_input(self):
        reference = json.dumps(self.table, sort_keys=True)
        for seed in range(4):
            shuffled = airfield()
            random.Random(seed).shuffle(shuffled)
            self.assertEqual(json.dumps(table(shuffled)[0], sort_keys=True), reference)

    def test_the_rest_of_the_table_is_what_it_was_without_roads(self):
        plain = {k: v for k, v in self.table.items() if k != "roads"}
        service, _ = build()
        service.pop("roads")
        self.assertEqual(sv.encode_service(service, WGS84), plain)
        self.assertEqual(json.dumps(plain), json.dumps(sv.encode_service(service, WGS84)))

    def test_size_is_small_and_grows_with_nodes(self):
        raw = len(json.dumps(self.block, separators=(",", ":")))
        self.assertLess(raw, 6000)
        self.assertLess(raw / len(self.block["nodes"]), 140)              # about 40 bytes a node with its edge, and the summary
        self.assertEqual(self.block["summary"]["nodes"], len(self.block["nodes"]))

    def test_the_node_cap_keeps_the_roads_nearest_the_stands(self):
        with mock.patch.object(ar, "ROADS_MAX_NODES", 90):
            t, _ = table()
        s = t["roads"]["summary"]
        self.assertIn("capped", s)
        self.assertLessEqual(s["nodes"], 90)
        self.assertLess(s["capped"]["kept"], s["capped"]["nodes"])
        self.assertGreaterEqual(s["stands"]["withAccess"], 5)
        self.assertEqual(s["capped"]["limit"], 90 - 2 * 10 - ar.NODE_RESERVE)


class NoRoadsTest(unittest.TestCase):
    def test_a_scene_with_no_roads_and_no_stands_has_no_roads_key(self):
        features = [line("w1", "runway", [(-900, 0), (900, 0)], aeroway="runway"), area("w5", "apron", -300, -350, 300, -160, aeroway="apron")]
        service, _ = build(features, blocked=None)
        self.assertNotIn("roads", service)
        self.assertNotIn("roads", sv.encode_service(service, WGS84))

    def test_stands_with_no_road_and_no_lane_have_no_block_either(self):
        features = [area("w5", "apron", -300, -350, 300, -160, aeroway="apron"),
                    line("w12", "stand", [(0, -260), (0, -215)], aeroway="parking_position")]
        service, _ = build(features, blocked=None)
        self.assertEqual(len(service["rows"]) > 0, True)
        self.assertNotIn("roads", service)

    def test_roles_are_added_for_from_extract_only(self):
        self.assertIsNone(role_of({"highway": "service"}))
        self.assertEqual(extra_role({"highway": "service", "service": "driveway"}), "service_road")
        self.assertEqual(extra_role({"highway": "residential"}), "service_road")
        self.assertIsNone(extra_role({"highway": "footway"}))
        self.assertEqual(extra_role({"aeroway": "fuel"}), "fuel")
        self.assertEqual(extra_role({"man_made": "storage_tank", "content": "kerosene"}), "fuel")
        self.assertIsNone(extra_role({"man_made": "storage_tank", "content": "water"}))


# ------------------------------------------------------------------------------------------------ gaps between road components

BASE = [f for f in airfield() if f.role not in ("service_road", "fuel") and f.id not in ("w21", "w22", "w23", "w24", "w25")]
# BASE: the runway, taxiway, the branch taxiway at x=0, taxilane, apron A, the terminal and four stands (x -102.5, -61.5, 100, 140).


def gap_features(roads, extra=()):
    return BASE + list(roads) + list(extra)


def with_building(*boxes):
    return {"inside a building": [*BLOCKED["inside a building"], *boxes]}


def link_edges(r):
    return [e for e in r.edges if ar.KINDS[e["kind"]] == "link"]


def reachable(table_):
    s = table_["roads"]["summary"]
    return s["reachable"]


class GapTest(unittest.TestCase):
    """The gap-closing rule: a component that holds stands but not the depots is joined to the main one by `link` edges."""

    def built(self, roads, extra=(), blocked=BLOCKED):
        t, debug = table(gap_features(roads, extra), blocked)
        return t, Roads(t["roads"], debug)

    def west_east(self, gap_from=-20, gap_to=20):
        """Two roads along y=-176 with a gap between them; the stands w12 w13 attach to the west one and w14 w15 to the east one."""
        return [road("g1", [(-200, -176), (gap_from, -176)]), road("g2", [(gap_to, -176), (200, -176)])]

    def test_two_components_are_joined_by_one_link_across_the_taxi_lane(self):
        t, r = self.built(self.west_east())
        s = t["roads"]["summary"]
        self.assertEqual(t["roads"]["kinds"], ["mapped", "derived", "access", "link"])    # appended: no index shifts
        self.assertEqual(s["gaps"], {"componentsBefore": 2, "componentsAfter": 1, "links": 1, "lengthM": 40.0,
                                     "stranded": [], "strandedByReason": {}})
        self.assertEqual(s["components"], 1)
        self.assertEqual(s["byKind"]["link"], 3)                     # the approach, the piece on the taxi pavement, the approach
        self.assertEqual(s["lengthM"]["link"], 40.0)
        links = link_edges(r)
        self.assertEqual(sorted(e["line"].length for e in links), [7.5, 7.5, 25.0])
        self.assertEqual(sum(e["crossing"] for e in links), 1)      # only the piece on the branch taxiway's pavement
        self.assertTrue(all(not e["oneway"] and not e["place"] for e in links))
        self.assertEqual(s["stands"]["withAccess"], 4)
        self.assertEqual(s["reachable"]["bowser"], 4)
        self.assertEqual(s["reachable"]["catering"], 4)
        # Without the rule the east stands have no depot: that is what the link repairs.
        with mock.patch.object(ar, "LINK_GAP_MAX_M", 0.0):
            t0, r0 = self.built(self.west_east())
        s0 = t0["roads"]["summary"]
        self.assertEqual(s0["components"], 2)
        self.assertEqual(t0["roads"]["kinds"], ["mapped", "derived", "access"])
        self.assertEqual(s0["reachable"]["bowser"], 2)
        self.assertEqual(s0["gaps"]["strandedByReason"], {"no road within link reach": 2})
        self.assertEqual(sorted(x for x, _ in s0["gaps"]["stranded"]), ["w14", "w15"])

    def test_a_link_across_a_taxi_lane_carries_crossing_exactly_as_a_mapped_edge_does(self):
        t, r = self.built(self.west_east())
        centres = [ln for ln, _ in r.taxis]
        for e in link_edges(r):
            self.assertEqual(bool(e["crossing"]), any(e["line"].crosses(c) for c in centres), e)
        crossing = [e for e in link_edges(r) if e["crossing"]]
        self.assertEqual(len(crossing), 1)
        self.assertAlmostEqual(crossing[0]["line"].centroid.x, 0.0, delta=0.05)
        # The same piece of road is flagged the same when it is mapped: a road along the whole line has the same crossing piece.
        mapped, rm = self.built([road("g1", [(-200, -176), (200, -176)])])
        piece = [e for e in rm.of_kind("mapped") if e["crossing"] and abs(e["line"].centroid.x) < 1.0]
        self.assertEqual(len(piece), 1)
        self.assertAlmostEqual(piece[0]["line"].length, crossing[0]["line"].length, delta=0.02)
        self.assertEqual(t["roads"]["summary"]["crossings"], 1)

    def test_a_gap_too_long_stays_open_and_is_counted_with_its_reason(self):
        t, r = self.built([road("g1", [(-200, -176), (-20, -176)]), road("g2", [(190, -176), (290, -176)])])
        s = t["roads"]["summary"]
        self.assertGreater(190 + 20, ar.LINK_GAP_MAX_M)
        self.assertEqual(t["roads"]["kinds"], ["mapped", "derived", "access"])       # no link, no new kind
        self.assertEqual(link_edges(r), [])
        self.assertEqual(s["components"], 2)
        self.assertEqual(s["gaps"]["links"], 0)
        self.assertEqual((s["gaps"]["componentsBefore"], s["gaps"]["componentsAfter"]), (2, 2))
        self.assertEqual(s["gaps"]["stranded"], [["w14", "no road within link reach"], ["w15", "no road within link reach"]])
        self.assertEqual(s["gaps"]["strandedByReason"], {"no road within link reach": 2})
        self.assertEqual(s["stands"]["withAccess"], 4)
        self.assertEqual(s["reachable"]["bowser"], 2)

    def test_a_link_blocked_by_a_building_takes_a_dog_leg(self):
        roads = [road("g1", [(-200, -176), (60, -176)]), road("g2", [(100, -176), (200, -176)])]
        t, r = self.built(roads)
        straight = link_edges(r)
        self.assertAlmostEqual(sum(e["line"].length for e in straight), 40.0, places=6)
        wall = box(70, -180, 90, -172)
        t, r = self.built(roads, blocked=with_building(wall))
        s = t["roads"]["summary"]
        links = link_edges(r)
        self.assertEqual(s["gaps"]["links"], 1)
        self.assertEqual(s["components"], 1)
        self.assertEqual(len(links), 2)                              # two legs, one connector
        self.assertGreater(sum(e["line"].length for e in links), 40.0)
        self.assertLessEqual(sum(e["line"].length for e in links), ar.LINK_GAP_MAX_M)
        for e in links:
            self.assertFalse(e["line"].intersects(wall), e)
        corner = set(e["a"] for e in links) & set(e["b"] for e in links) | set(e["b"] for e in links) & set(e["a"] for e in links)
        self.assertEqual(len(corner), 1)                             # the two legs meet in one corner
        self.assertEqual(s["reachable"]["bowser"], 4)

    def test_a_link_with_no_way_round_a_building_is_refused_and_counted(self):
        roads = [road("g1", [(-200, -176), (60, -176)]), road("g2", [(100, -176), (200, -176)])]
        t, r = self.built(roads, blocked=with_building(box(70, -345, 90, -161)))
        s = t["roads"]["summary"]
        self.assertEqual(link_edges(r), [])
        self.assertEqual(s["gaps"]["links"], 0)
        self.assertEqual(s["gaps"]["strandedByReason"], {"no clear connector, mostly inside a building": 2})
        self.assertEqual(s["components"], 2)

    def test_a_connector_clear_of_the_aircraft_is_preferred_to_a_shorter_one_under_them(self):
        # A passing place needs no whole stand: a stub context with one aircraft envelope between two road pieces. (In a built
        # airfield a connector under an aircraft nearly always crosses that stand's lead-in strip, which is refused.)
        class Zones:
            def __init__(self, *shapes):
                self.shapes = shapes

            def hits(self, shape, ignore=None):
                return any(g.intersects(shape) for g in self.shapes)

        class Context:
            taxi_tree, taxi_cores, runways, blocked, link_area = None, [], None, None, None
            leads = Zones()
            envelopes = Zones(box(40, -5, 60, 5))

        def graph():
            g = ar.Graph()
            g.add((0.0, 0.0), (25.0, 0.0), 0)
            g.add((75.0, 0.0), (100.0, 0.0), 0)
            return g

        stands = {"a": (0.0, 0.0), "b": (100.0, 0.0)}
        g, notes = graph(), {}
        ar._close_gaps(Context, g, stands, notes)
        links = [e for e in g.edges.items() if e[1][0] == ar.LINK_KIND]
        self.assertEqual(notes["gaps"]["links"], 1)
        self.assertEqual(sum(e[1][3] for e in links), 0)                   # clear of the aircraft ...
        self.assertAlmostEqual(notes["gaps"]["lengthM"], 53.9, delta=0.1)  # ... by a detour longer than the straight 50 m
        self.assertGreater(notes["gaps"]["lengthM"], 50.0)
        self.assertEqual(len(g.components()), 1)
        shape = box(40, -5, 60, 5)
        self.assertFalse(any(LineString(k).intersects(shape) for k, _ in links))
        with mock.patch.object(ar, "LINK_DOGLEG_PAIRS", 0):               # with no detour the straight piece is all there is: flagged place
            g, notes = graph(), {}
            ar._close_gaps(Context, g, stands, notes)
        links = [e for e in g.edges.items() if e[1][0] == ar.LINK_KIND]
        self.assertAlmostEqual(notes["gaps"]["lengthM"], 50.0, places=6)
        self.assertEqual([e[1][3] for e in links], [1, 1])                 # both 25 m pieces pass under the envelope
        self.assertTrue(all(e[1][2] == 0 for e in links))                  # no taxi centre line here

    def test_links_stay_on_the_pavement_and_off_buildings_lead_ins_and_runways(self):
        t, r = self.built(self.west_east())
        stands = r.debug["stands"]
        leads = [lead_zone(s) for s in stands]
        pavement = union_all([box(-300, -350, 300, -160), *(ln.buffer(w / 2 + ao.TAXI_MARGIN_M) for ln, w in r.taxis)]).buffer(ar.LINK_EDGE_TOL_M)
        for e in link_edges(r):
            self.assertTrue(pavement.contains(e["line"]))
            self.assertFalse(e["line"].intersects(r.terminal))
            self.assertFalse(any(e["line"].buffer(ar.ROAD_HALF_WIDTH_M - 0.01).intersects(z) for z in leads))
            self.assertFalse(any(e["line"].intersects(rw) for rw in r.runways))
        self.assertLessEqual(max(e["line"].length for e in link_edges(r)), ar.LINK_GAP_MAX_M)

    def test_a_component_on_another_apron_is_not_joined_across_the_grass(self):
        class Zones:
            def hits(self, shape, ignore=None):
                return False

        class Context:                                  # two aprons 40 m apart with grass between them, and a road piece on each
            taxi_tree, taxi_cores, runways, blocked = None, [], None, None
            leads = envelopes = Zones()
            link_area = prep(union_all([box(-5, -5, 30, 5), box(70, -5, 105, 5)]))

        g, notes = ar.Graph(), {}
        g.add((0.0, 0.0), (25.0, 0.0), 0)
        g.add((75.0, 0.0), (100.0, 0.0), 0)
        ar._close_gaps(Context, g, {"a": (0.0, 0.0), "b": (100.0, 0.0)}, notes)
        self.assertEqual(notes["gaps"]["links"], 0)
        self.assertEqual(notes["gaps"]["stranded"], {"b": "no clear connector, mostly off the apron"})
        self.assertEqual(len(g.components()), 2)
        Context.link_area = prep(box(-5, -5, 105, 5))          # one apron: the same gap is closed
        g = ar.Graph()
        g.add((0.0, 0.0), (25.0, 0.0), 0)
        g.add((75.0, 0.0), (100.0, 0.0), 0)
        notes = {}
        ar._close_gaps(Context, g, {"a": (0.0, 0.0), "b": (100.0, 0.0)}, notes)
        self.assertEqual((notes["gaps"]["links"], len(g.components())), (1, 1))

    def test_the_node_cap_stops_the_links_and_says_so(self):
        t, _ = self.built(self.west_east())
        full = t["roads"]["summary"]["nodes"]
        with mock.patch.object(ar, "_cap", lambda graph, heads, limit, notes: graph), mock.patch.object(ar, "ROADS_MAX_NODES", full - 1):
            t, r = self.built(self.west_east())
        s = t["roads"]["summary"]
        self.assertEqual(link_edges(r), [])
        self.assertEqual(s["gaps"]["links"], 0)
        self.assertEqual(s["gaps"]["strandedByReason"], {"node cap reached": 2})
        self.assertLessEqual(s["nodes"], full - 1)

    def test_the_result_does_not_depend_on_the_order_of_the_input(self):
        features = gap_features(self.west_east(), [line("wL", "stand", [(30, -205), (30, -176)], aeroway="parking_position", ref="99", maxspan="11")])
        reference = json.dumps(table(features)[0], sort_keys=True)
        for seed in range(4):
            shuffled = list(features)
            random.Random(seed).shuffle(shuffled)
            self.assertEqual(json.dumps(table(shuffled)[0], sort_keys=True), reference)

    def test_three_components_are_joined_one_connector_each_shortest_first(self):
        roads = [road("g1", [(-200, -176), (-120, -176)]), road("g2", [(-70, -176), (-20, -176)]), road("g4", [(20, -176), (200, -176)])]
        t, r = self.built(roads)
        s = t["roads"]["summary"]
        self.assertEqual(s["gaps"]["componentsBefore"] - s["gaps"]["componentsAfter"], s["gaps"]["links"])
        self.assertEqual(s["components"], 1)
        self.assertEqual(s["gaps"]["stranded"], [])

    def test_a_gap_free_airfield_is_byte_identical_to_the_output_before_the_rule(self):
        t, _ = table()
        self.assertNotIn("gaps", t["roads"]["summary"])
        self.assertEqual(t["roads"]["kinds"], ["mapped", "derived", "access"])
        # sha1 of the JSON of this table, and of its roads block, as the harness built them before the gap rule.
        self.assertEqual(hashlib.sha1(json.dumps(t, sort_keys=True).encode()).hexdigest(), "4cfa4089a386fac2402a82291a0e6a0c039da44c")
        self.assertEqual(hashlib.sha1(json.dumps(t["roads"], sort_keys=True).encode()).hexdigest(), "1575d5b507b9aa9333cc54f67a3e0e1bf5a858ee")


# ------------------------------------------------------------------------------------------------ windows

LONG_ROAD = road("g1", [(-200, -176), (200, -176)])


def clipped_features(window=None, shift=(0.0, 0.0)):
    """BASE and one long road, as a window sees them: the road clipped to the window `box` and everything moved by `shift` (a
    window projects on its own origin)."""
    out = []
    for f in BASE + [LONG_ROAD]:
        g = f.geometry
        if f.role == "service_road" and window:
            g = g.intersection(box(*window))
            if g.is_empty:
                continue
        out.append(Feature(f.id, f.role, f.tags, affinity.translate(g, *shift)))
    return out


def real(n):
    """A node of a merged block in metres, with the scale `window_table` encodes by (the merge's own frame, near the equator)."""
    return (n[0] * ar.M_PER_DEG_LON_EQ, n[1] * ar.M_PER_DEG_LAT)


def window_table(window=None, shift=(0.0, 0.0)):
    service = {}
    shifted = {"inside a building": [affinity.translate(b, *shift) for b in BLOCKED["inside a building"]]}
    ao.airfield_objects(clipped_features(window, shift), {}, (-3000, -3000, 3000, 3000), shifted, service=service)
    return sv.encode_service(service, lambda x, y: ((x - shift[0]) / ar.M_PER_DEG_LON_EQ, (y - shift[1]) / ar.M_PER_DEG_LAT))


def block(nodes, edges, stands=(), depots=(), kinds=("mapped", "derived", "access"), summary=None):
    """A hand-made `roads` block: nodes [(lon, lat)] (the lists are sorted for the caller), edges [(a, b, kind, oneway, crossing, place)]."""
    return dict(version=1, kinds=list(kinds), depotKinds=["bus", "bowser", "catering"], nodes=[list(n) for n in nodes],
                edges=dict(columns=list(ar.EDGE_COLUMNS), rows=[list(e) for e in edges]),
                stands=dict(columns=["stand", "node"], rows=[list(s) for s in stands]),
                depots=dict(columns=list(ar.DEPOT_COLUMNS), rows=[list(d) for d in depots]), summary=summary or {})


class MergeTest(unittest.TestCase):
    """`merge_service` unions the road blocks of windows: nodes by position, edges, stand access, one depot set."""

    @classmethod
    def setUpClass(cls):
        cls.whole = window_table()
        cls.west = window_table((-400, -400, -40, 100), (3.337, 1.119))        # each window on its own origin
        cls.east = window_table((-60, -400, 400, 100), (-2.481, 5.773))
        cls.third = window_table((-400, -400, 400, 100), (0.5, -7.25))

    def test_windows_each_see_only_part_of_the_roads_and_the_union_has_them_all(self):
        windows = (self.west["roads"], self.east["roads"])
        merged = sv.merge_service([self.west, self.east])["roads"]
        self.assertGreater(merged["summary"]["edges"], max(w["summary"]["edges"] for w in windows))
        self.assertLess(merged["summary"]["nodes"], sum(w["summary"]["nodes"] for w in windows))          # shared nodes are one
        self.assertEqual(merged["summary"]["merged"]["windows"], 2)
        pts = [real(n) for n in merged["nodes"]]
        for w in windows:
            for n in w["nodes"]:                                    # every node of a window is a node of the union (within the snap)
                x, y = real(n)
                self.assertTrue(any(math.hypot(x - p[0], y - p[1]) <= ar.MERGE_SNAP_M + 1e-6 for p in pts), n)
        # No two nodes of the union are closer than the snap distance, and no node is left on the inside of an edge.
        self.assertTrue(all(math.dist(a, b) > ar.MERGE_SNAP_M for a, b in itertools.combinations(pts, 2)))
        for a, b, *_ in merged["edges"]["rows"]:
            seg = LineString([pts[a], pts[b]])
            for i, p in enumerate(pts):
                if i not in (a, b):
                    self.assertGreater(seg.distance(Point(p)), ar.MERGE_SPLIT_M - 1e-6)

    def test_the_union_reaches_the_stands_the_whole_airfield_reaches(self):
        merged = sv.merge_service([self.west, self.east])["roads"]
        whole = self.whole["roads"]
        self.assertEqual({s for s, _ in merged["stands"]["rows"]}, {s for s, _ in whole["stands"]["rows"]})
        self.assertEqual(merged["summary"]["stands"]["withAccess"], whole["summary"]["stands"]["withAccess"])
        self.assertEqual(merged["summary"]["reachable"], whole["summary"]["reachable"])
        self.assertEqual(merged["summary"]["reachableClear"], whole["summary"]["reachableClear"])
        self.assertEqual(merged["summary"]["components"], 1)
        self.assertNotIn("gaps", merged["summary"])
        # The stands reached are those reached from the depots along the merged edges.
        forward = defaultdict(set)
        for a, b, _, oneway, *_ in merged["edges"]["rows"]:
            forward[a].add(b)
            if not oneway:
                forward[b].add(a)
        seen = {row[1] for row in merged["depots"]["rows"] if row[0] == 1}
        todo = list(seen)
        while todo:
            n = todo.pop()
            for m in forward[n] - seen:
                seen.add(m)
                todo.append(m)
        self.assertEqual({s for s, node in merged["stands"]["rows"] if node in seen}, {s for s, _ in whole["stands"]["rows"]})

    def test_the_merge_does_not_depend_on_the_order_of_the_windows_or_on_repeats(self):
        tables = [self.west, self.east, self.third]
        reference = json.dumps(sv.merge_service(tables), sort_keys=True)
        for order in itertools.permutations(tables):
            self.assertEqual(json.dumps(sv.merge_service(list(order)), sort_keys=True), reference)
        again = json.dumps(sv.merge_service([self.east, self.west, self.west, self.third, self.east]), sort_keys=True)
        self.assertEqual(again, reference)
        two = json.dumps(sv.merge_service([self.west, self.east]), sort_keys=True)
        self.assertEqual(json.dumps(sv.merge_service([self.east, self.west]), sort_keys=True), two)

    def test_the_merged_depots_are_one_windows_and_a_whole_window_is_returned_unchanged(self):
        merged = sv.merge_service([self.west, self.east])["roads"]
        kinds = [r[0] for r in merged["depots"]["rows"]]
        self.assertEqual(kinds, sorted(kinds))
        self.assertEqual(len(set(kinds)), len(kinds))                              # at most one of a kind here (no bus depot at all)
        for row in merged["depots"]["rows"]:
            self.assertLess(row[1], len(merged["nodes"]))
        # Windows that agree: the block comes back as it was, summary and all.
        self.assertEqual(sv.merge_service([self.whole, self.whole])["roads"], self.whole["roads"])
        # A window that saw nothing more than another adds nothing to it.
        self.assertEqual(sv.merge_service([self.third, self.third])["roads"], self.third["roads"])

    def test_the_summary_is_recomputed_from_the_merged_graph(self):
        merged = sv.merge_service([self.west, self.east])["roads"]
        s = merged["summary"]
        self.assertEqual(s["nodes"], len(merged["nodes"]))
        self.assertEqual(s["edges"], len(merged["edges"]["rows"]))
        self.assertEqual(sum(s["byKind"].values()), s["edges"])
        names = merged["kinds"]
        self.assertEqual(s["byKind"], {k: sum(1 for e in merged["edges"]["rows"] if names[e[2]] == k) for k in ar.KINDS if k in names and any(names[e[2]] == k for e in merged["edges"]["rows"])})
        self.assertEqual(s["crossings"], sum(e[4] for e in merged["edges"]["rows"]))
        pts = [real(n) for n in merged["nodes"]]
        mapped = sum(math.dist(pts[a], pts[b]) for a, b, k, *_ in merged["edges"]["rows"] if names[k] == "mapped")
        self.assertAlmostEqual(s["lengthM"]["mapped"], mapped, delta=0.2)
        self.assertEqual(s["stands"]["served"], self.whole["roads"]["summary"]["stands"]["served"])
        self.assertEqual(list(s)[-1], "merged")
        json.dumps(merged, allow_nan=False)

    def test_tables_without_roads_merge_without_a_roads_key_and_one_with_roads_keeps_its_block(self):
        bare, _ = table([f for f in airfield() if f.role != "service_road"], blocked=BLOCKED)
        plain = {k: v for k, v in bare.items() if k != "roads"}
        self.assertNotIn("roads", sv.merge_service([plain, plain]))
        whole, _ = table()
        self.assertEqual(sv.merge_service([plain, whole])["roads"], whole["roads"])
        self.assertEqual({r[0] for r in sv.merge_service([bare, whole])["rows"]}, {r[0] for r in whole["rows"]})
        self.assertEqual(sv.merge_service([whole, plain])["roads"], whole["roads"])

    def test_a_poorer_window_adds_nothing_the_richer_one_lacks_and_loses_nothing(self):
        whole, _ = table()
        poorer, _ = table([f for f in airfield() if f.id not in ("w43", "w41")])
        for order in ((whole, poorer), (poorer, whole)):
            merged = sv.merge_service(order)["roads"]
            self.assertEqual(merged["summary"]["reachable"], whole["roads"]["summary"]["reachable"])
            self.assertEqual(merged["stands"]["rows"], whole["roads"]["stands"]["rows"])
            for n in whole["roads"]["nodes"]:
                self.assertIn(n, merged["nodes"])
        self.assertEqual(sv.merge_service([whole, poorer])["roads"], sv.merge_service([poorer, whole])["roads"])

    def test_windows_of_one_extract_agree_on_the_roads(self):
        whole, _ = table()
        west, east = {}, {}
        for bounds, out in (((-3000, -3000, 100.0, 3000), west), ((100.0001, -3000, 3000, 3000), east)):
            ao.airfield_objects(airfield(), {}, bounds, BLOCKED, service=out)
        tables = [sv.encode_service(west, WGS84), sv.encode_service(east, WGS84)]
        self.assertEqual(tables[0]["roads"], whole["roads"])            # roads are over the whole extract, whatever the window
        self.assertEqual(sv.merge_service(tables), whole)

    def test_blocks_of_different_versions_are_refused(self):
        a = block([(0.0, 0.0), (0.0002, 0.0)], [(0, 1, 0, 0, 0, 0)])
        with self.assertRaises(ValueError):
            ar.merge_roads([a, dict(a, version=2)])

    def test_nodes_within_the_snap_are_one_node_and_an_edge_is_split_at_a_node_on_it(self):
        # Window one: a road 0 to 40 m east. Window two: a road that crosses it at 20 m (its end node 1.5 cm off the first road),
        # and a road that starts 3 mm beyond the end of the first.
        east = lambda m: round(m / ar.M_PER_DEG_LON_EQ, 12)   # noqa: E731  degrees of longitude per metre at latitude 0
        north = lambda m: round(m / ar.M_PER_DEG_LAT, 12)     # noqa: E731
        one = block([(0.0, 0.0), (east(40), 0.0)], [(0, 1, 0, 0, 0, 0)], stands=[("s1", 0)])
        pts = sorted([(east(20), north(0.015)), (east(20), north(30)), (east(40.003), 0.0), (east(80), 0.0)])
        at = {p: i for i, p in enumerate(pts)}
        two = block(pts, [(at[(east(20), north(0.015))], at[(east(20), north(30))], 0, 0, 1, 1),
                          (at[(east(40.003), 0.0)], at[(east(80), 0.0)], 0, 0, 0, 0)], stands=[("s2", at[(east(80), 0.0)])])
        merged = ar.merge_roads([one, two])
        xy = [real(n) for n in merged["nodes"]]
        self.assertEqual(len(xy), 5)                                   # 0, 20, 40 (the two ends are one), 80 and (20, 30)
        rows = {(tuple(round(v, 1) for v in xy[a]), tuple(round(v, 1) for v in xy[b])): (k, c, p) for a, b, k, o, c, p in merged["edges"]["rows"]}
        self.assertEqual(len(rows), 4)
        self.assertEqual(sorted(rows), [((0.0, 0.0), (20.0, 0.0)), ((20.0, 0.0), (20.0, 30.0)), ((20.0, 0.0), (40.0, 0.0)), ((40.0, 0.0), (80.0, 0.0))])
        self.assertEqual(rows[((20.0, 0.0), (20.0, 30.0))], (0, 1, 1))  # the crossing road keeps its flags
        self.assertEqual(merged["summary"]["components"], 1)
        self.assertEqual({sid for sid, _ in merged["stands"]["rows"]}, {"s1", "s2"})

    def test_flags_are_or_ed_the_lowest_kind_wins_and_opposed_one_way_edges_become_two_way(self):
        east = lambda m: m / ar.M_PER_DEG_LON_EQ     # noqa: E731
        nodes = [(0.0, 0.0), (east(30), 0.0), (east(60), 0.0)]
        a = block(nodes, [(0, 1, 2, 1, 0, 0), (1, 2, 0, 1, 0, 0)], kinds=("mapped", "derived", "access"))
        b = block(nodes, [(1, 0, 0, 1, 1, 0), (1, 2, 1, 1, 0, 1)], kinds=("mapped", "derived", "access", "link"))
        merged = ar.merge_roads([a, b])
        rows = {(r[0], r[1]): r for r in merged["edges"]["rows"]}
        self.assertEqual(rows[(0, 1)], [0, 1, 0, 0, 1, 0])           # access + mapped -> mapped; opposed one-way -> two-way; crossing 1
        self.assertEqual(rows[(1, 2)], [1, 2, 0, 1, 0, 1])           # the same direction stays one-way; mapped over derived; place 1
        self.assertEqual(merged["kinds"], ["mapped", "derived", "access"])    # no link edge: no link kind
        off = (east(30), 0.0003)
        c = block([*nodes, off], [(0, 3, 3, 0, 0, 0)], kinds=("mapped", "derived", "access", "link"))
        merged = ar.merge_roads([a, c])
        self.assertEqual(merged["kinds"], ["mapped", "derived", "access", "link"])
        self.assertTrue(any(r[2] == 3 for r in merged["edges"]["rows"]))

    def test_the_merge_adds_no_connector_and_lists_the_stands_it_leaves_apart(self):
        east = lambda m: m / ar.M_PER_DEG_LON_EQ     # noqa: E731
        near = block([(0.0, 0.0), (east(30), 0.0)], [(0, 1, 0, 0, 0, 0)], stands=[("s1", 1)], depots=[(1, 0, east(-8), 0.0, 90.0)],
                     summary=dict(depots=dict(bowser=dict(count=1, basis=["road node near the apron edge farthest from the stands"]))))
        far = block([(east(100), 0.0), (east(130), 0.0)], [(0, 1, 0, 0, 0, 0)], stands=[("s2", 1)])
        merged = ar.merge_roads([near, far], {"s1", "s2", "s3"})
        s = merged["summary"]
        self.assertEqual(s["components"], 2)
        self.assertEqual(s["byKind"], {"mapped": 2})                  # nothing was added between the two
        self.assertEqual(s["gaps"]["stranded"], [["s2", "not joined to a depot component"]])
        self.assertEqual(s["stands"]["served"], 3)
        self.assertEqual(s["unreached"], [["s3", "not reached in any window"]])
        self.assertEqual(s["reachable"]["bowser"], 1)
        self.assertEqual(s["depots"]["bowser"]["basis"], ["road node near the apron edge farthest from the stands"])
        self.assertEqual(s["depotsOmitted"], {"bus": "no depot in any window", "catering": "no depot in any window"})

    def test_a_stand_takes_the_access_node_most_windows_give_it_and_a_dead_end_access_stub_is_dropped(self):
        east = lambda m: round(m / ar.M_PER_DEG_LON_EQ, 12)   # noqa: E731
        north = lambda m: round(m / ar.M_PER_DEG_LAT, 12)     # noqa: E731
        road_nodes = [(0.0, 0.0), (east(30), 0.0)]
        head, other = (east(15), north(10)), (east(15), north(20))
        a = block(sorted([*road_nodes, head]), [(0, 1, 0, 0, 0, 0), (0, 2, 2, 0, 0, 0)], stands=[("s1", 2)])
        # sorted order: (0,0), head (east 15), (east 30, 0)  -> head is index 1
        a = block([road_nodes[0], head, road_nodes[1]], [(0, 2, 0, 0, 0, 0), (0, 1, 2, 0, 0, 0)], stands=[("s1", 1)])
        b = block([road_nodes[0], head, road_nodes[1]], [(0, 2, 0, 0, 0, 0), (1, 2, 2, 0, 0, 0)], stands=[("s1", 1)])
        c = block([road_nodes[0], other, road_nodes[1]], [(0, 2, 0, 0, 0, 0), (0, 1, 2, 0, 0, 0)], stands=[("s1", 1)])
        merged = ar.merge_roads([a, b, c])
        chosen = merged["nodes"][merged["stands"]["rows"][0][1]]
        self.assertEqual(chosen, list(head))                           # two windows against one
        names = merged["kinds"]
        stubs = [r for r in merged["edges"]["rows"] if names[r[2]] == "access" and merged["nodes"][r[1]] == list(other)]
        self.assertEqual(stubs, [])                                    # window three's access edge led to a head no stand uses now
        self.assertNotIn(list(other), merged["nodes"])
        self.assertEqual(len(merged["nodes"]), 3)
