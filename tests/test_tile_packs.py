# SPDX-License-Identifier: GPL-3.0-or-later
"""Tile packs (harness/tile_packs.py): plain leaves joined into fewer files, checked and read like single files."""

import json
import shutil
import subprocess
import tempfile
import unittest
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path
from unittest.mock import patch

from test_cli import CityCommands

from harness import tile_packs
from harness.context import ROOT, write_json
from harness.package import runtime_files
from harness.scene_tiles import load_bundle, store
from harness.validation import verify, verify_manifest


def bundle(directory, cells, built=(), trees=None):
    """A minimal version 3 bundle: one leaf per cell; cells in `built` have a building, `trees` counts a cell's
    trees (1 by default)."""
    tiles = []
    for column, row in cells:
        has = (column, row) in built
        render = dict(version=3, buildings=[dict(id=f"b{column}{row}")] if has else [], architecture=[],
                      vegetation=[dict(id=f"t{column}{row}", x=column)] * (trees or {}).get((column, row), 1))
        props = dict(vegetation={f"t{column}{row}": dict(properties=dict(cell=[column, row]))})
        entry = dict(column=column, row=row, counts=dict(buildings=int(has), architecture=0, vegetation=1))
        entry["file"], entry["bytes"], entry["gzip_bytes"], _ = store(directory, f"tile-{column}-{row}", render)
        entry["props"], entry["props_bytes"], entry["props_gzip_bytes"], _ = store(directory, f"props-{column}-{row}", props)
        tiles.append(entry)
    write_json(directory / "scene.json", dict(version=3, kind="city-tiles", tiles=tiles, tile_size_m=125, origin=[0, 0]))
    return tiles


