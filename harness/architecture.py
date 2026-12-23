# SPDX-License-Identifier: GPL-3.0-or-later
"""Compile landmark recipes into self-contained, metre-based scene geometry."""

import json

from shapely.geometry import Point, Polygon, shape

from .geo import METRES_PER_DEGREE_LAT, metres_per_degree_lon
from .geography_osm import _coordinates, _tags, area_document
from .landmark_model import Model as Model
from .landmark_model import _number, draw


def catalog_entries(entries, area):
    """A shared catalogue can include a landmark outside a smaller neighbouring window."""
    return [s for s in entries if "areas" not in s or area in s["areas"]]


def architecture_catalogs(config, reference):
    """Load an area's own entries and explicit hosts shared from other study windows."""
    area = config.get("id")
    primary = config.get("architecture_file")
    if primary:
        path = reference(primary)
        yield path, catalog_entries(json.loads(path.read_text()), area)
    for name, targets in config.get("architecture_imports", {}).items():
        if not isinstance(targets, list) or not targets or len(set(targets)) != len(targets):
            raise ValueError(f"Expected a non-empty list of unique architecture targets from {name}")
        path = reference(name)
        entries = [s for s in catalog_entries(json.loads(path.read_text()), area) if s["target"] in targets]
        if sorted(s["target"] for s in entries) != sorted(targets):
            raise ValueError(f"Missing or ambiguous architecture target for {area} in {name}")
        yield path, entries


def compile_architecture(context, buildings, geography):
    """Resolve recipes against stable geographic IDs before the game loads."""
    if not (context.config.get("architecture_file") or context.config.get("architecture_imports")):
        return []
    from .model_workers import ModelWorkers

    with ModelWorkers(context) as workers:
        return _compile(context, buildings, geography, workers)


