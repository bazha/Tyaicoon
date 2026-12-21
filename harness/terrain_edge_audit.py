# SPDX-License-Identifier: GPL-3.0-or-later
"""Audit the viewer's terrain transition along exposed tile-ground edges."""

import argparse
import json
import math
from pathlib import Path

import numpy as np
from scipy.ndimage import distance_transform_cdt
from shapely import union_all
from shapely.geometry import box

from .base_layer import undelta_rows
from .context import write_json
from .scene_tiles import Frame
from .terrain_audit import sample_base, sample_tile
from .tile_packs import Reader

MASK_STEP = 20
SOURCE_BLEND_M = 80
SINK = 0.4
OFFSET = 0.03


def coverage_masks(manifest, base, frame):
    """Reproduce the viewer's original red mask and its tile-union boundary taper."""
    rect = base["rect"]
    width = math.ceil((rect[2] - rect[0]) / MASK_STEP)
    height = math.ceil((rect[3] - rect[1]) / MASK_STEP)
    surveyed = np.zeros((height, width), dtype=np.uint8)
    for lattice in manifest["terrain"]["lattices"]:
        x0, z0, x1, z1 = frame.metric(lattice["bbox"])
        i0 = max(0, math.ceil((x0 - rect[0]) / MASK_STEP))
        i1 = min(width, math.floor((x1 - rect[0]) / MASK_STEP))
        j0 = max(0, math.ceil((z0 - rect[1]) / MASK_STEP))
        j1 = min(height, math.floor((z1 - rect[1]) / MASK_STEP))
        surveyed[j0:j1, i0:i1] = 255
    original = surveyed.copy()
    for lattice in manifest["terrain"]["lattices"]:
        x0, z0, x1, z1 = frame.metric(lattice["bbox"])
        i0 = max(0, math.floor((x0 - SOURCE_BLEND_M - rect[0]) / MASK_STEP))
        i1 = min(width, math.ceil((x1 + SOURCE_BLEND_M - rect[0]) / MASK_STEP))
        j0 = max(0, math.floor((z0 - SOURCE_BLEND_M - rect[1]) / MASK_STEP))
        j1 = min(height, math.ceil((z1 + SOURCE_BLEND_M - rect[1]) / MASK_STEP))
        x = rect[0] + (np.arange(i0, i1) + 0.5) * MASK_STEP
        z = rect[1] + (np.arange(j0, j1) + 0.5) * MASK_STEP
        dx = np.maximum(0, np.maximum(x0 - x, x - x1))
        dz = np.maximum(0, np.maximum(z0 - z, z - z1))
        distance = np.hypot(dx[None, :], dz[:, None])
        t = np.maximum(0, 1 - distance / SOURCE_BLEND_M)
        expanded = np.floor(255 * t * t * (3 - 2 * t) + 0.5).astype(np.uint8)
        original[j0:j1, i0:i1] = np.maximum(original[j0:j1, i0:i1], expanded)
    occupied = np.zeros((height, width), dtype=bool)
    for x0, z0, x1, z1 in base["tile_ground"].values():
        i0 = max(0, math.ceil((x0 - rect[0]) / MASK_STEP - 0.5))
        i1 = min(width, math.ceil((x1 - rect[0]) / MASK_STEP - 0.5))
        j0 = max(0, math.ceil((z0 - rect[1]) / MASK_STEP - 0.5))
        j1 = min(height, math.ceil((z1 - rect[1]) / MASK_STEP - 0.5))
        occupied[j0:j1, i0:i1] = True
    distance = distance_transform_cdt(occupied, metric="taxicab")
    t = np.clip((distance - 2) / 4, 0, 1)
    adjusted = np.floor(original.astype(float) * t * t * (3 - 2 * t) + 0.5).astype(np.uint8)
    return original, adjusted


def sample_mask(mask, rect, x, z):
    """Sample the linear-filtered texture at a world position, as the viewer does."""
    height, width = mask.shape
    u = (x - rect[0]) / (rect[2] - rect[0]) * width - 0.5
    v = (z - rect[1]) / (rect[3] - rect[1]) * height - 0.5
    i, j = math.floor(u), math.floor(v)
    if i < 0 or j < 0 or i + 1 >= width or j + 1 >= height:
        return 1.0
    a, b = u - i, v - j
    return (
        (1 - b) * ((1 - a) * int(mask[j, i]) + a * int(mask[j, i + 1]))
        + b * ((1 - a) * int(mask[j + 1, i]) + a * int(mask[j + 1, i + 1]))
    ) / 255


