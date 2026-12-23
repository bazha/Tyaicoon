# SPDX-License-Identifier: GPL-3.0-or-later
import copy
import json
import re
import shutil
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from test_cli import CityCommands

from deploy.pack_scene import pack_scene
from harness.calendar import WEEKDAYS, check_bindings, compile_calendar, furnish, schedule
from harness.context import ROOT

SCENE = {"clock": {"date": "2026-12-24", "timeZone": "Europe/Stockholm"}, "decorations": [
    {"id": "stall", "from": "2026-12-01", "to": "2027-01-06"}, {"id": "tree", "from": "12-01", "to": "01-06"}]}
DAY = [["10:00", "21:00"]]
WINTER = {"from": "12-01", "to": "01-06", "weekly": {"sat": DAY}}
SOURCE = {"name": "Programme of the fair", "url": "https://example.org/fair", "status": "Observed"}
SHOW = {"id": "midnight", "start": "2026-12-31T22:00", "end": "2027-01-01T01:00"}


def calendar(rules, *entries):
    return {"version": 1, "rules": rules, "entries": list(entries)}


def compiled(rules, *entries, scene=SCENE):
    return compile_calendar(calendar(rules, *entries), scene)


def one(kind, **rule):
    """The compiled rule of a calendar with one entry, `fair`, that follows one rule, `r`."""
    return compiled({"r": {"kind": kind, **rule}}, {"id": "fair", kind: "r"})["rules"]["r"]


def hours(weekly=None, dates=None):
    return {"weekly": weekly or {}, "dates": dates or {}}