def _compile(context, buildings, geography, workers):
    from .city_defaults import DECK_RECIPES, FIT_DECK, LANDMARKS
    from .landmark_community_pitch import community_football_pitch
    from .landmark_facades import diagonal_office, panel_hotel
    from .landmark_generic import GENERIC
    from .landmark_halls import air_dome, clock_office, factory_hall
    from .landmark_market import market_glazed_hall, market_hall, market_kiosks, market_pyramids
    from .landmark_perimeter import glazed_highrise, panel_point_block, perimeter_bays
    from .landmark_ribbon import ribbon_block
    from .model_platforms import coach_platform, platform_canopy
    recipes = dict(GENERIC, ribbon_block=ribbon_block,
        market_pyramids=market_pyramids,
        market_glazed_hall=market_glazed_hall,
        market_hall=market_hall,
        market_kiosks=market_kiosks,
        platform_canopy=platform_canopy,
        coach_platform=coach_platform,
        community_football_pitch=community_football_pitch,
        diagonal_office=diagonal_office,
        panel_hotel=panel_hotel,
        air_dome=air_dome,
        factory_hall=factory_hall,
        clock_office=clock_office,
        perimeter_bays=perimeter_bays,
        panel_point_block=panel_point_block,
        glazed_highrise=glazed_highrise,
    )
    if LANDMARKS:
        recipes.update(LANDMARKS())
    features = {f["id"]: f for layer in (buildings, geography) for f in layer["features"]}
    _, south, _, north = context.bbox
    metres_lon = metres_per_degree_lon((south + north) / 2)
    result = []
    targets = set()
    osm = None
    catalogs = architecture_catalogs(context.config, context.reference)
    for spec in (entry for _, entries in catalogs for entry in entries):
        target = spec["target"]
        if target in targets or target not in features:
            raise ValueError(f"Expected exactly one mapped object for landmark target {target}.")
        targets.add(target)
        feature = features[target]
        footprint = shape(feature["geometry"])
        point_model = footprint.geom_type == "Point" and feature["properties"].get("kind") == "memorial"
        if not point_model and footprint.geom_type != "Polygon":
            raise ValueError(f"Expected one polygon for landmark {target}.")
        lon, lat = footprint.centroid.coords[0]

        def local(coords):
            return [[(x - lon) * metres_lon, (lat - y) * METRES_PER_DEGREE_LAT] for x, y in coords]

        ring = local(footprint.coords if point_model else footprint.exterior.coords)
        x, z = zip(*ring)
        frame = dict(
            ring=ring,
            width=max(x) - min(x),
            depth=max(z) - min(z),
            id=target,
            height=feature["properties"].get("height_m", 0),
            floors=feature["properties"].get("floors"),
        )
        frame["courtyards"] = [] if point_model else [local(hole.coords) for hole in footprint.interiors]
        if not point_model and footprint.interiors:
            frame["interior_rings"] = [local(hole.coords) for hole in footprint.interiors]
        frame["anchors"] = {name: local([coords])[0] for name, coords in spec.get("anchors", {}).items()}
        if "params" in spec:
            frame["params"] = spec["params"]
        if spec.get("mapped_paths"):
            frame["mapped_paths"] = {}
            for name, feature_id in spec["mapped_paths"].items():
                path = features.get(feature_id)
                if (
                    not path
                    or path["geometry"]["type"] != "LineString"
                    or path["properties"].get("kind") != "path"
                    or not footprint.buffer(0.00008).covers(shape(path["geometry"]))
                ):
                    raise ValueError(f"Mapped building access path does not match {target}: {feature_id}")
                path["properties"]["architecture_target"] = target
                frame["mapped_paths"][name] = local(path["geometry"]["coordinates"])
        if deck_axis := feature["properties"].get("deck_axis"):
            frame["line"] = local(deck_axis)
            frame["deck_lift_m"] = feature["properties"].get("deck_lift_m", 0)
            frame["carriageway_width_m"] = feature["properties"]["carriageway_width_m"]
        if spec["recipe"] in DECK_RECIPES:
            def geographic(point):
                return [lon + point[0] / metres_lon, lat - point[1] / METRES_PER_DEGREE_LAT]

            FIT_DECK(frame, feature, geography["features"], local, geographic)
        frame["part_rings"], frame["part_attributes"] = {}, {}
        for name, way_id in spec.get("osm_building_parts", {}).items():
            if osm is None:
                osm = area_document(context)
            nodes, ways, _ = osm
            way = ways.get(str(way_id))
            if way is None or _tags(way).get("building:part", "no") == "no":
                raise ValueError(f"Missing OSM building part {way_id} for {target}.")
            coords = _coordinates(way, nodes)
            if len(coords) < 4 or coords[0] != coords[-1]:
                raise ValueError(f"Expected a closed ring for OSM building part {way_id}.")
            part = Polygon(coords)
            overlap = spec.get("osm_part_minimum_overlap", 0.9)
            if (
                not 0.8 <= overlap <= 1
                or not part.is_valid
                or part.area == 0
                or part.intersection(footprint).area < overlap * part.area
            ):
                raise ValueError(f"OSM building part {way_id} does not match {target}.")
            frame["part_rings"][name] = local(coords)
            frame["part_attributes"][name] = _tags(way)
        centerline = spec.get("centerline")
        if centerline:
            line = features.get(centerline)
            if not line or line["geometry"]["type"] != "LineString":
                raise ValueError(f"Missing deck alignment for {target}.")
            frame["line"] = local(line["geometry"]["coordinates"])
        if access := spec.get("roof_access"):
            for ramp in [access, *access.get("other_ramps", [])]:
                drive = features.get(ramp["feature"])
                if not drive or drive["geometry"]["type"] != "LineString":
                    raise ValueError(f"Missing roof access line for {target}.")
                descending = ramp.get("descending", False)
                endpoint = drive["geometry"]["coordinates"][0 if descending else -1]
                if footprint.distance(Point(endpoint)) > 0.00001:
                    raise ValueError(f"Roof access does not meet {target}.")
                attrs = dict(target=target, origin=[lon, lat], height_m=access["height_m"])
                drive["properties"]["roof_access"] = dict(attrs, descending=True) if descending else attrs
            frame["roof_aisles"] = []
            for aisle_id in access.get("aisles", []):
                aisle = features.get(aisle_id)
                if (
                    not aisle
                    or aisle["geometry"]["type"] != "LineString"
                    or not footprint.buffer(1e-7).covers(shape(aisle["geometry"]))
                ):
                    raise ValueError(f"Roof parking aisle outside {target}: {aisle_id}")
                aisle["properties"]["roof_access"] = dict(attrs, level=True)
                frame["roof_aisles"].append(local(aisle["geometry"]["coordinates"]))
        if spec["recipe"] not in recipes:
            raise ValueError(f"Unknown recipe {spec['recipe']!r} for {target}. Choose from {sorted(recipes)}")

        # Cache only the pure recipe. Path/deck edits run in catalogue order even on hits.
        recipe = recipes[spec["recipe"]]
        result.append(
            dict(
                target=target,
                origin=[round(lon, 10), round(lat, 10)],
                name=spec.get("name") or feature["properties"].get("name"),
                parts=None,
                evidence=spec["evidence"],
                sources=spec["sources"],
            )
        )
        workers.put(result[-1], recipe, [spec, feature, frame], draw, recipe, frame)
        if anchor := spec.get("ground_anchor"):
            result[-1]["ground_anchor"] = dict(
                location=anchor["location"], offset_m=_number(anchor["offset_m"])
            )
    return result
