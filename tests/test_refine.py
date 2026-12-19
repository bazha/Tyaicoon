# SPDX-License-Identifier: GPL-3.0-or-later
import hashlib
import json
from pathlib import Path
import tempfile
import unittest

from harness import scene_tiles as tiles
from harness.atlas_io import read_detail
from harness.context import write_json
from harness.building_fabric import fabric_decision
from harness.building_form import classify_forms
from harness.visible_city import assemble, read
from test_scene_tiles import ORIGIN, at, feature, square, synthetic


class ReviewedAtlas(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.base = self.root / "base"
        atlas = self.base / "port"
        atlas.mkdir(parents=True)
        scene = synthetic()
        house = scene["buildings"]["features"][0]
        self.host = house["id"]
        house["properties"]["activity"] = {"condition": "under construction"}
        write_json(atlas / "block.json", scene)
        detail = dict(id="block", scene="block.json", title=scene["title"], bbox=scene["bbox"],
                      sha256=hashlib.sha256((atlas / "block.json").read_bytes()).hexdigest())
        write_json(atlas / "scene.json", dict(version=2, kind="street-atlas", title="Port",
                                             bbox=scene["bbox"], details=[detail]))
        sources, extra = tiles.sources_for(atlas / "scene.json")
        tiles.export(sources, self.base / "port-tiles", ORIGIN, **extra)
        self.config = self.root / "settings.json"
        write_json(self.config, dict(city="port", profiles=dict(paint="paint.json", sites="sites.json")))
        write_json(self.root / "sites.json", dict(sites=[dict(disposition="status", condition="complete",
                   targets=[self.host], evidence="Synthetic inspection")]))
        self.art = dict(target=self.host, name="Bay", artist="Fixture", year=2025,
                        sources=["https://example.org/bay"], evidence="Synthetic",
                        edge=0, count=1, anchors=house["geometry"]["coordinates"][0][:2],
                        sill_m=.6, top_fraction=.8, drawing=[["#ffff00",0,[[0,0],[100,0],[100,100],[0,100]]]])
        write_json(self.root / "paint.json", dict(origin=ORIGIN, works=[self.art]))

    def test_owned_leaf_only_reproducible_and_source_unchanged(self):
        files = lambda root: {p.relative_to(root): p.read_bytes() for p in root.rglob("*") if p.is_file()}
        before = files(self.base)
        first = assemble(self.config, self.base, self.root / "first")
        second = assemble(self.config, self.base, self.root / "second")
        self.assertEqual(files(first), files(second))
        self.assertEqual(files(self.base), before)
        self.assertEqual(len(read(first / "audit.json")["changed"]), 1)
        atlas = first / "port"
        detail = read(atlas / "scene.json")["details"][0]
        house = read_detail(atlas, detail)["buildings"]["features"][0]
        self.assertEqual(house["properties"]["activity"]["condition"], "complete")
        self.assertEqual(house["properties"]["wall_art_record"]["name"], "Bay")
        bundle = first / "port-tiles"
        manifest = read(bundle / "scene.json")
        self.assertEqual(manifest["details"][0]["sha256"], detail["sha256"])
        self.assertIn("https://example.org/bay", [s["url"] for s in manifest["sources"]])
        untouched = 0
        for entry in manifest["tiles"]:
            leaf = read(bundle / entry["file"])
            if target := next((b for b in leaf["buildings"] if b["id"] == self.host), None):
                self.assertTrue(target["properties"]["wall_art"])
                rest = read(bundle / entry["props"])["buildings"][self.host]
                self.assertEqual(tiles.merge_feature(target, rest), house)
            else:
                untouched += 1
                self.assertEqual((bundle / entry["file"]).read_bytes(), before[Path("port-tiles",entry["file"])])
        self.assertGreater(untouched, 0)
        with self.assertRaisesRegex(ValueError, "fresh"):
            assemble(self.config, self.base, first)

    def test_missing_target_and_changed_anchors_stop_the_pass(self):
        for changes, error in [({"target":"gone"}, "Unresolved"), ({"edge":1}, "Wall moved")]:
            write_json(self.root / "paint.json", dict(origin=ORIGIN, works=[dict(self.art, **changes)]))
            with self.assertRaisesRegex(ValueError, error):
                assemble(self.config, self.base, self.root / error)
            self.assertFalse((self.root / error).exists())


class FabricPass(unittest.TestCase):
    """The `fabric` pass decides ordinary buildings again with the city's current rules, in a joined atlas."""

    FILES = lambda self, root: {p.relative_to(root): p.read_bytes() for p in root.rglob("*") if p.is_file()}

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.base = self.root / "base"
        self.before = self.make_base(self.base)
        west, north = at(650, 250)
        east, south = at(760, 360)
        self.rules = dict(zones=[dict(bbox=[west, south, east, north], context="historic")])
        self.config = self.root / "settings.json"
        write_json(self.config, dict(city="port", profiles=dict(fabric="fabric.json")))
        write_json(self.root / "fabric.json", self.rules)

    def make_base(self, base, rename=None, contexts=None):
        """A joined atlas of the fictional port; `rename` gives buildings another id, `contexts` another context."""
        rename, contexts = rename or {}, contexts or {}
        atlas = base / "port"
        atlas.mkdir(parents=True)
        scene = synthetic()
        features = scene["buildings"]["features"]
        by_id = {f["id"]: f for f in features}
        plan = dict(runs=[], source=dict(url="https://example.org/plan"))
        shops = dict(building_type="retail", height_m=6, footprint_area_m2=100)
        old_hall = lambda roof="flat", context="mixed": dict(family="hall", context=context, roof=roof)  # noqa: E731
        features += [
            feature("shop", square(700, 300, 710, 310), **shops, fabric=old_hall()),
            feature("pitched", square(720, 300, 730, 310), **shops, roof_shape="gabled",
                    fabric=old_hall("gabled", contexts.get("pitched", "mixed"))),
            feature("mart", square(1000, 500, 1040, 540), building_type="retail", height_m=6,
                    footprint_area_m2=1600),
            feature("legacy", square(1200, 800, 1210, 810), building_type="house", height_m=6,
                    fabric=dict(family="brick", context="estate", roof="gabled")),
            feature("school", square(300, 300, 330, 330), building_type="school", height_m=8,
                    footprint_area_m2=900,
                    fabric=dict(family="school", context="mixed", roof="hipped", rule="education",
                                evidence="Derived")),
            feature("listed", square(400, 200, 410, 210), **shops, roof_plan=plan, fabric=old_hall()),
        ]
        by_id["b-arch"]["properties"].update(shops, fabric=old_hall())
        # What the current build would have written for the buildings the pass must leave alone.
        forms = classify_forms(features, 53.0)
        for f in features:
            if f["id"] in {"mart", "b-centroid-1"}:
                f["properties"]["fabric"] = fabric_decision("mixed", f["properties"], forms[f["id"]],
                                                             identifier=f["id"])
        before = {rename.get(f["id"], f["id"]): f["properties"]["fabric"] for f in features if f["properties"].get("fabric")}
        for f in features:
            f["id"] = rename.get(f["id"], f["id"])
        write_json(atlas / "block.json", scene)
        detail = dict(id="block", scene="block.json", title=scene["title"], bbox=scene["bbox"],
                      sha256=hashlib.sha256((atlas / "block.json").read_bytes()).hexdigest())
        write_json(atlas / "scene.json", dict(version=2, kind="street-atlas", title="Port",
                                             bbox=scene["bbox"], details=[detail]))
        sources, extra = tiles.sources_for(atlas / "scene.json")
        tiles.export(sources, base / "port-tiles", ORIGIN, **extra)
        return before

    def fabrics(self, out):
        atlas = out / "port"
        detail = read(atlas / "scene.json")["details"][0]
        features = read_detail(atlas, detail)["buildings"]["features"]
        return {f["id"]: f["properties"].get("fabric") for f in features}, features

    def test_a_shop_that_was_a_hall_becomes_a_shopfront_and_the_rest_stays(self):
        first = assemble(self.config, self.base, self.root / "first")
        after, features = self.fabrics(first)
        shop = after["shop"]
        self.assertEqual((shop["family"], shop["rule"], shop["evidence"]), ("shopfront", "shop-small", "Derived"))
        self.assertEqual((shop["roof"], shop["context"], shop["form"]), ("flat", "historic", "detached"))
        # A mapped roof shape is kept, and a building with no zone keeps its own context.
        self.assertEqual((after["pitched"]["family"], after["pitched"]["roof"]), ("shopfront", "gabled"))
        self.assertEqual((after["legacy"]["family"], after["legacy"]["context"]), ("brick", "estate"))
        self.assertEqual((after["legacy"]["rule"], after["legacy"]["review"]), ("fallback-brick", True))
        # A model, an education record, a reviewed roof plan and a building the build already decided stay.
        for name in ("b-arch", "school", "listed", "mart", "b-centroid-1"):
            self.assertEqual(after[name], self.before[name], name)
        self.assertEqual(after["mart"]["family"], "hall")
        self.assertNotIn("fabric", [f for f in features if f["id"] == "b-roof"][0]["properties"])
        audit = read(first / "audit.json")
        self.assertEqual(audit["buildings"], ["legacy", "pitched", "shop"])
        self.assertEqual(read(first / "changes.json"), dict.fromkeys(audit["buildings"], "block"))

    def test_the_evidence_records_each_change_and_what_the_pass_kept(self):
        log = read(assemble(self.config, self.base, self.root / "first") / "evidence.json")["block"]["fabric"]
        self.assertEqual(
            log["changed"]["shop"],
            dict(before=dict(family="hall", rule=None, evidence=None),
                 after=dict(family="shopfront", rule="shop-small", evidence="Derived")),
        )
        self.assertEqual(log["changed"]["legacy"]["before"]["family"], log["changed"]["legacy"]["after"]["family"])
        self.assertEqual(sorted(log["changed"]), ["legacy", "pitched", "shop"])
        self.assertEqual(log["kept"], dict(education=1, model=1, roof_plan=1))
        self.assertEqual((log["decided"], log["context_kept"]), (5, 3))
        self.assertEqual(log["missing_facts"], dict(building_type=1, footprint_area_m2=1))  # b-centroid-1, legacy
        self.assertEqual(log["rules"], "fabric.json")

    def test_only_the_changed_leaves_are_rewritten_and_the_tiles_match_the_atlas(self):
        before = self.FILES(self.base)
        first = assemble(self.config, self.base, self.root / "first")
        self.assertEqual(self.FILES(self.base), before)
        _, features = self.fabrics(first)
        bundle = first / "port-tiles"
        manifest = read(bundle / "scene.json")
        changed = {"shop", "pitched", "legacy"}
        touched = set(read(first / "audit.json")["changed"])
        seen, untouched = set(), 0
        for entry in manifest["tiles"]:
            leaf = read(bundle / entry["file"])
            ids = {b["id"] for b in leaf["buildings"]}
            if f"{entry['column']},{entry['row']}" not in touched:
                untouched += 1
                self.assertFalse(ids & changed)
                self.assertEqual((bundle / entry["file"]).read_bytes(), before[Path("port-tiles", entry["file"])])
                continue
            rests = read(bundle / entry["props"])["buildings"]
            for render in leaf["buildings"]:
                if render["id"] in changed:
                    seen.add(render["id"])
                    merged = tiles.merge_feature(render, rests[render["id"]])
                    self.assertEqual(merged, next(f for f in features if f["id"] == render["id"]))
        self.assertEqual(seen, changed)
        self.assertGreater(untouched, 0)
        detail = read(first / "port" / "scene.json")["details"][0]
        self.assertEqual(manifest["details"][0]["sha256"], detail["sha256"])

    def test_the_output_is_repeatable_and_a_second_pass_finds_nothing_left(self):
        first = assemble(self.config, self.base, self.root / "first")
        second = assemble(self.config, self.base, self.root / "second")
        self.assertEqual(self.FILES(first), self.FILES(second))
        with self.assertRaisesRegex(ValueError, "Nothing changed"):
            assemble(self.config, first, self.root / "third")
        self.assertFalse((self.root / "third").exists())

    def test_an_old_atlas_without_the_new_keys_gains_them(self):
        legacy = self.fabrics(self.base)[0]["legacy"]
        self.assertNotIn("rule", legacy)
        after = self.fabrics(assemble(self.config, self.base, self.root / "first"))[0]["legacy"]
        self.assertEqual((after["rule"], after["evidence"]), ("fallback-brick", "Synthetic"))

    def test_a_city_rule_and_a_default_context_change_the_decision(self):
        self.rules.update(
            default_context="avenue",
            variants=dict(parade=dict(family="plaster", roof="flat", palette=["#d4c3a3"], label="Parade")),
            rules=[dict(id="parade", when=dict(kind=["house"]), variant="parade", evidence="Estimated")],
        )
        write_json(self.root / "fabric.json", self.rules)
        write_json(self.config, dict(city="port", profiles=dict(fabric="fabric.json"), fabric_context="derive"))
        after = self.fabrics(assemble(self.config, self.base, self.root / "first"))[0]
        self.assertEqual((after["legacy"]["variant"], after["legacy"]["label"]), ("parade", "Parade"))
        self.assertEqual(after["legacy"]["wall_color"], "#d4c3a3")
        self.assertEqual(after["legacy"]["context"], "avenue")  # a written default_context is a decision
        self.assertEqual(after["mart"]["context"], "avenue")
        self.assertEqual(after["shop"]["context"], "historic")  # the zone still comes first

    def test_a_context_the_atlas_carries_is_kept_unless_it_is_the_default_or_the_settings_derive_it_again(self):
        base = self.root / "reviewed"
        self.make_base(base, contexts=dict(pitched="estate"))  # an earlier, reviewed context inside the zone
        first = assemble(self.config, base, self.root / "first")
        after = self.fabrics(first)[0]
        self.assertEqual(after["pitched"]["context"], "estate")  # the zone does not overwrite it
        self.assertEqual(after["shop"]["context"], "historic")  # a context equal to the default gives way to the zone
        self.assertEqual(after["legacy"]["context"], "estate")
        log = read(first / "evidence.json")["block"]["fabric"]
        self.assertEqual((log["context_kept"], log["context_reviewed"]), (4, 2))
        self.assertEqual(log["context_moves"], {"mixed->historic": 1})
        # Only a context equal to the profile's own default gives way: with a default of `avenue` the stored `mixed` stays.
        self.rules["default_context"] = "avenue"
        write_json(self.root / "fabric.json", self.rules)
        after = self.fabrics(assemble(self.config, base, self.root / "avenue"))[0]
        self.assertEqual((after["shop"]["context"], after["mart"]["context"]), ("mixed", "mixed"))
        # `derive` decides every building from the profile again, as the pass did before.
        write_json(self.config, dict(city="port", profiles=dict(fabric="fabric.json"), fabric_context="derive"))
        again = assemble(self.config, base, self.root / "derive")
        after = self.fabrics(again)[0]
        self.assertEqual((after["pitched"]["context"], after["legacy"]["context"], after["mart"]["context"]),
                         ("historic", "avenue", "avenue"))
        self.assertEqual(read(again / "evidence.json")["block"]["fabric"]["context_reviewed"], 0)
        write_json(self.config, dict(city="port", profiles=dict(fabric="fabric.json"), fabric_context="sometimes"))
        with self.assertRaisesRegex(ValueError, "fabric_context must be"):
            assemble(self.config, base, self.root / "bad")

    def test_a_notable_building_keeps_its_fabric_unless_the_settings_derive_it_again(self):
        base = self.root / "listed"
        before = self.make_base(base, rename=dict(shop="building-shop", pitched="building-pitched"))
        facts = base / "port-facts"
        facts.mkdir()
        write_json(facts / "facts-0-0.json", dict(things={
            "building-shop": dict(name=dict(value="Old Exchange"), kpd_ref=dict(value="12345")),
            "building-pitched": dict(name=dict(value="Plain shed")),  # a name alone is not notable
            "building-a-wikidata-item-elsewhere": dict(wikidata=dict(value="Q1")),
            "street-1": dict(architect=dict(value="Someone")),  # not a building
        }))
        first = assemble(self.config, base, self.root / "first")
        after = self.fabrics(first)[0]
        self.assertEqual(after["building-shop"], before["building-shop"])  # a hall stays a hall
        self.assertEqual(after["building-pitched"]["family"], "shopfront")
        log = read(first / "evidence.json")["block"]["fabric"]
        self.assertEqual(log["kept"], dict(education=1, model=1, notable=1, roof_plan=1))
        self.assertEqual(sorted(log["changed"]), ["building-pitched", "legacy"])
        # A building that is notable and carries a reviewed roof plan is counted once, as a roof plan.
        # The settings can name another bundle, or ask for the full re-decision.
        write_json(self.config, dict(city="port", profiles=dict(fabric="fabric.json"), fabric_notable="derive"))
        derived = self.fabrics(assemble(self.config, base, self.root / "derive"))[0]
        self.assertEqual(derived["building-shop"]["family"], "shopfront")
        elsewhere = self.root / "elsewhere"
        elsewhere.mkdir()
        write_json(elsewhere / "facts-0-0.json", dict(things={"building-pitched": dict(style=dict(value=[]))}))
        write_json(self.config, dict(city="port", profiles=dict(fabric="fabric.json"), notable_facts="elsewhere"))
        named = self.fabrics(assemble(self.config, base, self.root / "named"))[0]
        self.assertEqual(named["building-shop"]["family"], "shopfront")
        self.assertEqual(named["building-pitched"], before["building-pitched"])
        write_json(self.config, dict(city="port", profiles=dict(fabric="fabric.json"), notable_facts="nowhere"))
        with self.assertRaisesRegex(ValueError, "no facts bundle"):
            assemble(self.config, base, self.root / "bad")
        # Without a bundle next to the atlas nothing is protected (the earlier behaviour).
        write_json(self.config, dict(city="port", profiles=dict(fabric="fabric.json")))
        plain = self.fabrics(assemble(self.config, self.base, self.root / "plain"))[0]
        self.assertEqual(plain["shop"]["family"], "shopfront")

    def test_disabled_rules_placed_rules_notes_and_the_attached_fact_work_in_the_pass(self):
        west, north = at(650, 250)
        east, south = at(760, 360)
        self.rules.update(
            zones=[dict(bbox=[west, south, east, north], context="historic", note="Hand-drawn", source="Plan")],
            disable_rules=["shop-small"],
            rules=[
                dict(id="lone-shop", when=dict(kind=["retail"], form=["detached"], attached=[False]),
                     family="plaster", evidence="Estimated", after="wall-brick", note="Placed after the walls")
            ],
        )
        write_json(self.root / "fabric.json", self.rules)
        after = self.fabrics(assemble(self.config, self.base, self.root / "first"))[0]
        self.assertEqual((after["shop"]["rule"], after["shop"]["family"]), ("lone-shop", "plaster"))
        self.assertEqual((after["pitched"]["family"], after["pitched"]["roof"]), ("plaster", "gabled"))
        self.assertEqual(after["mart"]["rule"], "hall-kind")  # a big box is not detached
        self.rules["disable_rules"] = ["no-such-rule"]
        write_json(self.root / "fabric.json", self.rules)
        with self.assertRaisesRegex(ValueError, "disable_rules names 'no-such-rule'"):
            assemble(self.config, self.base, self.root / "bad")

    def test_a_building_facts_file_reaches_the_pass_through_the_settings(self):
        sources = dict(survey=dict(name="Lindenmere survey", url="https://example.org/survey", licence="CC0", retrieved="2026-12-01"))
        records = [
            dict(id="legacy", wall="panel", floors=4, year_built=1972, source="survey"),
            dict(id="mart", renovated=True, source="survey"),
            dict(id="nobody", wall="brick", source="survey"),
        ]
        write_json(self.root / "facts.json", dict(version=1, sources=sources, records=records))
        write_json(self.config, dict(city="port", profiles=dict(fabric="fabric.json"), building_facts="facts.json"))
        first = assemble(self.config, self.base, self.root / "first")
        after, features = self.fabrics(first)
        legacy = after["legacy"]
        self.assertEqual((legacy["family"], legacy["rule"], legacy["evidence"]), ("panel", "wall-panel", "Observed"))
        self.assertEqual(legacy["facts"]["floors"], dict(value=4, status="Observed", source="survey"))
        props = {f["id"]: f["properties"] for f in features}
        self.assertEqual((props["legacy"]["year_built"], props["legacy"]["year_built_status"]), (1972, "Observed"))
        self.assertNotIn("facts", after["shop"])
        log = read(first / "evidence.json")["block"]["fabric"]
        self.assertEqual(log["facts"]["matched"], 2)
        self.assertEqual(log["facts"]["unmatched"], 1)
        credits = read(first / "port" / "scene.json")["sources"]
        self.assertIn(dict(name="Lindenmere survey", url="https://example.org/survey", license="CC0", date="2026-12-01"), credits)
        self.assertEqual(self.FILES(first), self.FILES(assemble(self.config, self.base, self.root / "second")))
        # Without the setting the pass decides as before and writes no facts.
        write_json(self.config, dict(city="port", profiles=dict(fabric="fabric.json")))
        plain = self.fabrics(assemble(self.config, self.base, self.root / "plain"))[0]
        self.assertNotIn("facts", plain["legacy"])
        self.assertEqual(plain["legacy"]["family"], "brick")

    def test_a_bad_rule_file_or_a_missing_entry_stops_the_pass_before_anything_is_written(self):
        write_json(self.root / "fabric.json", dict(rules=[dict(id="bad", family="castle", evidence="Estimated")]))
        with self.assertRaisesRegex(ValueError, "bad.*unknown family"):
            assemble(self.config, self.base, self.root / "bad")
        write_json(self.root / "fabric.json", dict(builtin_rules=False))
        with self.assertRaisesRegex(ValueError, "fallback"):
            assemble(self.config, self.base, self.root / "bad")
        (self.root / "fabric.json").unlink()
        with self.assertRaises(FileNotFoundError):
            assemble(self.config, self.base, self.root / "bad")
        write_json(self.config, dict(city="port", profiles=dict(paint="paint.json")))
        with self.assertRaisesRegex(ValueError, "Unknown building pass"):
            assemble(self.config, self.base, self.root / "bad", ["fabric"])
        self.assertFalse((self.root / "bad").exists())
