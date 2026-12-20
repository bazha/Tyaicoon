# Read a Tyaicoon scene

[Home](../README.md) · [Build guide](BUILD.md) · [Package and deploy](DEPLOY.md)

## Start with the manifest

Read the integer `version` from `scene.json` before reading any features. Version 1 stores district features together. Version 3 groups them into square tiles. A consumer should reject unfamiliar versions explicitly.

| Path relative to a district | Purpose |
| --- | --- |
| `scene.json` | District metadata, features and references to optional companion files |
| `sources.json` | Source descriptions, hashes of direct inputs and the SHA-256 of the scene |
| `stages.json` | Local build diagnostics including code dependencies, timings and cache hits |
| `preview.svg` | Optional drawing that illustrates footprints and approximate roof families |
| `traffic-network-*.json` | Directed lanes, movements, crossings, controllers and platform bindings |
| `transit-*.json` | Scheduled trips, route geometry, calls, block ordinals and unmatched stops |

Read companion paths relative to their manifest. When distributing output, keep the full set of referenced files with the source credits. You can omit local diagnostics. The CLI accepts trusted local profiles. Check paths, source rights and file sizes before importing an unfamiliar dataset.

## District features

The bounding box uses west, south, east, north. GeoJSON positions use longitude, latitude. Building heights and terrain are metres. The local model frame uses **x east, y up, z south**. A building may extend beyond the district boundary.

- `buildings.features` contains footprints, stable feature IDs and height evidence. A fabric record describes an ordinary building's family and roof, the `rule` and `evidence` behind the family, and optionally its `form`, `variant`, `label`, `wall_color` and `facts`. `facts` holds the [building facts](BUILD.md#building-facts) a city supplied and the rules used, each as `{value, status, source}` under `year_built`, `wall`, `finish`, `renovated`, `renovated_year` or `floors`. `year_built` and `year_source` appear when the map or a facts file gives a construction year, and `year_built_status` when a facts file does. The build stores `metrics.buildings.fabric_facts` and `fabric_fact_records` only with a facts file (`building_facts_file`), `fabric_reviewed_skipped` only when a profile's [reviewed contexts](BUILD.md#guard-reviewed-places) refused a rule and `fabric_reference` only with a `fabric_reference_file`. Older scenes without these keys remain valid.
- `architecture` contains optional models. Join each `target` to a feature ID. Translate the model's local parts using its geographic `origin`.
- `geography.features` includes roads, paths, crossings, platforms and water. Select by `properties.kind`.
- Optional `hydrography.features` stores surfaces, channels, routes and piers in WGS84. A district or tiled scene can be inspected with `./city water`. See the [water guide](WATER.md) for evidence, geometry and seasonal behaviour.
- `vegetation` and `land_cover` separate individual trees from surface polygons.
- `terrain` stores a row-major elevation grid. `experience` records a suggested starting view and limits. `clock` is optional.
- `geometry` is optional: viewer geometry settings copied from the configuration (`roof_detail`, `roof_tolerance_m`; see [the geometry audit](GEOMETRY-AUDIT.md#what-the-generator-does-about-it); [refine](REFINE.md#carry-the-viewer-geometry-settings) can set it on an existing atlas).
- `bench` is optional and not written by the build. Its `stops` list names the views that `?perf=report`, `?bench=1` and `game/scripts/bench.mjs` fly on a tiled scene (`name`, `lon`, `lat`, `distance_m`, `heading_deg`, `tilt_deg`, optional `hour`, the fields of `experience.home`). Without it a tiled scene gets a route derived from its home view. See [Bench stops](../game/README.md#bench-stops-on-a-tiled-scene).

Read the status together with the method and source. **Observed** means a source recorded the attribute. **Derived** means it was calculated from evidence. **Estimated** marks an inference or uncertain measurement. **Synthetic** marks an invented input or fallback. A synthetic example uses OSM-style identifiers to exercise the parser. Its IDs do not refer to real mapped objects.

## Load a tile

After running `./city build harbor --tiles`, try this from the checkout.

```python
import json
from pathlib import Path

folder = Path("generated/harbor-tiles")
manifest = json.loads((folder / "scene.json").read_text())
assert manifest["version"] == 3 and manifest["kind"] == "city-tiles"
for tile in manifest["tiles"]:
    geometry = json.loads((folder / tile["file"]).read_text())
    details = json.loads((folder / tile["props"]).read_text())
    for building in geometry["buildings"]:
        extra = details.get("buildings", {}).get(building["id"], {})
        print(tile["column"], tile["row"], building["id"], extra)
```

Tile indices increase east and south from the manifest's `origin`. Read `tile_size_m` from the manifest. The default is 500 m. The examples use 125 m. An object's owner tile can contain geometry crossing its borders. Nearby roads may also be copied as context. Count owned records when calculating totals.

For a lossless join of the supported feature collections, use `harness.scene_tiles.reassemble(folder)`. It returns the manifest, collections indexed by feature ID, and architecture indexed by target. Geometry and descriptive records can contain nested attributes, so a shallow dictionary update is insufficient.

The collection check covers `buildings`, `geography`, `vegetation`, `land_cover`, `street_lighting`, `outdoor_advertising` and `business_signs`. Check other layers such as fountains separately in your application.

`./city verify harbor-tiles` checks referenced tile and sidecar hashes. Adding `--against harbor` also compares the reconstructed feature collections and architecture with the original scene. This check covers the feature split. It does not certify external measurements, legal rights, rendering quality or byte equality of the two scene formats.

### Profiled rivers and short road seams

A surface can supply `properties.level.profile` as ordered WGS 84 [longitude, latitude, absolute elevation in metres] points in the terrain datum. The nearest centreline segment sets the cross-section, with linear interpolation along it. Use a single reach per polygon and keep successive bends separated. Check both ends against adjacent water and sample the actual deck edges above the rendered mesh. Existing planes and terrain-relative surfaces still work.

To retain a reviewed short road across a district clip, list its OSM way ID as a string in `atlas_join.whole_road_ways` and the exported feature in `atlas_join.replace_geography` on the owner. The way must intersect the district. Verify revision, access, endpoints and adjacent road ownership before applying this to a seam. Bridge spans have a separate `whole_bridge_ways` list.
