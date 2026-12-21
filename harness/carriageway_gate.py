# SPDX-License-Identifier: GPL-3.0-or-later
"""Carriageway gate: every lane and transit route inside a detailed leaf runs on a drawn carriageway.

Where a detailed leaf is loaded the game draws the leaf's ground over its districts and a margin beyond them
(margin_streets.MARGIN_M) and hides the base layer there, base roads included. In that region a vehicle is on a road
only if the leaf draws one: a district street, a context street of a neighbour, a margin street or a bridge deck.
This gate measures, per leaf, the metres of traffic-network lanes and transit shapes inside that region that lie
farther than the carriageway's half width plus TOLERANCE_M from any drawn road, and fails above LIMIT_M in any leaf.

    ./city municipal carriageway-gate generated/<bundle>/city-tiles [--transit generated/<bundle>/city-transit-match]
        [--baseline configs/city-carriageway-baseline.json] [--write-baseline <path>]

Baseline: the committed list of leaves known to be over the limit (configs/<city>-carriageway-baseline.json). A leaf in
it fails only when it gets worse than its recorded metres by more than BASELINE_MARGIN_M; a leaf not in it fails over
LIMIT_M, so every new district must be clean. The baseline shrinks only by an explicit --write-baseline; the report
always lists the baselined leaves still open.
"""

import json
from collections import defaultdict
from pathlib import Path

from shapely import STRtree, difference, union_all
from shapely.geometry import LineString, box, shape
from shapely.ops import transform

from .margin_streets import MARGIN_M

TOLERANCE_M = 2.0  # a lane centre may sit this far beyond the drawn half width (lane offsets, curves)
LIMIT_M = 25.0  # metres of uncovered lane or route allowed per leaf before the gate fails
BASELINE_MARGIN_M = (
    10.0  # a baselined leaf fails only when it is worse than its recorded metres by more than this
)
ROAD_KINDS = {"road", "bridge"}
DEFAULT_WIDTH = {
    "motorway": 14,
    "trunk": 14,
    "primary": 12,
    "secondary": 10,
    "tertiary": 8,
    "residential": 6,
    "unclassified": 6,
    "living_street": 5,
    "service": 4,
    "busway": 4,
}


def _width(props):
    for key in ("width", "carriageway_width_m"):
        value = props.get(key)
        if isinstance(value, (int, float)) and value > 0:
            return float(value)
    return float(DEFAULT_WIDTH.get(props.get("highway"), 6))


