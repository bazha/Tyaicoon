# SPDX-License-Identifier: GPL-3.0-or-later
"""Traffic of minor roads from what they serve, on a fictional street with driveways."""
import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from shapely.geometry import Point, box, mapping

from harness.access_sites import DEFAULTS, USES, compile_sites, hourly, hours_text, load_defaults, review, review_text, street_ends
from harness.area_pipeline import AREA, scene_of
from harness.context import ROOT, BuildContext
from test_parking import Extract

BBOX = [0.0, 0.0, 0.02, 0.02]
M = 1 / 111320  # degrees per metre at the equator


def lane(way, a, b, start, end, role="local-access", order=0, **extra):
    points = [[start[0] * M, start[1] * M], [end[0] * M, end[1] * M]]
    return {"id": f"{way}:{a}:{b}:{order}", "way": way, "from": a, "to": b, "coordinates": points, "trafficRole": role,
            "highway": "service", **extra}


def both(way, a, b, start, end, **extra):
    return [lane(way, a, b, start, end, **extra), lane(way, b, a, end, start, order=1, **extra)]


def street():
    """A street along y = 500 with junction nodes 1..4 at x = 200, 400, 600, 800."""
    xs = [200, 400, 600, 800]
    return [l for i in range(3) for l in both(1, i + 1, i + 2, (xs[i], 500), (xs[i + 1], 500), role="through")]


def building(key, x, y, w, d, use="residential", floors=1, **props):
    return dict(id=key, geometry=mapping(box(x * M, y * M, (x + w) * M, (y + d) * M)),
                properties=dict(use=use, floors=floors, height_m=3.2 * floors, **props))


def lot(key, x, y, w, d, **extra):
    return dict(id=f"parking-osm-way-{key}", area_m2=float(w * d),
                geometry=mapping(box(x * M, y * M, (x + w) * M, (y + d) * M)), **extra)


def spot(key, x, y, **extra):
    return dict(id=f"parking-osm-node-{key}", geometry=mapping(Point(x * M, y * M)), **extra)


def parking(lots=(), points=(), entrances=()):
    return dict(lots=list(lots), points=list(points), entrances=list(entrances))


DRIVEWAY = both(10, 2, 20, (400, 500), (400, 560))


