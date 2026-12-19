# SPDX-License-Identifier: GPL-3.0-or-later
"""`./city fabric-review SCENE.json`: which fabric rule decided each ordinary building, and what still needs a look."""

import json
from collections import Counter

from .atlas_io import read_detail
from .building_fabric import use_of
from .building_facts import FIELDS
from .building_facts import metrics as facts_metrics
from .scene_tiles import resolve_scene


def scene_features(path):
    """The buildings of a district scene, or of every detailed district of an atlas next to its scene.json."""
    scene = json.loads(path.read_text())
    if scene.get("version") == 1 and "buildings" in scene:
        return scene["buildings"]["features"]
    if scene.get("details"):
        return [
            f for entry in scene["details"] for f in read_detail(path.parent, entry)["buildings"]["features"]
        ]
    raise ValueError("Expected a version 1 district scene or an atlas with detailed districts")


def scene_fact_records(path):
    """The match counts of the building facts file that the build stored (summed over an atlas's districts), or None
    when the scene was built without one."""
    scene = json.loads(path.read_text())
    if scene.get("version") == 1 and "buildings" in scene:
        scenes = [scene]
    elif scene.get("details"):
        scenes = [read_detail(path.parent, entry) for entry in scene["details"]]
    else:
        return None
    found = [
        s.get("metrics", {}).get("buildings", {}).get("fabric_fact_records") for s in scenes
    ]
    found = [f for f in found if f]
    if not found:
        return None
    return {key: sum(f.get(key, 0) for f in found) for key in found[0]}


def report(features, fact_records=None):
    fabrics = [(f, f["properties"].get("fabric")) for f in features]
    decided = [(f, fabric) for f, fabric in fabrics if fabric]
    review = []
    for feature, fabric in decided:
        if fabric.get("review"):
            props = feature["properties"]
            review.append(
                dict(
                    id=feature["id"],
                    kind=props.get("building_type"),
                    use=use_of(props),
                    height_m=props.get("height_m"),
                    area_m2=props.get("footprint_area_m2"),
                    context=fabric.get("context"),
                    form=fabric.get("form"),
                    rule=fabric.get("rule"),
                )
            )
    review.sort(key=lambda row: row["id"])

    def count(key):
        return dict(sorted(Counter(fabric.get(key) for _, fabric in decided if fabric.get(key)).items()))

    return dict(
        buildings=len(features),
        with_fabric=len(decided),
        without_fabric=len(features) - len(decided),
        without_rule=sum(1 for _, fabric in decided if not fabric.get("rule")),
        rules=count("rule"),
        evidence=count("evidence"),
        families=count("family"),
        contexts=count("context"),
        forms=count("form"),
        facts=facts_metrics(features),
        fact_records=fact_records,
        review=review,
    )


def render(result, limit=50):
    lines = [
        f"{result['buildings']} buildings: {result['with_fabric']} with an ordinary fabric, "
        f"{result['without_fabric']} without (own architecture or none), {len(result['review'])} to review"
    ]
    if result["without_rule"]:
        lines.append(
            f"{result['without_rule']} fabric records carry no rule (built before rules were recorded)"
        )
    for title, key in (
        ("Rules", "rules"),
        ("Evidence", "evidence"),
        ("Families", "families"),
        ("Contexts", "contexts"),
        ("Forms", "forms"),
    ):
        if result[key]:
            lines.append(f"{title}: " + ", ".join(f"{name} {n}" for name, n in result[key].items()))
    if result["facts"]:
        lines.append(
            "Supplied facts (buildings per status): "
            + "; ".join(
                f"{field} " + ", ".join(f"{status} {n}" for status, n in result["facts"][field].items())
                for field in FIELDS
                if field in result["facts"]
            )
        )
    if records := result["fact_records"]:
        lines.append(
            f"Fact records: {records['records']} in the file, {records['matched']} matched, "
            f"{records['unmatched']} unmatched, {records['ambiguous']} ambiguous, "
            f"{records['outside']} outside the area, {records.get('own_architecture', 0)} on buildings with their own model"
        )
    review = result["review"]
    if review:
        lines.append("Review (id, kind, use, height m, area m2, context, form):")
        for row in review[:limit] if limit else review:
            lines.append(
                "  "
                + ", ".join(
                    "-" if row[k] is None else str(row[k])
                    for k in ("id", "kind", "use", "height_m", "area_m2", "context", "form")
                )
            )
        if limit and len(review) > limit:
            lines.append(f"  ... and {len(review) - limit} more (--limit 0 lists all)")
    return "\n".join(lines)


def add_command(commands):
    sub = commands.add_parser(
        "fabric-review",
        help="Count the fabric rules behind a built scene and list the buildings that need review.",
    )
    sub.add_argument(
        "scene", help="Built area name, folder or scene.json path (a district scene or an atlas)."
    )
    sub.add_argument(
        "--strict",
        action="store_true",
        help="Exit 1 while any building still needs review (expected until the city has written rules for its patterns).",
    )
    sub.add_argument("--limit", type=int, default=50, help="Rows of the review list to print (0 lists all).")


def command(args):
    path = resolve_scene(args.scene)
    result = report(scene_features(path), scene_fact_records(path))
    print(render(result, args.limit))
    return 1 if args.strict and result["review"] else 0
