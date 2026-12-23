# SPDX-License-Identifier: GPL-3.0-or-later
"""Validate scene structure, content hashes and the lossless tile split."""

import hashlib
import json
import math
from pathlib import Path

from shapely.geometry import shape

from deploy.scene_assets import decoration_references

from .scene_tiles import FEATURE_SECTIONS, ROW_LAYERS, merge_tile
from .tile_binary import quantise_feature, quantise_spec, valid_area
from .tile_files import SUFFIXES, loads
from .tile_packs import Reader, is_packed, verify as verify_packs
from .tile_trim import piece_of


def validate_scene(scene, *, check_json=True, rounded=()):
    """`rounded`: sections read back from binary tiles. On their grid (tile_binary.py) the neck of an area can close, so there
    it may touch or cross itself by a step."""
    if scene.get("version") != 1:
        raise ValueError("Expected a version 1 scene")
    for section in FEATURE_SECTIONS:
        features = scene.get(section, {}).get("features", [])
        ids = set()
        for f in features:
            if not f.get("id") or f["id"] in ids:
                raise ValueError(f"Missing or duplicate feature ID in {section}: {f.get('id')}")
            ids.add(f["id"])
            geom = shape(f["geometry"])
            if section in rounded:
                geom = valid_area(geom)
            if geom.is_empty or not geom.is_valid or any(not math.isfinite(x) for x in geom.bounds):
                raise ValueError(f"Invalid geometry for {f['id']}")
            if section == "buildings":
                p = f["properties"]
                if geom.geom_type not in {"Polygon", "MultiPolygon"} or not 0 < p["height_m"] < math.inf:
                    raise ValueError(f"Invalid building {f['id']}")
                if (
                    p["height_status"] not in {"Observed", "Estimated", "Derived", "Synthetic"}
                    or not p["height_method"]
                ):
                    raise ValueError(f"Missing height evidence for {f['id']}")
    validate_airfield(scene)
    if check_json:
        json.dumps(scene, allow_nan=False)


def validate_airfield(scene):
    if lights := scene.get("airfield_lights"):
        ids = set()
        for row in lights["rows"]:
            if len(row) != len(lights["columns"]) or not row[0] or row[0] in ids:
                raise ValueError(f"Malformed or duplicate airfield light row: {row[:1]}")
            ids.add(row[0])
            lon, lat, kind, _, fwd, back = row[1:7]
            if not (math.isfinite(lon) and math.isfinite(lat)) or not 0 <= kind < len(lights["kinds"]) or not (
                0 <= fwd < len(lights["colours"]) and 0 <= back < len(lights["colours"])
            ):
                raise ValueError(f"Invalid airfield light {row[0]}")
    if objects := scene.get("airfield_objects"):
        ids = set()
        for row in objects["rows"]:
            if len(row) != len(objects["columns"]) or not row[0] or row[0] in ids:
                raise ValueError(f"Malformed or duplicate airfield object row: {row[:1]}")
            ids.add(row[0])
            lon, lat, kind, heading = row[1:5]
            status, param_status = row[-2:]
            if not all(math.isfinite(v) for v in (lon, lat, heading)) or not 0 <= kind < len(objects["kinds"]) or not (
                0 <= status < len(objects["statuses"]) and 0 <= param_status < len(objects["statuses"])
            ):
                raise ValueError(f"Invalid airfield object {row[0]}")
    if scene.get("airfield_network"):
        from .airfield_network import validate_block

        validate_block(scene["airfield_network"])


def checked_bytes(directory, name, sha=None):
    if not name or Path(name).name != name or not name.endswith(SUFFIXES):
        raise ValueError(f"Invalid bundle filename: {name}")
    path = Path(directory) / name
    if path.is_symlink():
        raise ValueError(f"Unexpected symlink: {name}")
    raw = path.read_bytes()
    actual = hashlib.sha256(raw).hexdigest()
    if (sha is not None and actual != sha) or (sha is None and not Path(name).stem.endswith(f"-{actual[:16]}")):
        raise ValueError(f"Checksum mismatch: {name}")
    return raw


def checked_file(directory, name, sha=None):
    return loads(checked_bytes(directory, name, sha))