class CalendarTests(unittest.TestCase):
    def refused(self, *parts):
        return self.assertRaisesRegex(ValueError, ".*".join(map(re.escape, parts)))

    def test_the_four_schedules_compile_to_the_contract(self):
        rules = {
            "winter": {"kind": "stands", "from": "12-01", "to": "01-06"},
            "garland": {"kind": "lit", "follows": "lamps", "until": "23:00"},
            "sign": {"kind": "lit", "hours": {"weekly": {"fri": [["18:00", "02:00"]]}}, "level": 0.5},
            "ride": {"kind": "open", "hours": {"weekly": {"sat": [["15:00", "21:00"], ["10:00", "14:00"]], "sun": []},
                                               "dates": {"2026-12-25": [], "2026-12-24": [["10:00", "17:00"]]}}},
            "shows": {"kind": "performs", "shows": [SHOW]},
        }
        entries = [{"id": "ride", "site": "square", "stands": "winter", "lit": "garland", "open": "ride", "performs": "shows"},
                   {"id": "kiosk", "site": "square", "stands": "winter", "lit": "sign"}, {"id": "tower"}]
        document = calendar(rules, *entries)
        before = copy.deepcopy(document)
        out = compile_calendar(document, SCENE)
        self.assertEqual(document, before)
        self.assertEqual(out, {"version": 1, "entries": entries, "rules": {
            "winter": {"kind": "stands", "from": "12-01", "to": "01-06"},
            "garland": {"kind": "lit", "follows": "lamps", "until": "23:00", "level": 1},
            "sign": {"kind": "lit", "hours": hours({"fri": [["18:00", "02:00"]]}), "level": 0.5},
            "ride": {"kind": "open", "hours": hours({"sat": [["10:00", "14:00"], ["15:00", "21:00"]], "sun": []},
                                                    {"2026-12-24": [["10:00", "17:00"]], "2026-12-25": []})},
            "shows": {"kind": "performs", "shows": [SHOW]}}})
        self.assertEqual(compile_calendar(out, SCENE), out)

    def test_a_decoration_gives_its_entry_its_days(self):
        out = compiled({}, {"id": "market", "decoration": "stall"}, {"id": "fir", "decoration": "tree"})
        self.assertEqual(out["entries"], [{"id": "market", "decoration": "stall", "stands": "stands-2026-12-01-to-2027-01-06"},
                                          {"id": "fir", "decoration": "tree", "stands": "stands-12-01-to-01-06"}])
        self.assertEqual(out["rules"], {"stands-2026-12-01-to-2027-01-06": {"kind": "stands", "from": "2026-12-01", "to": "2027-01-06"},
                                        "stands-12-01-to-01-06": {"kind": "stands", "from": "12-01", "to": "01-06"}})
        self.assertEqual(compile_calendar(out, SCENE), out)

    def test_decorations_with_the_same_days_share_a_rule(self):
        scene = dict(SCENE, decorations=[{"id": k, "from": "12-01", "to": "01-06"} for k in ("a", "b")])
        out = compiled({}, {"id": "x", "decoration": "a"}, {"id": "y", "decoration": "b"}, scene=scene)
        self.assertEqual(list(out["rules"]), ["stands-12-01-to-01-06"])

    def test_authored_days_may_repeat_those_of_the_decoration_and_not_contradict_them(self):
        same = {"days": {"kind": "stands", "from": "2026-12-01", "to": "2027-01-06"}}
        entry = {"id": "market", "decoration": "stall", "stands": "days"}
        self.assertEqual(compiled(same, entry), calendar(same, entry))
        with self.refused("entry 'market'", "stands contradicts decoration 'stall'"):
            compiled({"days": dict(same["days"], to="2027-01-05")}, entry)
        taken = {"stands-12-01-to-01-06": {"kind": "stands", "from": "12-01", "to": "01-05"}}
        with self.refused("rule 'stands-12-01-to-01-06'", "decoration 'tree'"):
            compiled(taken, {"id": "fir", "decoration": "tree"}, {"id": "x", "stands": "stands-12-01-to-01-06"})

    def test_presence_keeps_the_days_of_the_decorations(self):
        for first, last in (("12-01", "01-06"), ("02-29", "02-29"), ("2026-12-05", "2027-01-06"), ("2028-02-29", "2028-02-29")):
            with self.subTest(first=first):
                self.assertEqual(one("stands", **{"from": first, "to": last}), {"kind": "stands", "from": first, "to": last})
        for first, last, message in (("12-01", "2027-01-06", "mixes"), ("2027-01-06", "2026-12-01", "ends before"),
                                     ("2027-02-29", "2027-03-01", "not in the calendar"), ("12-1", "12-24", "MM-DD or YYYY-MM-DD")):
            with self.subTest(message=message), self.refused("rule 'r'", "(from, to)", message):
                one("stands", **{"from": first, "to": last})

    def test_hours_are_checked(self):
        for weekly, message in (
            ({"mon": [["9:00", "21:00"]]}, ".mon needs a time as HH:MM"),
            ({"mon": [["24:00", "02:00"]]}, ".mon needs a time as HH:MM"),
            ({"mon": [["10:00", "24:01"]]}, ".mon needs a time as HH:MM"),
            ({"mon": [["10:00", "10:00"]]}, ".mon has an empty interval"),
            ({"mon": [["10:00"]]}, ".mon needs a start and an end"),
            ({"mon": None}, ".mon needs a list"),
            ({"mon": [["10:00", "15:00"], ["14:00", "16:00"]]}, ".mon has intervals that overlap"),
            ({"mon": [["22:00", "02:00"], ["23:00", "24:00"]]}, ".mon has intervals that overlap"),
            ({"mon": [["22:00", "02:00"]], "tue": [["01:00", "03:00"]]}, ".mon runs past midnight into the hours of tue"),
            ({"sun": [["22:00", "02:00"]], "mon": [["00:00", "03:00"]]}, ".sun runs past midnight into the hours of mon"),
            ({"monday": DAY}, " has unknown keys: monday"),
        ):
            for kind in ("open", "lit"):
                with self.subTest(message=message, kind=kind), self.refused("rule 'r': hours.weekly" + ("" if message[0] == " " else message.split(" ")[0]), message.split(" ", 1)[1]):
                    one(kind, hours={"weekly": weekly})
        for day in ("2027-02-29", "02-30", "2-5", "20261225"):
            with self.subTest(day=day), self.refused("rule 'r': hours.dates", day):
                one("open", hours={"dates": {day: []}})
        with self.refused("rule 'r': hours.dates.2026-12-25", "overlap"):
            one("open", hours={"dates": {"2026-12-25": [["10:00", "15:00"], ["14:00", "16:00"]]}})
        with self.refused("rule 'r': hours needs a day"):
            one("open", hours={})

    def test_a_date_may_come_back_every_year(self):
        dates = {"2026-12-25": [["12:00", "15:00"]], "12-25": [], "02-29": [["15:00", "16:00"], ["10:00", "11:00"]]}
        out = one("open", hours={"dates": dates})["hours"]
        self.assertEqual(out, hours(dates={"02-29": [["10:00", "11:00"], ["15:00", "16:00"]], "12-25": [], "2026-12-25": [["12:00", "15:00"]]}))
        self.assertEqual(list(out["dates"]), ["02-29", "12-25", "2026-12-25"])
        with self.refused("rule 'r': hours.dates.12-25", "overlap"):
            one("open", hours={"dates": {"12-25": [["10:00", "15:00"], ["14:00", "16:00"]]}})

    def test_periods_replace_the_week_for_a_part_of_the_year(self):
        summer = {"from": "2027-06-01", "to": "2027-08-31", "weekly": {"sun": [], "fri": [["20:00", "02:00"], ["10:00", "12:00"]]}}
        tidy = dict(summer, weekly={"fri": [["10:00", "12:00"], ["20:00", "02:00"]], "sun": []})
        for kind in ("open", "lit"):
            with self.subTest(kind=kind):
                self.assertEqual(one(kind, hours={"periods": [summer, WINTER]})["hours"], {**hours(), "periods": [tidy, WINTER]})
        # Without a period the key stays away, so that a calendar compiled before there were any is unchanged.
        self.assertEqual(one("open", hours={"weekly": {"mon": DAY}, "periods": []})["hours"], hours({"mon": DAY}))
        for periods, message in (
            ({}, "hours.periods needs a list"), ([WINTER, "summer"], "hours.periods[1] needs to be an object"),
            ([{"from": "12-01", "to": "01-06"}], "hours.periods[0] needs weekly"), ([dict(WINTER, dates={})], "hours.periods[0] has unknown keys: dates"),
            ([dict(WINTER, to="2027-01-06")], "hours.periods[0] (from, to) mixes"), ([dict(WINTER, to="01-32")], "hours.periods[0] (from, to) has a day"),
            ([dict(summer, to="2027-05-01")], "hours.periods[0] (from, to) ends before"), ([dict(WINTER, weekly={})], "hours.periods[0].weekly needs a weekday"),
            ([dict(WINTER, weekly=[])], "hours.periods[0].weekly needs to be an object"),
            ([dict(WINTER, weekly={"monday": DAY})], "hours.periods[0].weekly has unknown keys: monday"),
            ([dict(WINTER, weekly={"mon": [["10:00", "15:00"], ["14:00", "16:00"]]})], "hours.periods[0].weekly.mon has intervals that overlap"),
            ([dict(WINTER, weekly={"sun": [["22:00", "02:00"]], "mon": [["01:00", "03:00"]]})],
             "hours.periods[0].weekly.sun runs past midnight into the hours of mon"),
        ):
            with self.subTest(message=message), self.refused("rule 'r'", message):
                one("open", hours={"periods": periods})
        with self.refused("rule 'r': hours needs a day in weekly or dates, or a period"):
            one("open", hours={"periods": []})

    def test_hours_that_only_touch_are_kept(self):
        for weekly in ({"mon": [["22:00", "02:00"]], "tue": [["02:00", "03:00"]]}, {"mon": [["10:00", "12:00"], ["12:00", "24:00"]]},
                       {"fri": [["18:00", "00:00"]], "sat": [["00:00", "24:00"]]}):
            with self.subTest(weekly=weekly):
                self.assertEqual(one("open", hours={"weekly": weekly})["hours"], hours(weekly))

    def test_lights_are_checked(self):
        for rule, message in (
            ({}, "either follows or hours"), ({"follows": "lamps", "hours": hours({"mon": DAY})}, "either follows or hours"),
            ({"follows": "sun"}, "follows needs to be 'lamps'"), ({"follows": "lamps", "until": "24:00"}, "until needs a time"),
            ({"follows": "lamps", "until": "12:00"}, "until may not be 12:00"), ({"hours": hours({"mon": DAY}), "until": "23:00"}, "until beside hours"),
            ({"follows": "lamps", "level": 1.5}, "level needs"), ({"follows": "lamps", "level": -1}, "level needs"),
            ({"follows": "lamps", "level": True}, "level needs"), ({"follows": "lamps", "dim": 1}, "unknown keys: dim"),
        ):
            with self.subTest(rule=rule), self.refused("rule 'r'", message):
                one("lit", **rule)
        self.assertEqual(one("lit", follows="lamps", until="01:30", level=0), {"kind": "lit", "follows": "lamps", "until": "01:30", "level": 0})

    def test_shows_are_checked(self):
        for changes, message in (
            ({"end": SHOW["start"]}, "end is not after start"), ({"end": "2026-12-31T21:00"}, "end is not after start"),
            ({"start": "2026-12-31"}, "start needs a local date and time"), ({"start": "2026-02-30T10:00"}, "start needs"),
            ({"end": "2027-01-01T24:00"}, "end needs"), ({"start": "2026-12-31T22:00Z"}, "start needs"), ({"length": 1}, "unknown keys: length"),
        ):
            with self.subTest(changes=changes), self.refused("rule 'r': show 'midnight'", message):
                one("performs", shows=[{**SHOW, **changes}])
        with self.refused("rule 'r'", "shows needs"):
            one("performs", shows=[])
        other = dict(SHOW, id="late", start="2026-12-31T23:00")
        self.assertEqual(one("performs", shows=[SHOW, other])["shows"], [SHOW, other])
        with self.refused("rule 'b': show 'midnight'", "id of its own"):
            compiled({k: {"kind": "performs", "shows": [SHOW]} for k in "ab"}, {"id": "x", "performs": "a"}, {"id": "y", "performs": "b"})

    def test_a_show_may_recur(self):
        weekly = {"id": "lanterns", "hours": {"weekly": {"sat": DAY}, "dates": {"12-24": []}, "periods": [WINTER]}}
        out = one("performs", shows=[weekly, SHOW])["shows"]
        self.assertEqual(out, [{"id": "lanterns", "hours": {**hours({"sat": DAY}, {"12-24": []}), "periods": [WINTER]}}, SHOW])
        for show, message in (
            ({"id": "midnight"}, "needs either start and end or hours"), (dict(SHOW, hours={"weekly": {"sat": DAY}}), "needs either start and end or hours"),
            ({"id": "midnight", "start": SHOW["start"], "hours": {}}, "needs either start and end or hours"),
            ({"id": "midnight", "start": SHOW["start"]}, "needs end"), ({"id": "midnight", "hours": {}}, "hours needs a day"),
            ({"id": "midnight", "hours": {"weekly": {"sat": [["10:00", "10:00"]]}}}, "hours.weekly.sat has an empty interval"),
            ({"id": "midnight", "hours": {"weekly": {"sat": DAY}}, "length": 1}, "unknown keys: length"),
        ):
            with self.subTest(message=message), self.refused("rule 'r': show 'midnight'", message):
                one("performs", shows=[show])
        with self.refused("rule 'r': show 'lanterns'", "id of its own"):
            one("performs", shows=[weekly, weekly])

    def test_a_source_leaves_only_its_status(self):
        plain = {k: v for k, v in SOURCE.items() if k != "status"}
        rules = {"evening": {"kind": "lit", "follows": "lamps", "source": SOURCE}, "days": {"kind": "stands", "from": "12-01", "to": "01-06", "status": "Estimated"},
                 "sat": {"kind": "open", "hours": {"weekly": {"sat": DAY}}, "source": plain}}
        entry = {"id": "fir", "decoration": "tree", "stands": "days", "lit": "evening", "open": "sat"}
        out = compiled(rules, dict(entry, source=SOURCE, status="Observed"))
        self.assertEqual(out, calendar({"evening": {"kind": "lit", "follows": "lamps", "level": 1, "status": "Observed"}, "days": rules["days"],
                                        "sat": {"kind": "open", "hours": hours({"sat": DAY})}}, dict(entry, status="Observed")))
        self.assertEqual(compile_calendar(out, SCENE), out)

    def test_days_with_a_status_are_still_those_of_the_decoration(self):
        rules = {"stands-12-01-to-01-06": {"kind": "stands", "from": "12-01", "to": "01-06", "status": "Observed"}}
        out = compiled(rules, {"id": "fir", "decoration": "tree"})
        self.assertEqual(out["rules"], rules)
        self.assertEqual(compile_calendar(out, SCENE), out)

    def test_sources_are_checked(self):
        for changes, message in (
            ({"source": {"url": "https://example.org"}}, "needs a name"), ({"source": "programme"}, "needs to be an object"),
            ({"source": dict(SOURCE, author="Ada")}, "has unknown keys: author"), ({"source": SOURCE, "status": "Estimated"}, "status 'Estimated' contradicts"),
            ({"status": " "}, "status needs a word"), ({"status": None}, "status needs a word"), ({"source": dict(SOURCE, status=1)}, "status needs a word"),
        ):
            rule, entry = {"kind": "lit", "follows": "lamps"}, {"id": "fair", "lit": "r"}
            with self.subTest(message=message):
                with self.refused("alendar rule 'r'", message):
                    compiled({"r": {**rule, **changes}}, entry)
                with self.refused("alendar entry 'fair'", message):
                    compiled({"r": rule}, {**entry, **changes})

    def test_each_source_joins_those_of_the_scene_once(self):
        other = {"name": "Notice at the gate"}
        document = calendar({"a": {"kind": "lit", "follows": "lamps", "source": SOURCE}, "b": {"kind": "open", "hours": {"weekly": {"sat": DAY}}, "source": SOURCE}},
                            {"id": "x", "lit": "a", "open": "b", "source": other}, {"id": "y", "lit": "a", "source": {"name": "Map"}})
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "calendar.json"
            path.write_text(json.dumps(document))
            scene = dict(SCENE, sources=[{"name": "Map"}])
            schedule(SimpleNamespace(config={"calendar_file": "calendar.json"}, reference=lambda name: path), scene)
        self.assertEqual(scene["sources"], [{"name": "Map"}, SOURCE, other])
        self.assertEqual(scene["calendar"], compile_calendar(document, SCENE))
        self.assertNotIn("source", json.dumps(scene["calendar"]))

    def test_references_are_checked(self):
        lit = {"evening": {"kind": "lit", "follows": "lamps"}}
        entry = {"id": "fair", "lit": "evening"}
        for rules, entries, message in (
            (lit, [entry, entry], "entry 'fair' needs an id of its own"), (lit, [dict(entry, id="Fair")], "entry 'Fair' needs an id"),
            (lit, [dict(entry, lit="morning")], "entry 'fair': lit names a rule that is not there: 'morning'"),
            (lit, [dict(entry, lit=["evening"])], "entry 'fair': lit names a rule that is not there"),
            (lit, [dict(entry, open="evening")], "entry 'fair': open names rule 'evening' of the kind lit"),
            (lit, [dict(entry, opens="evening")], "entry 'fair' has unknown keys: opens"), (lit, [{"lit": "evening"}], "entry None needs id"),
            (lit, [dict(entry, site=" ")], "entry 'fair': site needs a name"),
            (lit, [dict(entry, decoration="star")], "entry 'fair': decoration names a group that is not there: 'star'"),
            (lit, [dict(entry, decoration="tree"), {"id": "fir", "decoration": "tree"}], "entry 'fir': decoration 'tree' already belongs to entry 'fair'"),
            (lit, [dict(entry, id="tree")], "entry 'tree': id is the id of a decoration group"),
            (lit, [dict(entry, id="tree", decoration="stall")], "entry 'tree': id is the id of a decoration group"),
            (lit, [{"id": "fair"}], "rule 'evening' is not used"), ({"Evening": lit["evening"]}, [entry], "rule 'Evening' needs an id"),
            ({"evening": {"kind": "shines"}}, [entry], "rule 'evening' needs a kind"), ({"evening": "lamps"}, [entry], "rule 'evening' needs a kind"),
        ):
            with self.subTest(message=message), self.refused(message):
                compiled(rules, *entries)

    def test_the_file_needs_its_version_and_the_scene_a_time_zone(self):
        for document, message in ((dict(calendar({}), version=2), "Unknown version"), (dict(calendar({}), version=True), "Unknown version"),
                                  ({"version": 1, "rules": {}}, "needs entries"), (dict(calendar({}), days=[]), "unknown keys: days")):
            with self.subTest(message=message), self.refused(message):
                compile_calendar(document, SCENE)
        for clock in (None, {"date": "2026-12-24"}):
            with self.subTest(clock=clock), self.refused("clock with a timeZone"):
                compile_calendar(calendar({}), dict(SCENE, clock=clock))
        with self.refused("timeZone that exists, got 'Mars/Olympus'"):
            compile_calendar(calendar({}), dict(SCENE, clock={"date": "2026-12-24", "timeZone": "Mars/Olympus"}))

    def test_a_show_inside_the_hour_the_clocks_skip_is_refused(self):
        # Stockholm goes from 02:00 to 03:00 on 29 March 2026.
        night = dict(SHOW, start="2026-03-29T02:10", end="2026-03-29T02:50")
        with self.refused("show 'midnight': start and end are both in the hour the clocks skip"):
            one("performs", shows=[night])
        for start, end in (("2026-03-29T01:30", "2026-03-29T02:00"), ("2026-03-29T02:30", "2026-03-29T03:30"), ("2026-03-28T02:10", "2026-03-28T02:50")):
            with self.subTest(start=start):
                self.assertEqual(one("performs", shows=[dict(SHOW, start=start, end=end)])["shows"][0]["start"], start)

    def test_an_entry_names_the_water_that_follows_it(self):
        rules = {"summer": {"kind": "stands", "from": "05-01", "to": "09-30"}}
        water = {"id": "water", "stands": "summer", "fountains": ["basin"], "boats": "all"}
        jets = {"id": "jets", "stands": "summer", "fountains": "all"}
        out = compiled(rules, water, jets)
        self.assertEqual(out["entries"], [water, jets])
        self.assertEqual(compile_calendar(out, SCENE), out)
        for change, *message in (
            ({"fountains": []}, "'water'", "fountains needs a list"), ({"boats": "ferry"}, "boats needs a list"),
            ({"fountains": "all"}, "'jets'", "fountains 'all' already belongs to entry"), ({"fountains": ["basin", "basin"]}, "'basin' already belongs"),
        ):
            with self.subTest(change=change), self.refused(*message):
                compiled(rules, {**water, **change}, jets)
        with self.refused("unknown", "facades"):
            compiled(rules, water, {"id": "light", "facades": ["hall"]})

    def test_what_an_entry_names_is_in_the_scene_and_runs_in_the_preview(self):
        def layer(*rows, **more):
            return {"features": [{"id": k, "properties": p} for k, p in rows], **more}

        scene = {**SCENE, "fountains": layer(("basin", {}), scenarioDate="2026-06-21"),
                 "hydrography": layer(("ferry-0", {"role": "route", "hydroId": "ferry"}), ("sea", {"role": "surface", "hydroId": "sea"}))}
        rules = {"summer": {"kind": "stands", "from": "05-01", "to": "09-30"}, "winter": {"kind": "stands", "from": "12-01", "to": "01-31"}}

        def check(stands="summer", **named):
            check_bindings({"rules": rules, "entries": [{"id": "e", "stands": stands, **named}]}, scene)

        check(fountains=["basin"], boats=["ferry"])
        check("winter", boats="all")
        for args, *message in (
            ({"fountains": ["pond"]}, "'e': fountains", "'pond'"), ({"boats": ["sea"]}, "boats", "'sea'"),
            ({"stands": "winter", "fountains": "all"}, "fountains does not stand on 2026-06-21"),
        ):
            with self.subTest(args=args), self.refused(*message):
                check(**args)
        del scene["fountains"]
        with self.refused("fountains is given, but the scene has none"):
            check(fountains="all")

    def test_a_district_without_either_file_asks_nothing_of_its_context(self):
        # A host city may build through its own context. One with no decorations and no calendar must not need to know of them.
        scene = {"buildings": {"features": []}}
        furnish(SimpleNamespace(), {"id": "plain"}, scene, None)
        self.assertEqual(scene, {"buildings": {"features": []}})



