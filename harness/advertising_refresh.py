# SPDX-License-Identifier: GPL-3.0-or-later
"""Refresh a verified atlas without recompiling unrelated geography or routing."""

import json
from pathlib import Path
from tempfile import TemporaryDirectory

from shapely.geometry import shape
from shapely.ops import unary_union

from .context import BuildContext, area, digest, write_json
from .outdoor_advertising import (
    advertising_coverage,
    advertising_data,
    assign_shelter_creatives,
    atlas_advertising,
    creative_catalog,
)
from .street_atlas import atlas_writer, store


def checked_json(directory, file, checksum):
    filename = Path(file)
    path = directory / filename
    if filename.name != file or digest(path) != checksum:
        raise ValueError(f"Unverified atlas file: {file}")
    return json.loads(path.read_text())


def verified_scene(directory, config):
    manifest = json.loads((directory / "sources.json").read_text())
    scene = checked_json(directory, "scene.json", manifest["scene_sha256"])
    if (
        manifest["area"] != config["id"]
        or manifest["bbox"] != config["bbox"]
        or scene["bbox"] != config["bbox"]
    ):
        raise ValueError(f"Scene, manifest or current bounds disagree for {config['id']}. Rebuild it.")
    return scene, manifest


def merge_receipts(manifest, context):
    previous = {entry["key"]: entry for entry in manifest["inputs"]}
    for key, receipt in context.records.items():
        existing = previous.get(key)
        if existing and any(
            existing[field] != receipt[field] for field in ("sha256", "url", "request_body_sha256")
        ):
            raise ValueError(
                f"Atlas snapshot and source cache differ for {key}. Use the original cache or rebuild it."
            )
        previous[key] = existing or receipt
    return [previous[key] for key in sorted(previous)]


def update_sources(scene, refs):
    # A decoration or a calendar may have a source without a URL.
    merged = {ref.get("url") or json.dumps(ref, sort_keys=True): ref for ref in scene["sources"]}
    merged.update({ref["url"]: ref for ref in refs})
    scene["sources"] = list(merged.values())


def update_detail(directory, current_builds, detail, config, args):
    context = BuildContext(config, args.cache, args.offline)
    scene = checked_json(directory, detail["scene"], detail["sha256"])
    original_manifest = checked_json(directory, detail["sources"]["file"], detail["sources"]["sha256"])
    if (
        original_manifest["area"] != config["id"]
        or original_manifest["bbox"] != config["bbox"]
        or original_manifest["scene_sha256"] != detail["sha256"]
        or scene["bbox"] != config["bbox"]
    ):
        raise ValueError(f"Embedded detail and configuration disagree: {config['id']}")
    catalog = creative_catalog(context)
    streets = scene["geography"]["features"]
    assign_shelter_creatives(streets, catalog)
    ads, refs = advertising_data(context, streets, scene["buildings"]["features"], catalog=catalog)
    current_directory = current_builds / config["id"]
    if current_directory.exists():
        current, _ = verified_scene(current_directory, config)
        if current.get("outdoor_advertising") != ads:
            raise ValueError(
                f"{config['id']} would have different ads in the atlas and detailed build. Rebuild the detail."
            )
    scene["outdoor_advertising"] = ads
    scene["metrics"]["outdoor_advertising"] = advertising_coverage(ads["features"])
    update_sources(scene, refs)
    receipts = merge_receipts(original_manifest, context)
    reference = store(directory, f"detail-{config['id']}", scene)
    sources = store(
        directory,
        f"sources-{config['id']}",
        dict(original_manifest, scene_sha256=reference["sha256"], inputs=receipts),
    )
    detail.update(scene=reference["file"], sha256=reference["sha256"], sources=sources)
    return ads["features"]


def refresh(args):
    config = area(args.config)
    if config.get("kind") != "municipal_streets" or not config.get("outdoor_advertising_file"):
        raise ValueError("Choose a built atlas configured with an outdoor advertising source.")
    context = BuildContext(config, args.cache, args.offline)
    directory = args.builds / config["id"]
    with atlas_writer(directory):
        scene, manifest = verified_scene(directory, config)
        if scene.get("kind") != "street-atlas":
            raise ValueError("The target is not a street atlas.")
        inventory = json.loads(context.reference(config["inventory"]).read_text())
        paths = {
            key: context.fetch(inventory["sources"][key]["key"], inventory["sources"][key]["url"])
            for key in ("osm", "districts")
        }
        merge_receipts(manifest, context)
        regions = [
            (f["properties"], shape(f["geometry"]).buffer(0))
            for f in json.loads(paths["districts"].read_text())["features"]
        ]
        boundary = unary_union([polygon for _, polygon in regions])
        catalog = creative_catalog(context)
        building_details = {}
        for detail in scene["details"]:
            config_path = context.reference(f"{detail['id']}.json")
            if not json.loads(config_path.read_text()).get("outdoor_advertising_file"):
                continue
            for feature in update_detail(directory, args.builds, detail, area(str(config_path)), args):
                previous = building_details.get(feature["id"])
                if previous is None or previous["properties"]["renderable"]:
                    building_details[feature["id"]] = feature
        streets = []
        for tile in scene["tiles"]:
            features = checked_json(directory, tile["file"], tile["sha256"])
            streets.extend(f for f in features if f["properties"]["kind"] in {"road", "bridge"})
            if any(f["properties"].get("adPanels") for f in features):
                assign_shelter_creatives(features, catalog)
                prefix = Path(tile["file"]).stem.rsplit("-", 1)[0]
                tile.update(store(directory, prefix, features))
        atlas_advertising(scene, context, streets, building_details, paths["osm"], regions, boundary)
        receipts = merge_receipts(manifest, context)
        with TemporaryDirectory(prefix="advertising-refresh-", dir=directory) as staging:
            stage = Path(staging)
            new_scene = stage / "scene.json"
            new_manifest = stage / "sources.json"
            previous_scene = stage / "previous.json"
            previous_scene.hardlink_to(directory / "scene.json")
            write_json(new_scene, scene)
            write_json(new_manifest, dict(manifest, scene_sha256=digest(new_scene), inputs=receipts))
            new_scene.replace(directory / "scene.json")
            try:
                new_manifest.replace(directory / "sources.json")
            except OSError:
                previous_scene.replace(directory / "scene.json")
                raise
        count = scene["stats"]["outdoor_advertising"]["renderable"]
        print(f"{directory / 'scene.json'}: {count} renderable advertising placements")