class AccessSiteTests(unittest.TestCase):
    def compile(self, lanes=None, buildings=(), park=None, **options):
        result, self.owner = compile_sites(BBOX, street() + (lanes or DRIVEWAY), list(buildings), park or parking(), **options)
        self.report = result["report"]
        return result["sites"]

    def one(self, *args, **options):
        sites = self.compile(*args, **options)
        self.assertEqual(len(sites), 1)
        return sites[0]

    # Grouping

    def test_driveways_sharing_a_street_node_stay_apart(self):
        sites = self.compile(DRIVEWAY + both(11, 2, 30, (400, 500), (400, 440)))
        self.assertEqual([(s["ways"], s["gates"]) for s in sites], [([10], [2]), ([11], [2])])

    def test_lanes_joined_behind_the_street_are_one_site_with_two_gates(self):
        site = self.one(DRIVEWAY + both(11, 20, 21, (400, 560), (600, 560)) + both(12, 21, 3, (600, 560), (600, 500)))
        self.assertEqual((site["ways"], site["gates"]), ([10, 11, 12], [2, 3]))
        self.assertEqual(set(self.owner.values()), {site["id"]})

    def test_both_directions_between_two_gates_are_one_site(self):
        self.assertEqual(self.one(both(10, 2, 3, (400, 500), (600, 500)))["gates"], [2, 3])

    def test_a_site_away_from_every_street_has_no_gate(self):
        self.assertEqual(self.one(both(10, 50, 51, (400, 900), (400, 950)))["gates"], [])
        self.assertEqual(self.report["connected"], 0)

    def test_private_roads_and_bus_lanes_are_no_sites(self):
        lanes = both(10, 2, 20, (400, 500), (400, 560), role="restricted-access")
        lanes += both(11, 3, 21, (600, 500), (600, 560), transit=True)
        self.assertEqual(self.compile(lanes), [])

    def test_site_ids_do_not_depend_on_the_lane_order(self):
        lanes = DRIVEWAY + both(11, 20, 21, (400, 560), (400, 600))
        self.assertEqual(self.one(lanes), self.one(lanes[::-1]))

    def test_a_network_without_streets_or_lanes(self):
        result, _ = compile_sites(BBOX, DRIVEWAY, [building("b", 410, 550, 10, 10)], parking())
        self.assertEqual(result["sites"][0]["rule"], "buildings")
        result, _ = compile_sites(BBOX, [], [building("b", 410, 550, 10, 10)], parking([lot(1, 0, 0, 9, 9)]))
        self.assertEqual((result["sites"], result["report"]["parkingWithoutSite"]), ([], ["parking-osm-way-1"]))

    # Rules

    def test_mapped_capacity_takes_the_turnover_of_the_buildings(self):
        site = self.one(buildings=[building("mall", 410, 540, 20, 20, "retail")],
                        park=parking([lot(1, 390, 550, 20, 40, capacity=100)]))
        self.assertEqual((site["rule"], site["status"], site["spaces"], site["arrivalsPerDay"]),
                         ("parking-capacity", "Derived", 100, 350))

    def test_parking_without_a_capacity_uses_its_area_and_storeys(self):
        site = self.one(buildings=[building("offices", 410, 540, 20, 20, "office")],
                        park=parking([lot(1, 390, 550, 20, 50, levels=2)]))
        self.assertEqual((site["rule"], site["status"], site["spaces"], site["arrivalsPerDay"]),
                         ("parking-area", "Estimated", 80, 136))
        self.assertIn("areaPerSpaceM2", site["assumptions"])

    def test_buildings_without_parking_are_reduced_and_say_so(self):
        site = self.one(buildings=[building("flats", 410, 540, 20, 50, floors=5)])
        self.assertEqual(site["rule"], "buildings")
        self.assertAlmostEqual(site["floorAreaM2"], 5000, delta=20)
        self.assertAlmostEqual(site["arrivalsPerDay"], 5000 / 100 * 1.4 * 0.15, delta=0.3)
        self.assertEqual(site["assumptions"], ["noParkingFactor"])

    def test_a_hotel_is_not_reduced_but_the_flats_beside_it_are(self):
        hotel, flats = building("hotel", 410, 540, 20, 50, "hotel", floors=5), building("flats", 370, 540, 20, 50, floors=5)
        site = self.one(buildings=[hotel])
        self.assertAlmostEqual(site["arrivalsPerDay"], 50, delta=0.3)
        self.assertEqual(site["assumptions"], [])
        site = self.one(buildings=[hotel, flats])
        self.assertAlmostEqual(site["arrivalsPerDay"], 50 + 70 * 0.15, delta=0.4)
        self.assertEqual(site["assumptions"], ["noParkingFactor"])

    def test_a_small_car_park_does_not_make_a_hotel_quieter(self):
        hotel = building("hotel", 410, 540, 20, 50, "hotel", floors=5)
        site = self.one(buildings=[hotel], park=parking([lot(1, 390, 550, 15, 20, capacity=4)]))
        self.assertAlmostEqual(site["arrivalsPerDay"], 50, delta=0.3)
        self.assertEqual((site["rule"], site["assumptions"]), ("parking-capacity", ["drop-off-by-floor-area"]))
        site = self.one(buildings=[hotel], park=parking([lot(1, 390, 550, 15, 20, capacity=100)]))
        self.assertEqual((site["arrivalsPerDay"], site["assumptions"]), (150, []))

    def test_parking_of_unknown_size_lifts_the_reduction(self):
        site = self.one(buildings=[building("flats", 410, 540, 20, 50, floors=5)], park=parking(points=[spot(9, 402, 555)]))
        self.assertAlmostEqual(site["arrivalsPerDay"], 70, delta=0.3)
        self.assertEqual(site["assumptions"], [])

    def test_overstated_floor_area_is_capped(self):
        site = self.one(buildings=[building("tower", 410, 540, 150, 170, "retail", floors=26)])
        self.assertEqual((site["arrivalsPerDay"], site["capped"]), (300, True))
        self.assertEqual(self.report["capped"], 1)

    def test_nothing_known_is_close_to_zero(self):
        site = self.one()
        self.assertEqual((site["rule"], site["status"], site["arrivalsPerDay"]), ("fallback", "Synthetic", 1))

    def test_emergency_access_gets_no_cars(self):
        site = self.one(buildings=[building("flats", 410, 540, 20, 50)], services={10: "emergency_access"})
        self.assertEqual((site["rule"], site["arrivalsPerDay"]), ("emergency", 0))

    def test_city_number_wins_and_names_its_source(self):
        row = dict(way=10, arrivals_per_day=60, uses={"hotel": 1}, source="A count")
        site = self.one(park=parking([lot(1, 390, 550, 20, 40, capacity=100)]), settings=dict(sites=[row]))
        self.assertEqual((site["rule"], site["status"], site["arrivalsPerDay"], site["uses"], site["source"]),
                         ("city", "City", 60, {"hotel": 1}, "A count"))

    # What belongs to a site

    def test_a_building_nearer_to_the_street_is_no_destination(self):
        self.assertEqual(self.one(buildings=[building("front", 420, 505, 20, 10)])["rule"], "fallback")

    def test_a_shop_beside_its_car_park_belongs_to_it(self):
        """The street is nearer to the shop than the drive, but the shop's own car park is nearer still."""
        rows = [building("shop", 435, 525, 30, 30, "retail"), building("hotel", 380, 460, 40, 30, "hotel", floors=6)]
        site = self.one(buildings=rows, park=parking([lot(1, 390, 525, 43, 30, capacity=40)]))
        self.assertEqual((site["uses"], site["assumptions"]), ({"shop": 1}, []))

    def test_a_front_across_from_the_mouth_of_a_drive_is_no_destination(self):
        self.assertEqual(self.one(buildings=[building("front", 380, 470, 40, 20)])["rule"], "fallback")

    def test_a_garage_entrance_takes_the_use_of_the_building_above(self):
        mall = building("mall", 420, 505, 100, 100, "retail")
        site = self.one(buildings=[mall], park=parking(entrances=[spot(20, 400, 560, capacity=800)]))
        self.assertEqual((site["arrivalsPerDay"], site["uses"], site["assumptions"]), (2800, {"shop": 1}, ["use-of-neighbours"]))

    def test_doors_of_one_garage_and_a_mapped_lot_count_once(self):
        doors = [spot(8, 401, 555, capacity=50), spot(9, 401, 558, capacity=50)]
        self.assertEqual(self.one(park=parking(entrances=doors))["spaces"], 50)
        self.assertEqual(self.one(park=parking([lot(1, 395, 550, 20, 20, capacity=48)], entrances=doors))["spaces"], 48)
        site = self.one(park=parking([lot(1, 395, 550, 20, 20)], entrances=doors))
        self.assertEqual((site["spaces"], site["rule"]), (50, "parking-capacity"))

    def test_two_garages_of_one_size_both_count(self):
        drive = both(10, 2, 20, (400, 500), (400, 700))
        for second in (50, 51):
            doors = [spot(8, 401, 540, capacity=50), spot(9, 401, 680, capacity=second)]
            self.assertEqual(self.one(drive, park=parking(entrances=doors))["spaces"], 50 + second)
        # Two lots without a capacity, each with a door that states the same size.
        lots = [lot(1, 395, 530, 20, 20), lot(2, 395, 670, 20, 20)]
        doors = [spot(8, 401, 540, capacity=50), spot(9, 401, 680, capacity=50)]
        site = self.one(drive, park=parking(lots, entrances=doors))
        self.assertEqual((site["spaces"], site["assumptions"]), (100, ["unknown-use-as-public"]))

    def test_doors_of_one_garage_need_evidence(self):
        drive = both(10, 2, 20, (400, 500), (400, 700))
        far = [spot(8, 401, 540, capacity=50), spot(9, 401, 680, capacity=50)]
        block = building("block", 405, 530, 40, 160)
        site = self.one(drive, [block], parking(entrances=far))
        self.assertEqual(site["spaces"], 50)
        self.assertIn("repeated-entrance", site["assumptions"])
        named = [dict(d, name="Lime Garage") for d in far]
        self.assertEqual(self.one(drive, park=parking(entrances=named))["spaces"], 50)
        close = [spot(8, 401, 540, capacity=50, name="A"), spot(9, 401, 543, capacity=50, name="B")]
        self.assertEqual(self.one(drive, park=parking(entrances=close))["spaces"], 100)

    def test_kerbside_parking_and_a_distant_lot_have_no_site(self):
        park = parking([lot(1, 395, 510, 10, 30, form="street_side", capacity=9), lot(2, 700, 700, 20, 20, capacity=9)])
        self.assertEqual(self.one(park=park)["rule"], "fallback")
        self.assertEqual(self.report["parkingWithoutSite"], ["parking-osm-way-2"])

    def test_tags_describe_a_plain_building(self):
        plain = building("plain", 410, 540, 20, 50, "unknown")
        for tags, use in (({"tourism": "hotel"}, "hotel"), ({"amenity": "school"}, "school"), ({"amenity": "clinic"}, "care"),
                          ({"shop": "supermarket"}, "shop"), ({"office": "company"}, "work")):
            self.assertEqual(self.one(buildings=[plain], tags={"plain": tags})["uses"], {use: 1}, tags)
        site = self.one(buildings=[plain])
        self.assertEqual(site["uses"], {"housing": 1})
        self.assertIn("unknown-building-as-housing", site["assumptions"])

    def test_building_types_outside_the_shared_vocabulary(self):
        for kind, use in (("commercial", "work"), ("museum", "public"), ("apartments", "housing"), ("yes", "housing")):
            site = self.one(buildings=[building("b", 410, 540, 20, 50, "unknown", building_type=kind)])
            self.assertEqual(site["uses"], {use: 1}, kind)
            self.assertEqual("unknown-building-as-housing" in site["assumptions"], kind == "yes", kind)
        for kind in ("outbuilding", "farm_auxiliary", "ruins"):
            rows = [building("b", 410, 540, 20, 50, "unknown", building_type=kind)]
            self.assertEqual(self.one(buildings=rows)["rule"], "fallback", kind)

    def test_a_car_park_behind_the_end_of_a_drive(self):
        behind = lot(1, 390, 585, 20, 20, capacity=9)
        self.assertEqual(self.one(park=parking([behind]))["spaces"], 9)
        nearer_street = lot(1, 430, 520, 20, 10, capacity=9)
        self.assertEqual(self.one(park=parking([nearer_street]))["rule"], "fallback")

    def test_sheds_and_garages_are_no_destination(self):
        rows = [building("shed", 410, 550, 5, 5, "unknown"), building("garage", 410, 540, 20, 5, "service")]
        self.assertEqual(self.one(buildings=rows)["rule"], "fallback")

    # Settings

    def test_every_default_names_its_status_and_basis(self):
        model = load_defaults({})
        for row in [*model["rates"].values(), *model["values"].values(), *model["patterns"].values()]:
            self.assertIn(row["status"], {"Derived", "Estimated", "Synthetic"})
            self.assertTrue(row["basis"])
        self.assertIn("Guess", model["values"]["noParkingFactor"]["basis"])

    def test_city_replaces_a_guess(self):
        settings = dict(defaults=dict(values=dict(noParkingFactor=0.3), rates=dict(housing=dict(per100M2=2))))
        site = self.one(buildings=[building("flats", 410, 540, 20, 50)], settings=settings)
        self.assertAlmostEqual(site["arrivalsPerDay"], 6, delta=0.1)
        model = load_defaults(settings)
        self.assertEqual((model["values"]["noParkingFactor"]["status"], model["rates"]["housing"]["status"]), ("City", "City"))

    def test_mistakes_in_the_profile_stop_the_build(self):
        row = dict(way=10, arrivals_per_day=5, source="A count")
        for settings, message in (
            (dict(default={}), "unknown keys"),
            (dict(defaults=dict(values=dict(noParking=1))), "unknown key"),
            (dict(defaults=dict(values=dict(areaPerSpaceM2=0))), "positive"),
            (dict(defaults=dict(rates=dict(mall={}))), "not a known use"),
            (dict(defaults=dict(patterns=dict(mall={}))), "not a known use"),
            (dict(defaults=dict(patterns=dict(shop=dict(arrivals=[1] * 24)))), "together"),
            (dict(defaults=dict(patterns=dict(shop=dict(arrivals=[1] * 23, departures=[1] * 24)))), "24 hourly"),
            (dict(defaults=dict(patterns=dict(shop=dict(arrivals=[0] * 24, departures=[1] * 24)))), "all zero"),
            (dict(defaults=dict(patterns=dict(shop=dict(week=[1, 1])))), "a Saturday and a Sunday"),
            (dict(sites=[dict(row, way=99)]), "belongs to 0 sites"),
            (dict(sites=[dict(row, source="")]), "needs a source"),
            (dict(sites=[dict(row, arrivals_per_day=-1)]), "non-negative"),
            (dict(sites=[row, row]), "two entries"),
        ):
            with self.assertRaisesRegex(ValueError, message):
                self.compile(settings=settings)


