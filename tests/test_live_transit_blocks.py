# SPDX-License-Identifier: GPL-3.0-or-later
"""Trip rows carry their GTFS block's ordinal (transitFollow keeps one vehicle at its terminal between them)."""

import tempfile
import unittest
from pathlib import Path
from zipfile import ZipFile

from harness.live_transit import service

TABLES = {
    "calendar": "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n"
    "wd,1,1,1,1,1,0,0,20260101,20261231\n",
    "calendar_dates": "service_id,date,exception_type\n",
    "routes": "route_id,route_short_name,route_type\nr1,1,3\n",
    "trips": "route_id,service_id,trip_id,trip_headsign,block_id,shape_id\n"
    "r1,wd,t1,East,b9,s1\nr1,wd,t2,West,b9,s1\nr1,wd,t3,East,,s1\nr1,wd,t4,East,b2,s1\n",
    "shapes": "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\ns1,53.68,5.28,1\ns1,53.68,5.29,2\n",
    "stops": "stop_id,stop_name,stop_lat,stop_lon\na,A,53.68,5.28\nb,B,53.68,5.29\n",
    "stop_times": "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n"
    + "".join(
        f"{t},08:0{i}:00,08:0{i}:00,a,1\n{t},08:0{i + 1}:00,08:0{i + 1}:00,b,2\n"
        for i, t in enumerate(("t1", "t2", "t3", "t4"))
    ),
}


class BlockOrdinals(unittest.TestCase):
    def test_trip_rows_carry_block_ordinals(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "gtfs.zip"
            with ZipFile(path, "w") as z:
                for name, text in TABLES.items():
                    z.writestr(f"{name}.txt", text)
            rows = {row[0]: row for row in service(str(path), "x", "2026-12-04", "u", "t")["trips"]}
        # Blocks are numbered in sorted order of their ids (b2 -> 0, b9 -> 1); a trip without one has six fields.
        self.assertEqual(rows["t1"][6], 1)
        self.assertEqual(rows["t2"][6], 1)
        self.assertEqual(rows["t4"][6], 0)
        self.assertEqual(len(rows["t3"]), 6)


class EstimatedFleet(unittest.TestCase):
    def test_only_the_shared_block_inherits_a_short_body(self):
        from harness.live_transit import service_models

        compact = dict(id="mini", body="transit", trolley=False, estimatedRoutes=["89"])
        other = dict(id="standard", body="transit", trolley=False)
        rows = [
            ["local", "89", "bus", "", 0, [], 0],
            ["link", "58", "bus", "", 0, [], 0],
            ["normal", "58", "bus", "", 0, [], 1],
            ["wire", "89", "trolleybus", "", 0, [], 0],
            ["unblocked", "58", "bus", "", 0, []],
        ]
        models = service_models({"models": [compact, other]}, {"trips": rows})
        self.assertEqual(models[0]["estimatedTrips"], ["link"])
        self.assertNotIn("estimatedTrips", compact)
        self.assertEqual(models[1], other)

    def test_a_tram_and_a_bus_of_one_number_have_their_own_estimates(self):
        from harness.live_transit import service_models

        bus = dict(id="mini", body="transit", trolley=False, estimatedRoutes=["3"])
        tram = dict(id="tram", body="transit", trolley=False, mode="tram", estimatedRoutes=["3"])
        rows = [
            ["b", "3", "bus", "", 0, [], 0],
            ["t", "3", "tram", "", 0, [], 1],
            ["link", "4", "tram", "", 0, [], 1],
        ]
        models = service_models({"models": [bus, tram]}, {"trips": rows})
        self.assertNotIn("estimatedTrips", models[0])
        self.assertEqual(models[1]["estimatedTrips"], ["link"])
        with self.assertRaisesRegex(ValueError, "tram 3"):
            service_models({"models": [tram, dict(tram, id="other")]}, {"trips": rows})


if __name__ == "__main__":
    unittest.main()
