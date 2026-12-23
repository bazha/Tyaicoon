# SPDX-License-Identifier: GPL-3.0-or-later
"""The access sites in the city traffic table (#45, part 1): shares per lane, table links, and a city's own sites."""
import json
import math
import tempfile
import unittest
from pathlib import Path

import numpy as np

from harness.access_flow import lane_shares, link_flows
from harness.access_sites import city_sites, hourly
from harness.area_pipeline import AREA, scene_of
from harness.context import ROOT, BuildContext, area
from harness.far_traffic import bake, decode, encode, road_links

FIXTURES = ROOT / "tests/fixtures"
OFFICE, COURTYARD = 111, 113
CLASS = dict(freeKmh=30, laneCapacity=700, greenShare=0.4, alpha=1, beta=4, tripEnds=1, localFloor=5)
FAR = dict(
    classes={k: CLASS for k in ("tertiary", "residential", "living_street")},
    trips=dict(seed=1, origins=8, iterations=2, commuteMinutes=10, gravityMinutes=8, externalShare=0.1),
    purposeShares=[[1, 1, 1]] * 24, scaleAnchor="detectors", hourlyShape="detectors", calibrationHour=8, weekday=0,
    jamDensity=140, waveKmh=18, queueDischargeShare=0.6, classThresholds=[0.8, 0.6, 0.4], spillDepth=4,
    nightFloorShare=0.05,
)  # fmt: skip


class SharedShares(unittest.TestCase):
    def test_the_game_and_the_harness_spread_a_site_alike(self):
        # The same file and numbers as in game/tests/access-flow.test.js.
        fixture = json.loads((FIXTURES / "access-shares.json").read_text())
        shares = lane_shares(fixture["network"])
        self.assertEqual({k: [round(x, 6) for x in v] for k, v in shares.items()}, fixture["shares"])

    def test_lanes_side_by_side_share_the_road_also_beside_a_bus_lane(self):
        network = json.loads((FIXTURES / "access-shares.json").read_text())["network"]
        drive = [l for l in network["lanes"] if l["way"] == 4]
        ends = [n for l in drive for n in (l["from"], l["to"])]
        links, segments = [dict(segment=0, reverse=False)], [dict(way=4, nodes=ends)]
        single = link_flows(network, links, segments, 0)[0]
        self.assertGreater(single[8], 0)
        for l in drive:
            l["order"] = 1
        network["lanes"] += [dict(l, id=l["id"] + "b", order=2) for l in drive]
        network["lanes"] += [dict(l, id=l["id"] + "t", order=0, transit=True) for l in drive]
        twins = {l["id"] for l in drive}
        network["movements"] += [
            {k: v + "b" if v in twins else v for k, v in m.items()}
            for m in network["movements"] if m["from"] in twins or m["to"] in twins
        ]  # fmt: skip
        np.testing.assert_allclose(link_flows(network, links, segments, 0)[0], single)


class LindenRowTable(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with tempfile.TemporaryDirectory() as folder:
            config, state = area(str(FIXTURES / "linden-row/area.json")), {}
            cls.context = BuildContext(config, Path(folder) / "cache", offline=True)
            AREA.run(cls.context, state)
            scene, cls.network = scene_of(state, config)
            cls.sites = cls.network["accessSites"]
            bare = {k: v for k, v in cls.network.items() if k != "accessSites"}
            bare["lanes"] = [{k: v for k, v in l.items() if k != "site"} for l in cls.network["lanes"]]
            cls.city = city_sites(cls.context, bare, cls.context.reference(config["osm_file"]))
        roads = {f["properties"]["osmId"]: f["properties"] for f in scene["geography"]["features"]
                 if f["properties"].get("highway") and f["properties"].get("motorDirections")}  # fmt: skip
        # Service roads are no links of the table: these two are taken as streets of homes.
        for way in (OFFICE, COURTYARD):
            roads[way] = dict(roads[way], highway="residential")
        edges, vertices = {}, {}
        for l in cls.network["lanes"]:
            ends = (l["from"], l["to"])
            forward = l["direction"] == "forward"
            if not forward:
                ends = ends[::-1]
            vertices[ends[0]], vertices[ends[1]] = l["coordinates"][:: 1 if forward else -1][:: len(l["coordinates"]) - 1]
            edge = edges.setdefault((l["way"], *ends), [l["way"], 0, 0, list(ends)])
            edge[1 if forward else 2] = 4
        cls.origin = config["bbox"][:2]
        graph = dict(vertices=list(vertices.items()), ways=list(edges.values()))
        cls.net = road_links(graph, roads, [], cls.origin, FAR)
        cls.net["origin"] = cls.origin
        cls.flows = link_flows(cls.network, cls.net["links"], cls.net["segments"], 0)

    def link(self, way, reverse=False):
        return next(i for i, l in enumerate(self.net["links"])
                    if self.net["segments"][l["segment"]]["way"] == way and l["reverse"] == reverse)  # fmt: skip

    def site(self, way):
        return next(s for s in self.sites["sites"] if way in s["ways"])

    def test_a_dead_end_carries_all_arrivals_in_and_all_departures_out(self):
        office = self.site(OFFICE)
        for hour in (8, 14, 23):
            come, go = hourly(office, self.sites["defaults"], 0, hour)
            both = [self.flows[self.link(OFFICE, r)][hour] for r in (False, True)]
            self.assertAlmostEqual(sum(both), come + go)
            self.assertAlmostEqual(max(both), max(come, go))

    def test_a_street_is_not_an_access_link(self):
        ways = {self.net["segments"][self.net["links"][i]["segment"]]["way"] for i in self.flows}
        self.assertEqual(ways, {OFFICE, COURTYARD})

    def test_the_table_holds_the_flow_of_the_site(self):
        self.assertTrue(self.flows)
        profile = dict(weekly=[[0.5] * 24] * 7, speedReference=dict(freeKmh=30, travelMinutes10KmWeekly=[[20] * 24] * 7))
        plain = bake(dict(self.net), profile, FAR)["fields"]
        table = bake(dict(self.net, access=self.flows), profile, FAR)
        volume = table["fields"]["volume"]
        for i in range(len(self.net["links"])):
            if i in self.flows:
                np.testing.assert_allclose(volume[:, i], self.flows[i], rtol=1e-5)
            else:
                np.testing.assert_allclose(volume[:, i], plain["volume"][:, i], rtol=1e-5)
        data, order = encode(table, dict(origin=self.origin))
        read = decode(data)
        for column, i in enumerate(order):
            for hour in (8, 14, 23) if i in self.flows else ():
                # One stored step of the square-root scale either way.
                stored, density = read["density"][hour, column], self.flows[i][hour] / self.net["links"][i]["free"]
                self.assertLess(abs(math.sqrt(stored / 153) - math.sqrt(density / 153)), 1 / 255 * 1.2)

    def test_a_street_atlas_finds_the_sites_of_the_district(self):
        found = {s["id"]: s for s in self.city["accessSites"]["sites"]}
        self.assertEqual(set(found), {s["id"] for s in self.sites["sites"]})
        for site in self.sites["sites"]:
            self.assertEqual({k: found[site["id"]][k] for k in ("rule", "arrivalsPerDay", "uses")},
                             {k: site[k] for k in ("rule", "arrivalsPerDay", "uses")})  # fmt: skip


if __name__ == "__main__":
    unittest.main()