def exposed_samples(key, bounds, all_bounds, spacing):
    """Yield the sampled sides not covered immediately outside by another tile."""
    x0, z0, x1, z1 = bounds
    sides = [
        ("x", x0, z0, z1, -0.01, 0),
        ("x", x1, z0, z1, 0.01, 0),
        ("z", z0, x0, x1, 0, -0.01),
        ("z", z1, x0, x1, 0, 0.01),
    ]
    for axis, edge, start, end, dx, dz in sides:
        for coordinate in np.linspace(start + 0.001, end - 0.001, math.ceil((end - start) / spacing) + 1):
            x, z = (edge, coordinate) if axis == "x" else (coordinate, edge)
            if any(
                a - 1e-8 <= x + dx <= c + 1e-8 and b - 1e-8 <= z + dz <= d + 1e-8
                for other, (a, b, c, d) in all_bounds.items()
                if other != key
            ):
                continue
            yield x, z


def audit(bundle, spacing=20):
    bundle = Path(bundle)
    manifest = json.loads((bundle / "scene.json").read_text())
    base = json.loads((bundle / manifest["base"]["file"]).read_text())
    frame = Frame(manifest["origin"])
    original, adjusted = coverage_masks(manifest, base, frame)
    terrain = base["terrain"]
    values = np.asarray(undelta_rows(terrain["heights"], terrain["columns"]), dtype=float)
    values = values.reshape(terrain["rows"], terrain["columns"]) / 10 + terrain["datum_m"]
    entries = {(entry["column"], entry["row"]): entry for entry in manifest["tiles"]}
    bounds = base["tile_ground"]
    samples, patch_samples, patches = [], [], []
    reader = Reader(bundle)
    for key, rect in bounds.items():
        column, row = map(int, key.split(","))
        tile = reader.json(entries[(column, row)])
        patch = tile.get("terrain_detail_height")
        if patch:
            patches.append((key, box(*frame.metric(patch["bbox"])).intersection(box(*rect))))
        for x, z in exposed_samples(key, rect, bounds, spacing):
            old = sample_mask(original, base["rect"], x, z)
            new = sample_mask(adjusted, base["rect"], x, z)
            lon, lat = frame.unproject(x, z)
            detail = sample_tile((tile["terrain"], patch), lon, lat, frame)
            background = sample_base(terrain, values, base["rect"], x, z)
            if background is None:
                continue
            delta = detail - (background - SINK)
            sample = (
                abs(old * delta + OFFSET * (1 - old)),
                abs(new * delta + OFFSET * (1 - new)),
                old,
                new,
                x,
                z,
                delta,
            )
            samples.append(sample)
            if (
                patch
                and patch["bbox"][0] < lon < patch["bbox"][2]
                and patch["bbox"][1] < lat < patch["bbox"][3]
            ):
                patch_samples.append(sample)
    boundary = union_all([box(*rect) for rect in bounds.values()]).boundary
    intersections = [
        (key, geometry.intersection(boundary).length)
        for key, geometry in patches
        if geometry.intersects(boundary)
    ]
    before = np.asarray([sample[0] for sample in samples])
    after = np.asarray([sample[1] for sample in samples])
    return dict(
        samples=len(samples),
        before_max_m=float(before.max()),
        before_p95_m=float(np.percentile(before, 95)),
        after_max_m=float(after.max()),
        after_p95_m=float(np.percentile(after, 95)),
        patch_tile_count=len(patches),
        patch_boundary_intersections=intersections,
        patch_samples=len(patch_samples),
        patch_before_max_m=max((sample[0] for sample in patch_samples), default=None),
        patch_after_max_m=max((sample[1] for sample in patch_samples), default=None),
        worst_before=max(samples),
        note="GPU uses +0.03 m offset and discards fragments where R < 0.001; CPU uses the same weighted height.",
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bundle", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--spacing", type=float, default=20)
    args = parser.parse_args()
    if args.spacing <= 0:
        parser.error("--spacing must be positive")
    result = audit(args.bundle, args.spacing)
    if args.output:
        write_json(args.output, result)
    print(json.dumps(result, indent=2))
    if result["after_max_m"] > OFFSET + 0.01:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
