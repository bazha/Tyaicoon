# SPDX-License-Identifier: GPL-3.0-or-later
"""Compile original, flat colour illustrations onto reviewed exterior wall runs.

Coordinates are local east/up/south metres. Each drawing uses a 100 × 100 sheet
seen from the pavement, with its top left at the origin. No image is shipped.
"""
from collections import defaultdict
import json
from math import hypot, atan2
from pathlib import Path

from shapely import constrained_delaunay_triangles
from shapely.geometry import Polygon, box
from shapely.geometry.polygon import orient

from .scene_tiles import Frame


def _load(path):
    return json.loads(Path(path).read_bytes())


def compile_wall(feature, item, origin):
    geometry = feature["geometry"]
    if geometry["type"] != "Polygon" or feature["id"] != item["target"]:
        raise ValueError("A wall needs its reviewed host")
    frame = Frame(origin)
    ring = geometry["coordinates"][0]
    start, count = item["edge"], item["count"]
    anchors = ring[start:start + count + 1]
    if count < 1 or anchors != item["anchors"]:
        raise ValueError("Wall moved or changed direction")
    outline = Polygon([frame.project(*point) for point in ring])
    if not outline.is_valid:
        raise ValueError("Unsupported exterior")
    if outline.exterior.is_ccw:
        anchors = anchors[::-1]
    points = [frame.project(*p) for p in anchors]
    lengths = [hypot(b[0]-a[0], b[1]-a[1]) for a,b in zip(points,points[1:])]
    width = sum(lengths)
    low = item["sill_m"]
    height = feature["properties"]["height_m"]
    high = height * item["top_fraction"]
    if width < 6 or min(lengths) < 1 or low < .25 or high <= low+4 or high > height:
        raise ValueError("Painted extent outside wall")
    ox, oz = (points[0][0]+points[-1][0])/2, (points[0][1]+points[-1][1])/2
    parts = defaultdict(lambda: ([], []))
    pos = 0
    for a,b,length in zip(points,points[1:],lengths):
        dx,dz = (b[0]-a[0])/length,(b[1]-a[1])/length
        # The path goes screen right as seen from outside.
        nx,nz = -dz,dx
        stop = pos + 100*length/width
        clip = box(max(pos, .7),0,min(stop,99.3),100)
        for colour,layer,coords in item["drawing"]:
            polygon = Polygon(coords)
            if not polygon.is_valid or not 0 <= layer <= 10:
                raise ValueError(f"Bad paint shape on {item['target']} {coords}")
            surface = polygon.intersection(clip)
            if surface.area < .0001:
                continue
            vertices, faces = parts[colour]
            offset = .055 + .012 * layer
            for tri in constrained_delaunay_triangles(surface).geoms:
                face = []
                for x,y in list(orient(tri,sign=-1).exterior.coords)[:3]:
                    u = (x-pos)*width/100
                    face.append(len(vertices))
                    vertices.append([round(a[0]+dx*u+nx*offset-ox,4),round(high-(high-low)*y/100,4),
                                     round(a[1]+dz*u+nz*offset-oz,4)])
                faces.append(face)
        pos = stop
    if not parts:
        raise ValueError("Empty painting")
    art = dict(origin=list(frame.unproject(ox,oz)),
               parts=[dict(kind="mesh",color=c,vertices=v,faces=f) for c,(v,f) in parts.items()])
    view = dict(center=art["origin"], y=(low+high)/2, azimuth=atan2(points[0][1]-points[-1][1],points[-1][0]-points[0][0]),
                width=round(width,2), height=round(high-low,2))
    return art, view


def apply(scene, config_path):
    profile = _load(config_path)
    rows = {r["target"]:r for r in profile["works"]}
    models = {m["target"] for m in scene.get("architecture",[])}
    views = {}
    for f in scene["buildings"]["features"]:
        key = f["id"]
        if key not in rows:
            continue
        row = rows[key]
        props = f["properties"]
        if key in models or not props.get("fabric") or not row.get("sources"):
            raise ValueError(f"Recheck the host and evidence for {key}")
        art, views[key] = compile_wall(f,row,profile["origin"])
        props["wall_art"] = art
        props["fabric"].pop("door", None)      # the painting stays free of the door that was turned to the road
        props["wall_art_record"] = {k:row[k] for k in ("name","artist","sources","evidence","year")}
    return views