def verify(directory, original=None):
    directory = Path(directory)
    data = json.loads((directory / "scene.json").read_text())
    verify_manifest(directory, data, original)


def verify_manifest(directory, data, original=None, *, check_facts=True, validated=False, receipts=None):
    from . import calendar_areas

    for key in ("trafficNetwork", "liveTransit", "transitJunctions", "transitSetbacks"):
        if ref := data.get(key):
            checked_file(directory, ref["file"], ref.get("sha256"))
    for ref in decoration_references(data):
        checked_file(directory, ref["file"], ref["sha256"])
    calendar_areas.check(directory, data)
    if "calendar" in data:
        from .calendar import check_bindings, compile_calendar

        if compile_calendar(data["calendar"], data) != data["calendar"]:
            raise ValueError("The calendar of the scene is not in its compiled form")
        check_bindings(data["calendar"], data)
    if data["version"] == 1:
        if original is not None:
            raise ValueError("--against requires a tiled bundle")
        if not validated:
            validate_scene(data)
        receipt = directory / "sources.json"
        if receipt.exists():
            checked_bytes(directory, "scene.json", json.loads(receipt.read_text())["scene_sha256"])
        return
    if data.get("version") != 3 or not data.get("tiles"):
        raise ValueError("Expected a non-empty version 3 tile manifest")
    # A joined city keeps the calendar in its areas, which are checked above.
    joined = "calendar_areas" in data
    if original is not None and not joined and data.get("calendar") != original.get("calendar"):
        raise ValueError("Tile round trip changed calendar")
    if check_facts and data.get("facts"):
        from .district_facts import check_files

        check_files(directory, data)
    sections = {name: {} for name in FEATURE_SECTIONS}
    rows = {}
    architecture = {}
    cells = set()
    packs = Reader(directory)
    for tile in data["tiles"]:
        cell = tile["column"], tile["row"]
        if cell in cells:
            raise ValueError(f"Duplicate tile {cell}")
        cells.add(cell)
        if receipts and (tile["file"], tile["props"]) in receipts.checked:
            continue
        # A packed leaf (harness/tile_packs.py) is checked by the hash of its slice of the pack.
        render = packs.json(tile) if tile.get("pack") else checked_file(directory, tile["file"])
        props = packs.json(tile, "props") if tile.get("pack") else checked_file(directory, tile["props"])
        if original is not None:
            merge_tile(render, props, sections, architecture, rows)
    if is_packed(data):
        verify_packs(directory, data)
    if original is not None:
        for name in ROW_LAYERS:                   # the far set of an airfield is in the manifest, not in a tile
            for row in (data.get(name) or {}).get("far") or []:
                rows.setdefault(name, {})[row[0]] = row
    if data.get("unplaced"):
        unplaced = checked_file(directory, data["unplaced"]["file"])
        if original is not None:
            for section, records in unplaced.items():
                if section in ROW_LAYERS:
                    rows.setdefault(section, {}).update(records)
                else:
                    sections[section].update(records)
    if original is not None:
        if not validated:
            validate_scene(original)

        def compare(name, expected, actual):
            # A feature (e.g. land cover) can occur in both a new and a reused tile.
            # Always compare new copies, even if a previous tile also covers the ID.
            covered = receipts.covered[name] if receipts else set()

            def same(key, value):
                # The new copies of a trimmed parcel are pieces of it. Without a reused tile they make the whole.
                return piece_of(value, expected[key]) if "kept" in value and key in covered else value == expected[key]

            if actual.keys() | covered != expected.keys() or not all(same(*item) for item in actual.items()):
                raise ValueError(f"Tile round trip changed {name}")

        # Binary tiles (tile_binary.py) give back the source rounded to their units, exactly.
        units = (data.get("binary_tiles") or {}).get("mesh_units_per_m")
        for name in FEATURE_SECTIONS:
            features = original.get(name, {}).get("features", [])
            compare(name, {f["id"]: quantise_feature(name, f) if units else f for f in features}, sections[name])
        models = original.get("architecture", [])
        compare("architecture", {r["target"]: quantise_spec(r, units) if units else r for r in models}, architecture)
        for name in ROW_LAYERS:
            compare(name, {row[0]: row for row in (original.get(name) or {}).get("rows", [])}, rows.get(name, {}))