class TilePacks(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dir = Path(temp.name)
        self.cells = [(c, r) for c in range(-2, 4) for r in range(0, 3)]
        self.tiles = bundle(self.dir, self.cells, built={(1, 1)})
        self.before = {e["file"]: (self.dir / e["file"]).read_bytes() for e in self.tiles} | {
            e["props"]: (self.dir / e["props"]).read_bytes() for e in self.tiles}

    def manifest(self):
        return json.loads((self.dir / "scene.json").read_text())

    def test_plain_leaves_are_packed_by_block_and_read_back_byte_for_byte(self):
        report = tile_packs.pack(self.dir, {"block": 4})
        manifest = self.manifest()
        packed = [e for e in manifest["tiles"] if e.get("pack")]
        self.assertEqual(len(packed), len(self.cells) - 1)
        self.assertNotIn("pack", next(e for e in manifest["tiles"] if (e["column"], e["row"]) == (1, 1)))
        # Columns -2..-1 fall in block -1, columns 0..3 in block 0 (floor division, negative cells too).
        # Each block has a pack of render files and one of properties files.
        self.assertEqual(report["packs"], 4)
        for field in ("file", "props"):
            self.assertEqual({e["pack"][field][0].rsplit("-", 1)[0] for e in packed}, {"pack--2-0", "pack-0-0"})
        self.assertFalse({e["pack"]["file"][0] for e in packed} & {e["pack"]["props"][0] for e in packed})
        self.assertEqual(sorted(p.name for p in self.dir.glob("pack-*")), sorted(tile_packs.pack_names(manifest)))
        self.assertEqual(report["files_after"], 2 * len(self.cells) - 2 * len(packed) + 4)
        self.assertEqual(len(list(self.dir.glob("tile-*"))), 1)
        for name in tile_packs.pack_names(manifest):
            self.assertIsInstance(json.loads((self.dir / name).read_bytes()), list)
        reader = tile_packs.Reader(self.dir)
        for entry in manifest["tiles"]:
            self.assertEqual(reader.bytes(entry), self.before[entry["file"]])
            self.assertEqual(reader.bytes(entry, "props"), self.before[entry["props"]])
        verify(self.dir)
        _, tiles = load_bundle(self.dir)
        self.assertEqual(len(tiles), len(self.cells))
        self.assertEqual(manifest["tile_packs"]["tiles"], len(packed))
        names = runtime_files(manifest)
        self.assertTrue(tile_packs.pack_names(manifest) <= names)
        self.assertFalse({e["file"] for e in packed} & names)

    def test_max_bytes_splits_a_block_and_leaves_an_oversized_leaf_single(self):
        costs = {(e["column"], e["row"]): max(e["bytes"], e["props_bytes"]) + 1 for e in self.tiles}
        cap = 3 * max(costs.values())
        report = tile_packs.pack(self.dir, {"block": 4, "max_bytes": cap})
        manifest = self.manifest()
        self.assertGreater(report["packs"], 4)
        self.assertTrue(all(size <= cap for size in report["bytes"]))
        self.assertTrue(all((self.dir / name).stat().st_size <= cap for name in tile_packs.pack_names(manifest)))
        verify(self.dir)
        # No leaf fits: nothing is packed and the bundle stays as it was.
        tile_packs.unpack(self.dir)
        before = (self.dir / "scene.json").read_bytes()
        report = tile_packs.pack(self.dir, {"max_bytes": 50})
        self.assertEqual((report["packs"], report["oversized"]), (0, len(self.cells) - 1))
        self.assertEqual((self.dir / "scene.json").read_bytes(), before)
        verify(self.dir)

    def test_one_oversized_leaf_does_not_stop_its_neighbours(self):
        directory = self.dir / "mixed"
        directory.mkdir()
        bundle(directory, [(0, 0), (1, 0), (0, 1)], trees={(1, 0): 200})
        report = tile_packs.pack(directory, {"max_bytes": 1000})
        packed = {(e["column"], e["row"]) for e in json.loads((directory / "scene.json").read_text())["tiles"] if e.get("pack")}
        self.assertEqual(packed, {(0, 0), (0, 1)})
        self.assertEqual((report["packs"], report["oversized"]), (2, 1))
        verify(directory)

    def test_a_split_block_makes_compact_packs_and_a_lone_leaf_stays_single(self):
        directory = self.dir / "square"
        directory.mkdir()
        tiles = bundle(directory, [(c, r) for r in range(4) for c in range(4)] + [(9, 9)])
        cost = max(max(e["bytes"], e["props_bytes"]) + 1 for e in tiles)
        tile_packs.pack(directory, {"block": 4, "max_bytes": 4 * cost + 1})
        members = {}
        for entry in json.loads((directory / "scene.json").read_text())["tiles"]:
            members.setdefault(entry.get("pack", {}).get("file", [None])[0], set()).add((entry["column"], entry["row"]))
        self.assertEqual(members.pop(None), {(9, 9)})
        squares = [{(c + i, r + j) for i in (0, 1) for j in (0, 1)} for c in (0, 2) for r in (0, 2)]
        self.assertCountEqual(members.values(), squares)

    def test_tampered_or_padded_packs_fail_verification(self):
        tile_packs.pack(self.dir, True)
        manifest = self.manifest()
        name = next(e["pack"]["file"][0] for e in manifest["tiles"] if e.get("pack"))
        path = self.dir / name
        raw = path.read_bytes()
        path.write_bytes(raw.replace(b'"x":', b'"y":', 1))
        with self.assertRaisesRegex(ValueError, "Checksum mismatch"):
            verify(self.dir)
        path.write_bytes(raw)
        entry = next(e for e in manifest["tiles"] if e.get("pack"))
        entry["pack"]["file"][1] += 1
        with self.assertRaisesRegex(ValueError, "Checksum mismatch"):
            verify_manifest(self.dir, manifest)
        for place in (None, "x", [name, 1], [name, -1, 5], ["../scene.json", 0, 5]):
            entry["pack"]["file"] = place
            with self.assertRaisesRegex(ValueError, "Bad pack reference|Invalid pack filename"):
                verify_manifest(self.dir, manifest)
        # A member the manifest no longer lists is caught even when every listed slice is right.
        manifest = self.manifest()
        del next(e for e in manifest["tiles"] if e.get("pack", {}).get("file", [None])[0] == name)["pack"]
        with self.assertRaisesRegex(ValueError, "does not list"):
            tile_packs.verify(self.dir, manifest)

    def split_groups(self, name, props=None, render=None):
        """Four leaves of one block and a cap that fits two render files: two groups of two."""
        directory = self.dir / name
        directory.mkdir()
        tiles = []
        for column, row in ((0, 0), (1, 0), (0, 1), (1, 1)):
            entry = dict(column=column, row=row, counts=dict(buildings=0, architecture=0))
            entry["file"], size, _, _ = store(directory, f"tile-{column}-{row}", render or dict(cell=[column, row]))
            entry["props"], *_ = store(directory, f"props-{column}-{row}", props or {})
            tiles.append(entry)
        write_json(directory / "scene.json", dict(version=3, tiles=tiles))
        return directory, {"block": 4, "max_bytes": 2 * (size + 1) + 1}

    def files(self, directory):
        return {p.name: p.read_bytes() for p in directory.iterdir() if p.is_file()}

    def test_split_groups_with_equal_contents_pack_verify_and_unpack(self):
        # Equal properties, equal render files, and render files equal to the properties.
        for name, contents in (("props", {}), ("render", dict(render=dict(a=1))), ("both", dict(render=dict(a=1), props=dict(a=1)))):
            with self.subTest(name):
                directory, option = self.split_groups(name, **contents)
                before = self.files(directory)
                tile_packs.pack(directory, option)
                manifest = json.loads((directory / "scene.json").read_text())
                for field in ("file", "props"):
                    self.assertEqual(len({e["pack"][field][0] for e in manifest["tiles"]}), 2)
                self.assertEqual(tile_packs.verify(directory, manifest), 8)
                reader = tile_packs.Reader(directory)
                for entry in manifest["tiles"]:
                    self.assertEqual(reader.bytes(entry), before[entry["file"]])
                    self.assertEqual(reader.bytes(entry, "props"), before[entry["props"]])
                self.assertEqual(tile_packs.unpack(directory), 4)
                self.assertEqual(self.files(directory), before)

    def test_a_failure_leaves_the_bundle_as_it_was(self):
        directory, option = self.split_groups("failing")
        before = self.files(directory)

        def refuse(*_):
            raise ValueError("refused")

        with patch.object(tile_packs, "verify", refuse), self.assertRaisesRegex(ValueError, "refused"):
            tile_packs.pack(directory, option)
        self.assertEqual(self.files(directory), before)
        with self.assertRaisesRegex(ValueError, "refused"):
            tile_packs.pack(directory, option, check=refuse)
        self.assertEqual(self.files(directory), before)
        # The disk fills up at the third pack, then at the manifest.
        write, calls = tile_packs.write_bytes, []

        def full(path, data):
            calls.append(path)
            if len(calls) == 3:
                raise OSError("No space left on device")
            write(path, data)

        with patch.object(tile_packs, "write_bytes", full), self.assertRaises(OSError):
            tile_packs.pack(directory, option)
        self.assertEqual(self.files(directory), before)
        with patch.object(tile_packs, "write_json", side_effect=OSError), self.assertRaises(OSError):
            tile_packs.pack(directory, option)
        self.assertEqual(self.files(directory), before)

    def test_a_packed_or_damaged_bundle_is_not_touched(self):
        directory, option = self.split_groups("packed")
        tile_packs.pack(directory, option)
        before = self.files(directory)
        with self.assertRaisesRegex(ValueError, "packed already"):
            tile_packs.pack(directory, option)
        self.assertEqual(self.files(directory), before)
        name = sorted(n for n in before if n.startswith("pack-"))[-1]
        (directory / name).write_bytes(b"[]")
        with self.assertRaisesRegex(ValueError, "Checksum mismatch"):
            tile_packs.unpack(directory)
        self.assertEqual(self.files(directory), before | {name: b"[]"})

    def test_leftovers_of_an_interrupted_run_are_harmless(self):
        directory, option = self.split_groups("interrupted")
        before = self.files(directory)
        # Stopped before the manifest: packs nobody lists. The next run removes them.
        (directory / "pack-0-0-0123456789abcdef.json").write_bytes(b"[{}]")
        tile_packs.pack(directory, option)
        manifest = json.loads((directory / "scene.json").read_text())
        self.assertEqual({p.name for p in directory.glob("pack-*")}, tile_packs.pack_names(manifest))
        # Stopped after the manifest: single files beside their packs.
        for name, data in before.items():
            if name != "scene.json":
                (directory / name).write_bytes(data)
        self.assertEqual(len(list(tile_packs.render_files(directory))), 4)
        tile_packs.unpack(directory)
        self.assertEqual(self.files(directory), before)

    def test_unpack_restores_the_single_file_bundle(self):
        original = (self.dir / "scene.json").read_bytes()
        tile_packs.pack(self.dir, {"block": 2})
        self.assertEqual(tile_packs.unpack(self.dir), len(self.cells) - 1)
        self.assertEqual((self.dir / "scene.json").read_bytes(), original)
        self.assertFalse(list(self.dir.glob("pack-*")))
        for name, data in self.before.items():
            self.assertEqual((self.dir / name).read_bytes(), data)
        self.assertEqual(tile_packs.unpack(self.dir), 0)

    def test_packing_keeps_the_scene_digest_the_facts_are_bound_to(self):
        from harness.city_facts import scene_digest

        before = scene_digest(self.dir / "scene.json")
        tile_packs.pack(self.dir, True)
        self.assertEqual(scene_digest(self.dir / "scene.json"), before)

    def test_command_packs_and_unpacks_a_built_bundle(self):
        with redirect_stdout(StringIO()) as out:
            tile_packs.main(["pack", str(self.dir), "--block", "2"])
            self.assertTrue(tile_packs.is_packed(self.manifest()))
            tile_packs.main(["unpack", str(self.dir)])
        self.assertIn("Tile packs:", out.getvalue())
        self.assertFalse(tile_packs.is_packed(self.manifest()))

    def test_node_scripts_read_packed_leaves(self):
        if not shutil.which("node"):
            self.skipTest("Node is not installed")
        script = (
            f"import {{readTile}} from {json.dumps((ROOT / 'game/scripts/lib/bundle-tiles.mjs').as_uri())};"
            "import {readFileSync} from 'node:fs';"
            "const dir = process.argv[1], {tiles} = JSON.parse(readFileSync(dir + '/scene.json'));"
            "console.log(JSON.stringify(tiles.map(t => [readTile(dir, t), readTile(dir, t, 'props')])));"
        )

        def read():
            return json.loads(subprocess.run(["node", "--input-type=module", "-e", script, str(self.dir)], check=True,
                                             capture_output=True, text=True).stdout)

        single = read()
        tile_packs.pack(self.dir, True)
        self.assertEqual(read(), single)

    def test_settings(self):
        self.assertIsNone(tile_packs.settings(None))
        self.assertIsNone(tile_packs.settings(False))
        self.assertEqual(tile_packs.settings(True), dict(block=4, max_bytes=2 * 1024 * 1024))
        self.assertEqual(tile_packs.settings({"block": 8})["block"], 8)
        for bad in ({"block": 0}, {"block": 2.5}, {"size": 4}, "yes", {"max_bytes": -1}):
            with self.assertRaises(ValueError):
                tile_packs.settings(bad)


class PackedBuild(CityCommands):
    def test_build_packs_plain_leaves_verifies_rebuilds_and_packages(self):
        project = self.root / "orchard"
        shutil.copytree(ROOT / "examples" / "orchard", project)
        config = project / "area.json"
        options = json.loads(config.read_text())
        # Open ground around the example's blocks, for leaves without buildings.
        west, south, east, north = options["bbox"]
        options["bbox"] = [west - 0.004, south - 0.003, east + 0.004, north + 0.003]
        config.write_text(json.dumps(options))
        # Off by default: no packs, and nothing in the manifest.
        self.assertNotIn("Tile packs:", self.build(config, "--tiles"))
        tiles = self.output / "orchard-tiles"
        single = {p.name: p.read_bytes() for p in tiles.glob("*.json")}
        self.assertFalse(any(name.startswith("pack-") for name in single))
        self.assertNotIn("pack", json.loads(single["scene.json"])["tiles"][0])
        self.assertNotIn("tile_packs", json.loads(single["scene.json"]))
        plain = {"block": 4}
        options["tile_packs"] = plain
        config.write_text(json.dumps(options))
        out = self.build(config, "--tiles")
        self.assertIn("Tile packs:", out)
        self.assertIn("Verified", out)
        self.assertNotIn("did not read the profile key 'tile_packs'", out)
        manifest = json.loads((tiles / "scene.json").read_text())
        packed = [e for e in manifest["tiles"] if e.get("pack")]
        self.assertTrue(packed)
        self.assertTrue(all(not e["counts"]["buildings"] and not e["counts"]["architecture"] for e in packed))
        self.assertFalse(any((tiles / e["file"]).exists() or (tiles / e["props"]).exists() for e in packed))
        self.cli("verify", tiles, "--against", self.output / "orchard")
        names = sorted(p.name for p in tiles.glob("pack-*"))
        # A second build unpacks, reuses its tile receipts and packs the same files again.
        self.build(config, "--tiles")
        self.assertEqual(sorted(p.name for p in tiles.glob("pack-*")), names)
        self.assertEqual(json.loads((tiles / "scene.json").read_text())["tiles"], manifest["tiles"])
        site = self.root / "site"
        self.cli("package", tiles, "--out", site)
        staged = site / "generated" / tiles.name
        self.assertEqual(sorted(p.name for p in staged.glob("pack-*")), names)
        self.assertFalse(any((staged / e["file"]).exists() for e in packed))
        self.cli("verify", staged, "--against", self.output / "orchard")
        pack = tiles / names[0]
        old = pack.read_bytes()
        pack.write_bytes(old[:-1] + b" ]")
        self.assertIn("Checksum mismatch", self.cli("verify", tiles, success=False))
        # A damaged or missing pack does not stop the next build: the tiles are written again.
        for damage in (lambda: None, pack.unlink):
            damage()
            self.assertIn("not reused", self.build(config, "--tiles"))
            self.assertEqual(sorted(p.name for p in tiles.glob("pack-*")), names)
            self.assertEqual(pack.read_bytes(), old)
            self.cli("verify", tiles, "--against", self.output / "orchard")
        # Turned off again: the next build leaves every leaf a single file, as before.
        del options["tile_packs"]
        config.write_text(json.dumps(options))
        self.build(config, "--tiles")
        self.assertFalse(list(tiles.glob("pack-*")))
        after = json.loads((tiles / "scene.json").read_text())
        self.assertEqual(after["tiles"], json.loads(single["scene.json"])["tiles"])
        self.assertNotIn("tile_packs", after)
        for entry in after["tiles"]:
            self.assertEqual((tiles / entry["file"]).read_bytes(), single[entry["file"]])


if __name__ == "__main__":
    unittest.main()
