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

- `buildings.features` contains footprints, stable feature IDs and height evidence. A fabric record describes an ordinary building's family and roof, the `rule` and `evidence` behind the family, and optionally its `form`, `variant`, `label`, `wall_color` (a variant's palette colour), `roof_finish`, `chimney` (`false`) and `storey_m` (only when the city's [defaults](BUILD.md#city-defaults) declare them; they and `wall_color` are in the tile's render file), `basis` (`finish` or `structure`, what a supplied exterior fact stood on), `use` (`{value, basis: "supplied"}`, only when a host supplied the use the rules read; the mapped use is recomputed from the map) and `facts`. `facts` holds the [building facts](BUILD.md#building-facts) a city supplied and the rules used, each as `{value, status, source}` under `year_built`, `wall`, `finish`, `renovated`, `renovated_year` or `floors` (a `floors` entry that disagrees with the scene's storeys adds `conflict`, `{scene, basis}`; a `finish` no rule takes adds `unread: true`). `year_built` and `year_source` appear when the map or a facts file gives a construction year, and `year_built_status` when a facts file does. The build stores `metrics.buildings.fabric_facts`, `fabric_basis`, `fabric_unread_finish` and `fabric_fact_records` (with `rejected`, `rejected_by`, `rejected_by_basis`, `parts` and `rejected_records` when a [record was rejected](BUILD.md#check-the-records)) only with a facts file (`building_facts_file`), `fabric_reviewed_skipped` only when a profile's [reviewed contexts](BUILD.md#guard-reviewed-places) refused a rule and `fabric_reference` only with a `fabric_reference_file` (a district build adds `partial` and `min_not_checked`). Older scenes without these keys remain valid.
- `architecture` contains optional models. Join each `target` to a feature ID. Translate the model's local parts using its geographic `origin`.
- `geography.features` includes roads, paths, crossings, platforms and water. Select by `properties.kind`.
- Optional `hydrography.features` stores surfaces, channels, routes and piers in WGS84. A district or tiled scene can be inspected with `./city water`. See the [water guide](WATER.md) for evidence, geometry and seasonal behaviour.
- `vegetation` and `land_cover` separate individual trees from surface polygons.
- `terrain` stores a row-major elevation grid. `experience` records a suggested starting view and limits. Its optional [`seasons` calendar](BUILD.md#time-and-transport) gives the four annual start dates in both scene versions. `clock` is optional.
- `airfield_lights` is optional (areas with an `airfield` block): runway, taxiway and approach lights and PAPI units as compact rows, not features. The layer is `{version, columns, kinds, colours, statuses, rows}`; its summary (counts by kind and status, the PAPI rows, what was dropped) is in `metrics.airfield_lights`. A row is `[id, lon, lat, kind, bearing, fwd, back, angle, status, angleStatus]`. `kind` indexes `kinds` (`rwe` runway edge, `rwc` runway centre line, `rwt` threshold and runway end, `tdz` touchdown zone, `txe` taxiway edge, `txc` taxiway centre line, `als` approach lights, `papi`). `bearing` is the true bearing of the light's axis in degrees. `fwd` is the colour an observer on the +axis side sees (ahead of the light along `bearing`) and `back` the colour from the -axis side, each an index into `colours` (`none` means not visible from that side). A runway light's axis runs along the runway from the way's first node to its last, so the colour for a pilot landing toward the last node is `back`; a PAPI unit's axis is the direction of a landing aircraft and only `back` shows. `angle` is a PAPI unit's transition angle in degrees (a pilot higher than this sees white, lower sees red), else `null`. `status` indexes `statuses`: `Observed` for a mapped `aeroway=navigationaid` position, `Estimated` for a light placed by a rule; `angleStatus` is the status of the angle (`Observed` when tagged, `Derived` from the glide path of `airfield.papi_deg`), else `null`. See [Lights and PAPI](BUILD.md#lights-and-papi).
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

A tile's render file carries the light rows it owns as `airfield_lights[]`, the rows of the lights standing in its square (the manifest has the column legend, the colour table and the `count`; a tile entry's `counts.airfield_lights` appears only for a tile with lights). The rows of the far set are not in a tile (below). A row whose square has no tile is in the unplaced file, which the game does not read; the build clips lights to the area, whose squares all have tiles, so the manifest's `airfield_lights.unplaced` count is 0 and the build summary names any other case. The `statuses` legend (`Observed`, `Derived`, `Estimated`) is not rewritten for a synthetic source, so the status indexes of the rows keep three meanings. `harness.scene_tiles.reassemble_rows(folder)` joins them back into `{"airfield_lights": {id: row}}`, and `./city verify harbor-tiles --against harbor` compares them with the scene's rows as it does the feature collections. Scenes without the layer carry no trace of it: no manifest entry, no count, and no line in the manifest's layer index, so a bundle of an area without an airfield is byte-identical to one built before the layer existed. **The far set.** The game shows the leaf tiles as parent tiles beyond about 1.2 to 1.6 km, and parents carry no lights, so the lights that must be seen from far away (a PAPI is for a pilot 3 km out) are kept in `scene.json`, which is always loaded and needs no request: `airfield_lights.far` is a list of rows of the same columns, with `farBytes` and `farGzipBytes` (its size as JSON), and `farAirfields` ({rows, of, step, over} per airfield). It holds, per airfield, every PAPI unit, threshold and runway end row and approach light, every runway edge light, every 2nd centre line light and every 3rd taxiway edge light (the last of a row is always kept); the touchdown zone and taxiway centre line lights are in the tiles only. An airfield is the rows chained within 2.5 km of one another. At most 600 rows per airfield (`FAR_MAX_ROWS`): above that the steps of the thinned kinds grow (`step` in `farAirfields`, the build summary says so) and PAPI units and threshold rows are never thinned. The size therefore grows with the number of airfields, not districts or windows. The tiles carry exactly the other rows, so the far set and the tiles together are the full set and no light is in both; `count` is the full number and `reassemble_rows` joins the far set with the tiles. When windows are joined, rows of one kind within 1 m of each other are one fixture (windows that overlap give the same mapped node the same id, `<kind>-n<osm id>`, but rule lights of a window cut by its edge can differ): the one with an `Observed` position and then the lowest id stays (`dedupe_rows`).

The collection check covers `buildings`, `geography`, `vegetation`, `land_cover`, `street_lighting`, `outdoor_advertising` and `business_signs`. Check other layers such as fountains separately in your application.

`./city verify harbor-tiles` checks referenced tile and sidecar hashes. Adding `--against harbor` also compares the reconstructed feature collections and architecture with the original scene. This check covers the feature split. It does not certify external measurements, legal rights, rendering quality or byte equality of the two scene formats.

### Profiled rivers and short road seams

A surface can supply `properties.level.profile` as ordered WGS 84 [longitude, latitude, absolute elevation in metres] points in the terrain datum. The nearest centreline segment sets the cross-section, with linear interpolation along it. Use a single reach per polygon and keep successive bends separated. Check both ends against adjacent water and sample the actual deck edges above the rendered mesh. Existing planes and terrain-relative surfaces still work.

To retain a reviewed short road across a district clip, list its OSM way ID as a string in `atlas_join.whole_road_ways` and the exported feature in `atlas_join.replace_geography` on the owner. The way must intersect the district. Verify revision, access, endpoints and adjacent road ownership before applying this to a seam. Bridge spans have a separate `whole_bridge_ways` list.

## Optional boarding index

The JSON file referenced by `liveTransit.file` may include `platformStops`, a dictionary from point feature ID to a string key in the same timetable's `stops` dictionary. A producer can supply this for an existing tiled city without repacking its geometry. Each dated service owns its mapping. The link affects the service digest and dependent traffic assets. For example, `{"platformStops":{"pier-east":"east-1"}}` assigns the eastbound board to one point. An empty index means no confirmed links. Omission retains legacy matching. See [platform identity](LIVE_TRANSIT.md#platform-identity-and-clearance-checks) for selection and QA.
