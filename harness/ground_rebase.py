# SPDX-License-Identifier: GPL-3.0-or-later
"""Transfer V3 terrain and land cover onto a production-preserving V3 bundle.

Usage: python -m harness.ground_rebase --origin published-v3 --donor rebuilt-v3 --out staging
Rebuild the city base afterwards; the source bundle's old base is not conformant.
"""

import argparse
import copy
import hashlib
import json
import shutil
import zipfile
from pathlib import Path

from .context import digest, write_json
from .scene_tiles import layer_index, render_file, store, store_file
from .tile_files import load
from .tile_memory import Ground, memory_bytes
from .tile_trim import check_terrain


def keyed(manifest):
    result = {(item["column"], item["row"]): item for item in manifest["tiles"]}
    if len(result) != len(manifest["tiles"]):
        raise ValueError("Duplicate tile coordinates")
    return result


def transfer(origin, donor, out, origin_archive=None):
    origin, donor, out = map(Path, (origin, donor, out))
    if out.exists():
        raise ValueError("Output staging directory must not exist")
    original = json.loads((origin / "scene.json").read_text())
    incoming = json.loads((donor / "scene.json").read_text())
    if original.get("calendar_areas"):
        raise ValueError("The heights of the decorations in calendar_areas belong to the old ground. Build the city again instead")
    archive_hash = None
    if origin_archive:
        with zipfile.ZipFile(origin_archive) as archive:
            if hashlib.sha256(archive.read("scene.json")).hexdigest() != digest(origin / "scene.json"):
                raise ValueError("Published archive does not match the origin manifest")
        archive_hash = digest(origin_archive)
    if any(t.get("pack") for m in (original, incoming) for t in m["tiles"]):
        raise ValueError("Unpack the tile packs first (python -m harness.tile_packs unpack <bundle>)")
    a, b = keyed(original), keyed(incoming)
    if (
        set(a) != set(b)
        or original["origin"] != incoming["origin"]
        or original["tile_size_m"] != incoming["tile_size_m"]
    ):
        raise ValueError("The origin and donor must have the same complete tile grid")
    if [d["id"] for d in original["details"]] != [d["id"] for d in incoming["details"]]:
        raise ValueError("The origin and donor must cover the same ordered districts")
    shutil.copytree(origin, out)
    manifest = copy.deepcopy(original)
    old_ids, donor_ids, fallback_sources = set(), set(), {}
    ground = Ground.of(incoming) if any("memory_bytes" in entry for entry in manifest["tiles"]) else None
    for entry in manifest["tiles"]:
        cell = (entry["column"], entry["row"])
        other = b[cell]
        tile = load(out / entry["file"])
        incoming_tile = load(donor / other["file"])
        old_ids.update(f["id"] for f in tile["land_cover"])
        donor_ids.update(f["id"] for f in incoming_tile["land_cover"])
        tile["land_cover"] = incoming_tile["land_cover"]
        for key in ("terrain", "terrain_detail_normal", "terrain_detail_height"):
            if key in incoming_tile:
                tile[key] = incoming_tile[key]
            else:
                tile.pop(key, None)
        data = render_file(check_terrain(tile), manifest.get("binary_tiles"))
        name, raw, zipped, _ = store_file(out, f"tile-{cell[0]}-{cell[1]}", data)
        entry.update(file=name, bytes=raw, gzip_bytes=zipped)
        if "memory_bytes" in entry:  # otherwise the origin is older than the estimate and keeps the old rule
            entry["memory_bytes"] = memory_bytes(tile, data, ground)
        entry["counts"]["land_cover"] = len(tile["land_cover"])
        props = json.loads((out / entry["props"]).read_text())
        incoming_props = json.loads((donor / other["props"]).read_text())
        cover_props = incoming_props.get("land_cover")
        if cover_props:
            props["land_cover"] = cover_props
            for value in cover_props.values():
                source = value.get("properties", {}).get("geometrySource")
                if source and source.get("url"):
                    fallback_sources[source["url"]] = source
        else:
            props.pop("land_cover", None)
        name, raw, zipped, _ = store(out, f"props-{cell[0]}-{cell[1]}", props)
        entry.update(props=name, props_bytes=raw, props_gzip_bytes=zipped)
    manifest["totals"]["land_cover"] = incoming["totals"]["land_cover"]
    manifest["terrain"] = incoming["terrain"]
    for key, metrics in incoming.get("metrics", {}).items():
        if key in manifest.get("metrics", {}) and isinstance(metrics, dict) and "land_cover" in metrics:
            manifest["metrics"][key]["land_cover"] = metrics["land_cover"]
    existing = {s.get("url") for s in manifest.get("sources", [])}
    for source in incoming.get("sources", []):
        if "mowing" in source.get("name", "").lower() and source.get("url") not in existing:
            manifest["sources"].append(source)
            existing.add(source["url"])
    for url, source in sorted(fallback_sources.items()):
        if url not in existing:
            manifest["sources"].append(
                {
                    "name": "OpenStreetMap country extract (land-cover relation geometry)",
                    "url": url,
                    "license": "ODbL 1.0",
                    "sha256": source["sha256"],
                    "cached_at_utc": source["cached_at_utc"],
                }
            )
            existing.add(url)
    manifest["ground_rebase"] = {
        "method": "Terrain, terrain detail and complete land-cover render and property sections from the independently rebuilt donor; all other published tile fields and properties retained. The city base must be rebuilt afterwards.",
        "origin_manifest_sha256": digest(origin / "scene.json"),
        "origin_archive_sha256": archive_hash,
        "donor_manifest_sha256": digest(donor / "scene.json"),
        "donor_detail_hashes": [{"id": d["id"], "sha256": d["sha256"]} for d in incoming["details"]],
        "preserved_id_count": len(old_ids & donor_ids),
        "added_ids": sorted(donor_ids - old_ids),
        "excluded_ids": sorted(old_ids - donor_ids),
    }
    manifest["layers"] = layer_index(manifest)
    write_json(out / "scene.json", manifest)
    return {
        "tiles": len(a),
        "old_ids": len(old_ids),
        "donor_ids": len(donor_ids),
        "added": len(donor_ids - old_ids),
        "excluded": len(old_ids - donor_ids),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--origin", required=True)
    parser.add_argument("--donor", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--origin-archive", help="Published zip; its manifest must match --origin")
    args = parser.parse_args()
    print(json.dumps(transfer(args.origin, args.donor, args.out, args.origin_archive), indent=2))