class CalendarBuildTests(CityCommands):
    def project(self, name, **changes):
        folder = self.root / name
        shutil.copytree(ROOT / "examples" / name, folder)
        area = json.loads((folder / "area.json").read_text())
        (folder / "area.json").write_text(json.dumps({k: v for k, v in (area | changes).items() if v is not None}))
        return folder

    def test_the_fairground_carries_its_calendar_through_packaging(self):
        self.build("fairground", "--tiles")
        first = (self.output / "fairground/scene.json").read_bytes()
        self.build("fairground", "--tiles")
        self.assertEqual((self.output / "fairground/scene.json").read_bytes(), first)
        tiles = self.output / "fairground-tiles"
        manifest = json.loads((tiles / "scene.json").read_text())
        expected = json.loads((ROOT / "examples/fairground/calendar.json").read_text())
        source = expected["rules"]["stall-hours"]["source"]
        for rule in expected["rules"].values():
            self.assertEqual(rule.pop("source"), source)
            rule["status"] = "Synthetic"
        expected["rules"]["evening-garland"]["level"] = 1
        expected["rules"]["hall-shows"]["shows"][1]["hours"]["weekly"] = {}
        expected["rules"]["stands-2026-12-01-to-2027-01-06"] = {"kind": "stands", "from": "2026-12-01", "to": "2027-01-06"}
        expected["entries"][0]["stands"] = "stands-2026-12-01-to-2027-01-06"
        self.assertEqual(json.loads(first)["calendar"], expected)
        self.assertEqual(manifest["calendar"], expected)
        self.assertEqual(json.loads(first)["sources"].count(source), 1)
        self.assertEqual(manifest["sources"].count(source), 1)
        self.assertEqual([(g["id"], g["from"], g["to"]) for g in manifest["decorations"]],
                         [("stall", "2026-12-01", "2027-01-06"), ("winter-lanterns", "12-01", "01-06")])
        self.assertEqual(set(expected["rules"]["stall-hours"]["hours"]["weekly"]), set(WEEKDAYS))
        self.cli("verify", tiles, "--against", self.output / "fairground")
        self.cli("package", tiles, "--out", self.root / "site")
        shipped = json.loads((self.root / "site/generated/fairground-tiles/scene.json").read_text())
        self.assertEqual(shipped["calendar"], expected)
        with tempfile.TemporaryDirectory() as temp:
            pack_scene(tiles, Path(temp) / "scene.zip")
            shutil.unpack_archive(Path(temp) / "scene.zip", temp)
            self.assertEqual(json.loads((Path(temp) / "scene.json").read_text())["calendar"], expected)
        changed = copy.deepcopy(manifest)
        changed["calendar"]["rules"]["evening-garland"]["until"] = "22:00"
        (tiles / "scene.json").write_text(json.dumps(changed))
        self.assertIn("changed calendar", self.cli("verify", tiles, "--against", self.output / "fairground", success=False))
        changed["calendar"]["entries"][1]["performs"] = "gone"
        (tiles / "scene.json").write_text(json.dumps(changed))
        self.assertIn("entry 'projection': performs", self.cli("verify", tiles, success=False))

    def test_only_the_calendar_and_its_source_are_new_in_the_scene(self):
        self.build("fairground")
        scene = json.loads((self.output / "fairground/scene.json").read_text())
        self.build(self.project("fairground", calendar_file=None) / "area.json")
        plain = json.loads((self.output / "fairground/scene.json").read_text())
        self.assertNotIn("calendar", plain)
        source = scene["sources"].pop()
        self.assertEqual((source["name"], source["status"]), ("Tyaicoon sample fair programme", "Synthetic"))
        del scene["calendar"]
        self.assertEqual(scene, plain)

    def test_a_built_district_binds_its_boat(self):
        folder = self.project("harbor", calendar_file="calendar.json")
        self.build("harbor")
        plain = json.loads((self.output / "harbor/scene.json").read_text())
        document = calendar(
            {"season": {"kind": "stands", "from": "05-01", "to": "09-30"}},
            {"id": "shuttle", "stands": "season", "boats": ["water-route-sound-shuttle"]})
        (folder / "calendar.json").write_text(json.dumps(document))
        self.build(folder / "area.json", "--tiles")
        scene = json.loads((self.output / "harbor/scene.json").read_text())
        self.assertEqual(scene["calendar"]["entries"], document["entries"])
        self.assertEqual({k: v for k, v in scene.items() if k != "calendar"}, plain)
        self.cli("verify", self.output / "harbor-tiles", "--against", self.output / "harbor")
        document["entries"][0]["boats"] = ["gone"]
        (folder / "calendar.json").write_text(json.dumps(document))
        self.assertIn("'gone'", self.build(folder / "area.json", success=False))

    def test_lights_on_homes_can_have_a_light_of_their_own(self):
        project = self.project("harbor", calendar_file="calendar.json")
        (project / "calendar.json").write_text(json.dumps(calendar(dict(evening=dict(kind="lit", follows="lamps", until="23:00")),
                                                                   dict(id="strings", decoration="homes", lit="evening"))))
        self.build(project / "area.json")
        scene = json.loads((self.output / "harbor/scene.json").read_text())
        [entry] = scene["calendar"]["entries"]
        self.assertEqual((entry["decoration"], entry["lit"]), ("homes", "evening"))
        self.assertEqual(scene["calendar"]["rules"][entry["stands"]], {"kind": "stands", "from": "12-06", "to": "01-06"})
        self.assertTrue(next(row for row in scene["decorations"] if row["id"] == "homes")["parts"])
        self.cli("verify", self.output / "harbor")

    def test_a_mistake_in_the_file_stops_the_build(self):
        folder = self.project("orchard", calendar_file="calendar.json")
        rule = '"evening": {"kind": "lit", "follows": "lamps"}'
        for text, message in (
            ('{"version": 1, "rules": {%s}, "entries": [{"id": "star", "lit": "night"}]}' % rule, "entry 'star': lit names a rule"),
            ('{"version": 1, "rules": {%s, %s}, "entries": [{"id": "star", "lit": "evening"}]}' % (rule, rule), "'evening' twice"),
        ):
            with self.subTest(message=message):
                (folder / "calendar.json").write_text(text)
                self.assertIn(message, self.build(folder / "area.json", success=False))


if __name__ == "__main__":
    unittest.main()
