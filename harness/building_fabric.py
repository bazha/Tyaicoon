# SPDX-License-Identifier: GPL-3.0-or-later
"""Assign illustrative architectural families without changing the source measurements."""

import json
from collections import Counter

from shapely import affinity
from shapely.geometry import LineString, shape
from .geo import METRES_PER_DEGREE_LAT, metres_per_degree_lon

RESIDENTIAL = {"apartments", "residential", "dormitory", "house", "detached", "terrace", "semidetached_house"}


def family_for(context, kind, height, area):
    if kind in {"roof", "carport"}:
        return "canopy"
    if kind in {"garage", "garages", "shed", "service", "hut", "outbuilding"} or area < 28:
        return "service"
    if kind in {"warehouse", "industrial", "hangar", "supermarket", "retail", "train_station"}:
        return "hall"
    if kind in {"office", "commercial", "hotel"} and (context == "office" or height >= 20):
        return "office"
    if context == "timber" and height <= 11 and area < 320:
        return "timber"
    if context in {"estate", "timber"} and (height >= 13 or kind == "apartments"):
        return "panel"
    if context == "office" and (height >= 15 or area >= 500):
        # Large homes in an office quarter are plastered blocks with windows, not curtain walls.
        return "plaster" if kind in RESIDENTIAL else "office"
    if context in {"market", "station", "estate"} and height < 14 and area >= 450 and kind != "apartments":
        return "hall"
    return "plaster" if context in {"historic", "avenue"} else "brick"


def fabric_decision(district, props):
    """Family and roof of an ordinary building in a district context (also used by the city massing level)."""
    family = family_for(district, props.get("building_type"), props["height_m"], props["footprint_area_m2"])
    wall = props.get("finish", {}).get("wall_material")
    if family not in {"service", "canopy"}:
        family = {"wood": "timber", "glass": "office", "plaster": "plaster", "brick": "brick"}.get(
            wall, family
        )
    roof = props.get("roof_shape")
    if not roof:
        roof = {"timber": "gabled", "brick": "gabled", "plaster": "hipped", "service": "shed"}.get(
            family, "flat"
        )
        if family in {"brick", "plaster"} and (
            props["height_m"] >= 21 or district in {"estate", "market", "office"}
        ):
            roof = "flat"
    return {"family": family, "context": district, "roof": roof}


def validate_roof_plan(feature, plan, latitude):
    scale_x = metres_per_degree_lon(latitude)

    def metres(geometry):
        return affinity.scale(geometry, xfact=scale_x, yfact=METRES_PER_DEGREE_LAT, origin=(0, 0))

    footprint = metres(shape(feature["geometry"]))
    for run in plan["runs"]:
        axis = metres(LineString(run["axis"]))
        width, rise = run["width_m"], run["rise_m"]
        if (
            run["kind"] not in {"hip", "vault", "vents", "panels", "rooflights", "raised", "stacks"}
            or len(run["axis"]) != 2
            or axis.length < 0.1
            or width <= 0
            or rise <= 0
            or not footprint.covers(axis.buffer(width / 2, cap_style="flat"))
        ):
            raise ValueError(f"Invalid roof installation on {feature['id']}")


def fabric_preview(context):
    """The fabric the fabric stage will assign a footprint (district zones and family rules; roof plans aside), for a
    stage that runs before it and must match the game's facade (the business signs' wall strips)."""
    path = context.config.get("building_fabric_file")
    rules = json.loads(context.reference(path).read_text())["areas"] if path else {}
    areas = rules.get(context.config["id"], {"default": "mixed"})

    def fabric_of(feature):
        point = shape(feature["geometry"]).representative_point()
        district = next(
            (
                zone["context"]
                for zone in areas.get("zones", [])
                if zone["bbox"][0] <= point.x <= zone["bbox"][2]
                and zone["bbox"][1] <= point.y <= zone["bbox"][3]
            ),
            areas["default"],
        )
        return fabric_decision(district, feature["properties"])

    return fabric_of


def assign_fabric(context, buildings, architecture):
    path = context.config.get("building_fabric_file")
    rules = json.loads(context.reference(path).read_text())["areas"] if path else {}
    areas = rules.get(context.config["id"], {"default": "mixed"})
    reviewed = {model["target"] for model in architecture}
    plans = {}
    if catalog := context.config.get("roof_plans_file"):
        document = json.loads(context.reference(catalog).read_text())
        plans = dict(document["buildings"])
    counts = Counter()
    for feature in buildings["features"]:
        if plan := plans.pop(feature["id"], None):
            validate_roof_plan(feature, plan, (context.bbox[1] + context.bbox[3]) / 2)
            feature["properties"]["roof_plan"] = dict(plan, source=document["source"])
        if feature["id"] in reviewed:
            continue
        props = feature["properties"]
        footprint = shape(feature["geometry"])
        point = footprint.representative_point()
        district = areas["default"]
        for zone in areas.get("zones", []):
            w, s, e, n = zone["bbox"]
            if w <= point.x <= e and s <= point.y <= n:
                district = zone["context"]
                break
        props["fabric"] = fabric_decision(district, props)
        counts[props["fabric"]["family"]] += 1
    if plans:
        raise ValueError(f"Unmatched roof plans: {sorted(plans)}")
    return dict(counts)