def carriageway_gate(bundle, transit=None, limit=LIMIT_M, baseline=None):
    from .scene_tiles import Frame

    bundle = Path(bundle)
    manifest = json.loads((bundle / "scene.json").read_text())
    frame = Frame(manifest["origin"], manifest.get("tile_size_m", 500))
    project = lambda x, y, z=None: frame.project(x, y)  # noqa: E731
    lattices = [frame.metric(l["bbox"]) for l in (manifest.get("terrain") or {}).get("lattices", [])]
    drawn = union_all([box(*r) for r in lattices]).buffer(MARGIN_M, join_style="mitre") if lattices else None
    # Lines that must be on a road: lane centre lines and transit shapes, metric.
    lines = []
    if network := manifest.get("trafficNetwork"):
        data = json.loads((bundle / network["file"]).read_text())
        for lane in data.get("lanes", []):
            if lane.get("tunnel") or len(lane.get("coordinates", [])) < 2:
                continue
            lines.append(("lane", lane["id"], transform(project, LineString(lane["coordinates"]))))
    if transit:
        path = next(Path(transit).glob("transit-match-*.json"), None)
        if path:
            for sid, row in json.loads(path.read_text()).get("shapes", {}).items():
                coords = [(p[0], p[1]) for p in row.get("geometry", [])]
                if len(coords) >= 2:
                    lines.append(("transit", sid, transform(project, LineString(coords))))
    tree = STRtree([line for _, _, line in lines]) if lines else None
    # Drawn carriageways of the whole bundle: a road owned by one leaf is drawn across its neighbour's square too.
    from .tile_packs import Reader

    surfaces, reader = [], Reader(bundle)
    for entry in manifest["tiles"]:
        tile = reader.json(entry)
        props = (
            reader.json(entry, "props").get("geography", {})
            if entry.get("props")
            else {}
        )
        for feature in tile.get("geography", []):
            p = dict(
                (props.get(feature["id"]) or {}).get("properties") or {}, **feature.get("properties", {})
            )
            if p.get("kind") not in ROAD_KINDS or not feature.get("geometry"):
                continue
            geometry = transform(project, shape(feature["geometry"]))
            surfaces.append(
                geometry.buffer(TOLERANCE_M)
                if geometry.geom_type in {"Polygon", "MultiPolygon"}
                else geometry.buffer(_width(p) / 2 + TOLERANCE_M, cap_style="flat")
            )
    road_tree = STRtree(surfaces) if surfaces else None
    report, failing = {}, []
    for entry in manifest["tiles"]:
        key = f"{entry['column']},{entry['row']}"
        square = box(*frame.square(entry["column"], entry["row"]))
        region = square.intersection(drawn) if drawn is not None else square
        if region.is_empty or tree is None:
            continue
        hits = tree.query(region, predicate="intersects")
        if not len(hits):
            continue
        near = road_tree.query(region, predicate="intersects") if road_tree is not None else []
        road = union_all([surfaces[int(i)] for i in near]) if len(near) else None
        uncovered = defaultdict(list)
        worst = []
        for i in hits:
            kind, ident, line = lines[int(i)]
            inside = line.intersection(region)
            if inside.is_empty:
                continue
            # Flat road ends can meet exactly on a route vertex. Floating point
            # overlay can then report an entire covered line as outside. Snap
            # the overlay to one micrometre in the local metre frame only.
            missing = difference(inside, road, grid_size=1e-6) if road is not None else inside
            if missing.length > 0.5:
                uncovered[kind].append(missing)
                worst.append((round(missing.length, 1), kind, ident))
        # Metres of street, not of routes: routes sharing a street count once (a 1 m grid merges parallel lanes).
        unique = lambda pieces: (
            union_all([g.buffer(1.0, cap_style="flat") for g in pieces]).area / 2.0 if pieces else 0.0
        )  # noqa: E731
        total = unique(uncovered["lane"] + uncovered["transit"])
        if total > 0.5:
            where = union_all(uncovered["lane"] + uncovered["transit"]).centroid
            report[key] = dict(
                uncovered_m=round(total, 1),
                lanes_m=round(unique(uncovered["lane"]), 1),
                transit_m=round(unique(uncovered["transit"]), 1),
                routes=len(worst),
                at=[round(v, 5) for v in frame.unproject(where.x, where.y)],
                worst=sorted(worst, reverse=True)[:5],
            )
            known = (baseline or {}).get("leaves", {}).get(key)
            if known is not None:
                if total > known + (baseline or {}).get("margin_m", BASELINE_MARGIN_M):
                    failing.append(key)
            elif total > limit:
                failing.append(key)
    known = (baseline or {}).get("leaves", {})
    return dict(
        limit_m=limit,
        tolerance_m=TOLERANCE_M,
        margin_m=MARGIN_M,
        leaves_checked=len(manifest["tiles"]),
        leaves_with_gaps=len(report),
        failing=sorted(failing),
        baselined_open=sorted(
            (k for k in known if report.get(k, {}).get("uncovered_m", 0) > limit),
            key=lambda k: -report[k]["uncovered_m"],
        ),
        baselined_closed=sorted(k for k in known if report.get(k, {}).get("uncovered_m", 0) <= limit),
        leaves=dict(sorted(report.items(), key=lambda kv: -kv[1]["uncovered_m"])),
    )


def command(args):
    baseline = json.loads(Path(args.baseline).read_text()) if getattr(args, "baseline", None) else None
    result = carriageway_gate(args.bundle, args.transit, args.limit, baseline)
    if args.out:
        Path(args.out).write_text(json.dumps(result, indent=1, ensure_ascii=False) + "\n")
    if getattr(args, "write_baseline", None):
        over = {
            k: row["uncovered_m"]
            for k, row in result["leaves"].items()
            if row["uncovered_m"] > result["limit_m"]
        }
        Path(args.write_baseline).write_text(
            json.dumps(
                dict(
                    version=1,
                    margin_m=BASELINE_MARGIN_M,
                    limit_m=result["limit_m"],
                    about="Leaves known to carry more than limit_m of lanes or transit routes off every drawn carriageway "
                    "(harness/carriageway_gate.py). Shrinks only by an explicit --write-baseline; the district queue "
                    "lists them as re-work.",
                    leaves=dict(sorted(over.items(), key=lambda kv: -kv[1])),
                ),
                indent=1,
            )
            + "\n"
        )
    print(
        f"carriageway gate: {result['leaves_checked']} leaves, {result['leaves_with_gaps']} with uncovered lanes or "
        f"routes, {len(result['failing'])} failing"
        + (
            f"; baseline: {len(result['baselined_open'])} still open, "
            f"{len(result['baselined_closed'])} closed"
            if baseline
            else f" over {result['limit_m']:g} m"
        )
    )
    if baseline and result["baselined_open"]:
        print(
            "  baselined, still open: "
            + ", ".join(f"{k} {result['leaves'][k]['uncovered_m']} m" for k in result["baselined_open"])
        )
    for key in result["failing"]:
        row = result["leaves"][key]
        print(
            f"  FAILING {key}: {row['uncovered_m']} m (baseline {(baseline or {}).get('leaves', {}).get(key)})"
        )
    for key, row in list(result["leaves"].items())[:40]:
        print(
            f"  {key}: {row['uncovered_m']} m (lanes {row['lanes_m']}, transit {row['transit_m']}) {row['worst'][:2]}"
        )
    return 1 if result["failing"] else 0
