# SPDX-License-Identifier: GPL-3.0-or-later
import json
import math
import random
import unittest
from collections import defaultdict
from unittest import mock

from shapely import union_all
from shapely.geometry import LineString, Point, box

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


class MergeTest(unittest.TestCase):
    def test_roads_come_whole_from_the_table_with_the_most_edges(self):
        whole, _ = table()
        poorer_features = [f for f in airfield() if f.id not in ("w43", "w41")]
        poorer, _ = table(poorer_features)
        self.assertLess(len(poorer["roads"]["edges"]["rows"]), len(whole["roads"]["edges"]["rows"]))
        for order in ((whole, poorer), (poorer, whole)):
            merged = sv.merge_service(order)
            self.assertEqual(merged["roads"], whole["roads"])
        self.assertEqual(sv.merge_service([whole, whole])["roads"], whole["roads"])
        # A window that saw no road does not remove the roads of another; the rows still merge stand by stand.
        bare, _ = table([f for f in airfield() if f.role != "service_road"])
        self.assertEqual(sv.merge_service([bare, whole])["roads"], whole["roads"])
        self.assertEqual({r[0] for r in sv.merge_service([bare, whole])["rows"]}, {r[0] for r in whole["rows"]})

    def test_equal_tables_tie_on_the_encoding_and_the_merge_is_order_independent(self):
        a, _ = table()
        b = json.loads(json.dumps(a))
        b["roads"]["nodes"][0][0] += 1e-7
        for order in ((a, b), (b, a)):
            self.assertEqual(sv.merge_service(order)["roads"], min((a["roads"], b["roads"]), key=lambda r: json.dumps(r, sort_keys=True, separators=(",", ":"))))

    def test_tables_without_roads_merge_without_a_roads_key(self):
        bare, _ = table([f for f in airfield() if f.role != "service_road"], blocked=BLOCKED)
        plain = {k: v for k, v in bare.items() if k != "roads"}
        self.assertNotIn("roads", sv.merge_service([plain, plain]))

    def test_windows_of_one_extract_agree_on_the_roads(self):
        whole, _ = table()
        west, east = {}, {}
        for bounds, out in (((-3000, -3000, 100.0, 3000), west), ((100.0001, -3000, 3000, 3000), east)):
            ao.airfield_objects(airfield(), {}, bounds, BLOCKED, service=out)
        tables = [sv.encode_service(west, WGS84), sv.encode_service(east, WGS84)]
        self.assertEqual(tables[0]["roads"], whole["roads"])            # roads are over the whole extract, whatever the window
        self.assertEqual(sv.merge_service(tables), whole)


if __name__ == "__main__":
    unittest.main()