class PatternTests(unittest.TestCase):
    def setUp(self):
        self.model = load_defaults({})

    def day(self, use, weekday, number=100):
        return [hourly(dict(arrivalsByUse={use: number}), self.model, weekday, h) for h in range(24)]

    def test_every_printed_curve_adds_up_to_a_day(self):
        patterns = json.loads(DEFAULTS.read_text())["patterns"]
        self.assertEqual(set(patterns), set(USES))
        for use, pattern in patterns.items():
            for part in (pattern, pattern.get("weekend", pattern)):
                for key in ("arrivals", "departures"):
                    self.assertEqual(len(part[key]), 24)
                    self.assertAlmostEqual(sum(part[key]), 100, places=6, msg=(use, key))

    def test_a_week_averages_the_daily_number_and_every_car_leaves(self):
        for use in USES:
            days = [self.day(use, weekday) for weekday in range(7)]
            self.assertAlmostEqual(sum(a for day in days for a, _ in day), 700, delta=0.5, msg=use)
            for day in days:
                self.assertAlmostEqual(sum(a for a, _ in day), sum(d for _, d in day), delta=0.05, msg=use)

    def test_no_car_park_holds_more_cars_than_spaces(self):
        """The turnover of a space and the hours of its use have to fit together."""
        for use in USES:
            for weekday in (0, 5, 6):
                standing, low, high = 0, 0, 0
                for arrived, left in self.day(use, weekday, self.model["rates"][use]["perSpace"]):
                    standing += arrived - left
                    low, high = min(low, standing), max(high, standing)
                self.assertLessEqual(high - low, 1, (use, weekday))

    def test_each_kind_of_place_has_its_own_day(self):
        def total(use, weekday, first, last, side=0):
            return sum(row[side] for row in self.day(use, weekday)[first:last])

        self.assertGreater(total("work", 0, 6, 12), 2 * total("work", 0, 12, 20))  # fills in the morning
        self.assertGreater(total("work", 0, 15, 20, 1), total("work", 0, 6, 12, 1))  # empties in the evening
        self.assertGreater(total("housing", 0, 6, 10, 1), total("housing", 0, 6, 10) * 3)
        self.assertGreater(total("housing", 0, 16, 20), total("housing", 0, 16, 20, 1) * 1.5)
        self.assertGreater(total("shop", 5, 12, 17), total("shop", 0, 12, 17))  # a Saturday afternoon
        self.assertGreater(min(a for a, _ in self.day("hotel", 0)), 0)  # a trickle all day
        self.assertLess(max(a for a, _ in self.day("hotel", 0)), 10)

    def test_a_mixed_site_adds_the_hours_of_its_uses(self):
        mixed = hourly(dict(arrivalsByUse=dict(work=60, housing=40)), self.model, 1, 8)
        parts = self.day("work", 1, 60)[8], self.day("housing", 1, 40)[8]
        self.assertAlmostEqual(mixed[0], parts[0][0] + parts[1][0])
        self.assertAlmostEqual(mixed[1], parts[0][1] + parts[1][1])

    @unittest.skipUnless(shutil.which("node"), "needs Node.js")
    def test_the_game_counts_the_same_hours(self):
        site = dict(arrivalsByUse={use: 10 + i for i, use in enumerate(USES)})
        script = f"""import {{siteHour}} from {json.dumps((ROOT / 'game/src/traffic-access.js').as_uri())};
            const [site, patterns] = JSON.parse(await new Response(process.stdin).text());
            console.log(JSON.stringify(Array.from({{length: 168}}, (_, h) => siteHour(site, patterns, Math.floor(h / 24), h % 24))));"""
        run = subprocess.run(["node", "--input-type=module", "-e", script], check=True, capture_output=True, text=True,
                             input=json.dumps([site, self.model["patterns"]]))
        for h, row in enumerate(json.loads(run.stdout)):
            arrivals, departures = hourly(site, self.model, h // 24, h % 24)
            self.assertAlmostEqual(row["arrivals"], arrivals, msg=f"hour {h}")
            self.assertAlmostEqual(row["departures"], departures, msg=f"hour {h}")

    def test_a_city_curve_is_scaled_and_drops_the_generic_weekend(self):
        change = dict(arrivals=[0] * 12 + [5] + [0] * 11, departures=[0] * 13 + [7] + [0] * 10, week=[2, 2, 2])
        self.model = load_defaults(dict(defaults=dict(patterns=dict(shop=change))))
        self.assertEqual((self.day("shop", 0)[12], self.day("shop", 6)[13]), ((100, 0), (0, 100)))
        self.assertEqual(self.model["patterns"]["shop"]["status"], "City")


class ReviewTests(unittest.TestCase):
    def test_uses_share_the_arrivals_after_reductions_and_the_cap(self):
        sites = {s["ways"][0]: s for s in self.network()["accessSites"]["sites"]}
        for site in sites.values():
            self.assertAlmostEqual(sum(site["arrivalsByUse"].values()), site["arrivalsPerDay"], delta=0.1)
        self.assertEqual((sites[12]["arrivalsByUse"], sites[11]["arrivalsByUse"]), ({"shop": 300}, {"public": 1}))

    def test_hours_of_one_site(self):
        network = self.network()
        text = hours_text(review(network, way=13), network["accessSites"]["defaults"])
        self.assertEqual(len(text.splitlines()), 28)
        self.assertRegex(text.splitlines()[-1], r"^day +21\.\d / +21\.\d")

    def network(self, **options):
        """Way 10 has flats, 11 nothing, 12 an overstated tower, 13 an office car park with a mapped capacity."""
        lanes = DRIVEWAY + both(11, 1, 21, (200, 500), (200, 440)) + both(12, 3, 22, (600, 500), (600, 560))
        lanes += both(13, 4, 23, (800, 500), (800, 440))
        buildings = [building("flats", 410, 540, 20, 50), building("tower", 610, 540, 80, 80, "retail", floors=26),
                     building("offices", 810, 430, 20, 20, "office")]
        park = parking([lot(1, 790, 430, 15, 20, capacity=10), lot(2, 900, 900, 9, 9)])
        result, owner = compile_sites(BBOX, street() + lanes, buildings, park, **options)
        lanes = [l | ({"site": owner[l["id"]]} if l["id"] in owner else {}) for l in street() + lanes]
        return dict(lanes=lanes, accessSites=result)

    def ways(self, *args, **filters):
        return [(s["review"], s["ways"][0]) for s in review(*args, **filters)["sites"]]

    def test_the_weakest_estimates_come_first(self):
        self.assertEqual(self.ways(self.network()), [("fallback", 11), ("capped", 12), ("guess", 10), ("rest", 13)])

    def test_a_city_value_is_no_guess(self):
        network = self.network(settings=dict(defaults=dict(values=dict(noParkingFactor=0.3))))
        self.assertIn(("estimate", 10), self.ways(network))

    def test_filters(self):
        network = self.network()
        self.assertEqual(self.ways(network, rule="fallback"), [("fallback", 11)])
        self.assertEqual(self.ways(network, assumption="noParkingFactor"), [("capped", 12), ("guess", 10)])
        self.assertEqual(self.ways(network, way=13), [("rest", 13)])
        for filters, message in ((dict(rule="fallbak"), "This area has: buildings"), (dict(assumption="x"), "noParkingFactor"),
                                 (dict(way=1), "belongs to no site")):
            with self.assertRaisesRegex(ValueError, message):
                review(network, **filters)
        with self.assertRaisesRegex(ValueError, "access_sites"):
            review({})

    def test_text_names_the_rule_the_way_and_the_lost_car_park(self):
        text = review_text(review(self.network()))
        self.assertIn("4 of 4 sites", text)
        self.assertRegex(text, r"17/day  parking-capacity  \|  work 100%  \|  10 spaces")
        self.assertRegex(text, r"Nothing known \(1\)\n +1/day  fallback  \|  use unknown  \|  way 11")
        self.assertIn("Car parks no access road reaches (1)\n  parking-osm-way-2", text)


class PipelineTests(unittest.TestCase):
    def test_sites_from_an_extract(self):
        """A street with a hotel drive, an emergency access and a garage door, from OSM tags to the lane network."""
        osm = Extract()
        west, a, b, c, east = (osm.node(x, 50) for x in (5, 30, 50, 70, 95))
        ends = [osm.node(30, 60), osm.node(50, 60), osm.node(70, 60, 77, amenity="parking_entrance", capacity="40")]

        def way(key, refs, **tags):
            nds = "".join(f'<nd ref="{r}"/>' for r in refs)
            osm.ways.append(f'<way id="{key}">{nds}{Extract.tags(tags)}</way>')

        way(1, [west, a, b, c, east], highway="tertiary")
        way(10, [a, ends[0]], highway="service", service="driveway")
        way(11, [b, ends[1]], highway="service", service="emergency_access")
        way(12, [c, ends[2]], highway="service")
        osm.square(20, 31, 58, 4, {"building": "yes", "tourism": "hotel", "building:levels": "4"})
        with tempfile.TemporaryDirectory() as folder:
            (Path(folder) / "area.osm").write_text(osm.text())
            config = dict(id="toy", bbox=[5.0, 53.0, 5.01, 53.01], osm_file="area.osm", traffic=True, access_sites=True,
                          source=dict(name="Test", url="urn:test", license="GPL-3.0-or-later", status="Synthetic"),
                          _directory=folder)
            state = {}
            AREA.run(BuildContext(config, Path(folder) / "cache", offline=True), state,
                     only={"geography", "buildings", "traffic", "parking", "access-sites"})
        network = state["_lanes"]
        sites = {s["ways"][0]: s for s in network["accessSites"]["sites"]}
        self.assertEqual({way: s["rule"] for way, s in sites.items()},
                         {10: "buildings", 11: "emergency", 12: "parking-capacity"})
        self.assertEqual((sites[10]["uses"], sites[12]["spaces"]), ({"hotel": 1}, 40))
        self.assertEqual({l["way"]: l.get("site") for l in network["lanes"]},
                         {1: None, **{way: s["id"] for way, s in sites.items()}})

    def test_a_fictional_district_keeps_the_origin_of_the_rates(self):
        model = load_defaults({})
        lanes = dict(provenance={}, accessSites=dict(sites=[dict(status="Estimated")], defaults=model))
        state = dict(_lanes=lanes, buildings=dict(features=[]), geography=dict(features=[]),
                     metrics=dict(land_cover=dict(areaBySourceM2={}), buildings={}, geography={}))
        source = dict(name="Test", url="urn:test", license="GPL-3.0-or-later", status="Synthetic")
        result = scene_of(state, dict(source=source))[1]["accessSites"]
        self.assertEqual(result["sites"][0]["status"], "Synthetic")
        self.assertEqual(result["defaults"], model)

    def test_access_sites_needs_the_lane_network(self):
        with tempfile.TemporaryDirectory() as folder:
            context = BuildContext(dict(id="toy", bbox=BBOX, access_sites=True, _directory=folder), Path(folder) / "cache")
            with self.assertRaisesRegex(ValueError, "traffic"):
                AREA.run(context, {}, only={"access-sites"})


class StreetEndTests(unittest.TestCase):
    """A street that leads only to access roads belongs to their site."""

    def ends(self, *roads):
        lanes = [lane(way, a, b, (0, 0), (0, 0), role=role, direction=d) for way, a, b, role in roads
                 for a, b, d in ((a, b, "forward"), (b, a, "backward"))]
        moves = [{"from": p["id"], "to": q["id"]} for p in lanes for q in lanes
                 if p["to"] == q["from"] and p["from"] != q["to"]]
        found = street_ends(lanes, moves)
        return sorted({l["way"] for l in lanes if l["id"] in found})

    def test_a_street_before_a_dead_end_is_part_of_it_and_so_is_the_one_before(self):
        crossing = [(1, 1, 2, "through"), (2, 2, 3, "through"), (3, 2, 4, "local-through")]
        self.assertEqual(self.ends(*crossing, (4, 4, 5, "local-access")), [3])
        self.assertEqual(self.ends(*crossing, (5, 4, 6, "local-through"), (4, 6, 5, "local-access")), [3, 5])

    def test_a_street_that_goes_on_or_leaves_the_map_stays_a_street(self):
        self.assertEqual(self.ends((1, 1, 2, "through"), (2, 2, 3, "through"), (4, 2, 5, "local-access")), [])
        self.assertEqual(self.ends((1, 1, 2, "through")), [])

    def test_a_turn_rule_does_not_end_a_street(self):
        lanes = [lane(1, 1, 2, (0, 0), (0, 0), role="through", direction="forward"),
                 lane(1, 2, 3, (0, 0), (0, 0), role="through", direction="forward"),
                 lane(4, 2, 5, (0, 0), (0, 0), direction="forward")]
        self.assertEqual(street_ends(lanes, [{"from": "1:1:2:0", "to": "4:2:5:0"}]), set())


if __name__ == "__main__":
    unittest.main()
