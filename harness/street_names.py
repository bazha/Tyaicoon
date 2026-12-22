# SPDX-License-Identifier: GPL-3.0-or-later
"""One language rule for street names (game/README.md, section 3, "Names").

A city configuration says how its streets are named: `"street_names": "local"` (the default) takes the name as it is
in the source data (OpenStreetMap `name`), `"en"` prefers `name:en`. The rule is applied to roads and paths when the
geography is built (harness/geography_osm.py), so a bundle never mixes forms. For a bundle built before the rule,
`./city municipal street-names <bundle>` re-resolves the names of its road and path features from the cached OpenStreetMap
extracts and rewrites them in place (the tile files keep their names, so a bundle's hashes are no longer those of its
content: export the tiles again when convenient).
"""

import json
import xml.etree.ElementTree as ET
from pathlib import Path

RULES = ("local", "en")
DEFAULT_RULE = "local"


def check_rule(rule):
    rule = rule or DEFAULT_RULE
    if rule not in RULES:
        raise ValueError(f"street_names must be one of {RULES}, not {rule!r}")
    return rule


def street_name(tags, rule=DEFAULT_RULE):
    """The name of a road or path under the rule; None when it has no name in either form."""
    local = tags.get("name") or tags.get("int_name")
    english = tags.get("name:en")
    return (english or local) if check_rule(rule) == "en" else (local or english)


def osm_names(cache, patterns=("osm-*.xml",)):
    """{way id: tags} of every named way in the cached OpenStreetMap extracts."""
    found = {}
    for pattern in patterns:
        for path in sorted(Path(cache).glob(pattern)):
            for _, element in ET.iterparse(path, events=("end",)):
                if element.tag != "way":
                    continue
                tags = {t.get("k"): t.get("v") for t in element.findall("tag")}
                if tags.get("name") or tags.get("name:en"):
                    found[element.get("id")] = tags
                element.clear()
    return found


def apply_to_bundle(directory, rule, tags_by_way):
    """Rewrite the road and path names of a tiled bundle's tile files under the rule. Returns {changed, kept, unknown}."""
    rule = check_rule(rule)
    from . import tile_binary
    from .tile_files import load, render_paths
    from .tile_packs import unpack
    from .tile_trim import compact

    unpack(directory)  # packed leaves (harness/tile_packs.py) are rewritten as single files like the others
    counts = dict(changed=0, kept=0, unknown=0, examples=[])
    for path in render_paths(directory):
        tile = load(path)
        touched = False
        for feature in tile.get("geography") or []:
            properties = feature.get("properties", {})
            if properties.get("kind") not in ("road", "path") or not properties.get("name"):
                continue
            tags = tags_by_way.get(str(properties.get("osmId")))
            if tags is None:
                counts["unknown"] += 1
                continue
            wanted = street_name(tags, rule)
            if wanted and wanted != properties["name"]:
                if len(counts["examples"]) < 8:
                    counts["examples"].append([properties["name"], wanted])
                properties["name"] = wanted
                counts["changed"] += 1
                touched = True
            else:
                counts["kept"] += 1
        if touched:
            if path.suffix == tile_binary.SUFFIX:
                units = json.loads((Path(directory) / "scene.json").read_bytes())["binary_tiles"]["mesh_units_per_m"]
                path.write_bytes(tile_binary.encode(tile, units))
            else:
                path.write_text(json.dumps(compact(tile), ensure_ascii=False, separators=(",", ":")))
    return counts


def command(args):
    from .context import ROOT, area

    directory = Path(args.bundle)
    if not directory.is_dir():
        directory = Path(args.builds) / args.bundle
    if not (directory / "scene.json").is_file():
        raise ValueError(f"No bundle at {directory}")
    config = {}
    base = directory.name.removesuffix("-tiles")
    if (ROOT / "configs" / f"{args.config or base}.json").is_file():
        config = area(args.config or base)
    rule = check_rule(args.rule or config.get("street_names"))
    from .context import DEFAULT_CACHE

    tags = osm_names(args.cache or DEFAULT_CACHE)
    counts = apply_to_bundle(directory, rule, tags)
    print(
        json.dumps(dict(bundle=str(directory), rule=rule, **counts), indent=2, ensure_ascii=False), flush=True
    )
    return counts
