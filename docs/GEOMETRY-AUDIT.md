# Geometry audit

The audit answers three questions about a built tile bundle: **where do the triangles go**, **how big are they on the screen**, and **how much of that is redundant**. It reads what the viewer's own tile worker returns (`computeTile` in `game/src/geometry.js`), so it measures the real output, indexed or not, without a browser.

```sh
./city qa --run triangles --scene generated/harbor-tiles all --simplify --markdown output/triangles.md
./city qa --run triangles --scene generated/city-tiles --center 25.28735,54.68582 --radius 1500 --simplify \
  --out output/triangles.json --markdown output/triangles.md --strict
./city qa --run triangles --url 'http://127.0.0.1:8000/?scene=...' --out output/frames.json --markdown output/frames.md
```

The code is `game/src/geometry-audit.js` (pure module, usable in Node and in the browser, with meshoptimizer injected) and `game/scripts/check-triangles.mjs`. Defaults for a host go in `game/quality.json` under `triangles` (`scene`, `center`, `radius`, `views`).

## Options

| Option | Meaning |
| --- | --- |
| `--scene` | Bundle directory or its `scene.json`. |
| `--center lon,lat --radius m` | Leaves whose bounding-box centre is within the radius. Default: the manifest's home view, 1500 m. |
| `--leaves "c,r;c,r"` or `all` | Chosen leaves, or every leaf. |
| `--views "name:distance_m,tilt_deg,heightPx[,fov];..."` | Review views. Default: `home-desktop` and `home-phone` (the manifest's home distance and tilt, 1800 px and 1278 px tall) and `street` (120 m, tilt 62, 1800 px). Field of view 42 degrees. |
| `--simplify` | Also measure what a simplifier could remove (see rung 3). `--simplify-views a,b` picks the views (default: the first two), `--simplify-pixels` the error in pixels (0.5). |
| `--sweep ["phone:1278;desktop:1800"]` | Distance sweep (see below). With no value, both default profiles; a name alone takes its default height. `--sweep-distances 300,600,...` sets the distances (default 300, 600, 900, 1500, 2500, 4000, 6000 m), `--sweep-tilt deg` the tilt (default the manifest's home tilt). Put it before another option, not before a positional `all`. |
| `--profile phone\|desktop` | Phone (default) builds lean tiles like `tile-budget.mjs`; desktop builds the full tile. |
| `--budget key=value ...` | Override thresholds (`DEFAULT_BUDGETS`). |
| `--strict` | Exit 1 when a budget is exceeded or a leaf cannot be built. |
| `--out`, `--markdown` | The full report with every leaf, and a human table. The summary is always printed as JSON on stdout. |
| `--workers N` | Worker threads (default up to 6). |

## The ladder

Each finding names the rung it belongs to. Work down the list: an earlier rung makes the later numbers smaller.

| Rung | What is checked | Metric | Remedy |
| --- | --- | --- | --- |
| 1. Index and weld | Vertices shared between triangles, with a `Uint16` or `Uint32` index. | `verticesPerTriangle` against `weldedVerticesPerTriangle`, `indexSavingBytes` | Weld bit-identical vertices (every attribute equal) and index them. |
| 2. Remove degenerates | Triangles of area under 1e-8 m2. | `degenerate`, `degenerateShare` | Drop them when the batch is built. |
| 3. Simplify within a screen-space error | Triangles left after attribute-preserving simplification with locked borders, per entry (building, feature), at 1 mm (lossless) and at half a pixel at a view. | `reducible.lossless`, `reducible.views[name]` | Simplify with locked borders, or use a coarser family by distance. |
| 4. LOD or impostors by projected size | Share of triangles under 1 px2 and 4 px2, median px2, at each view. Instanced trees and furniture estimated per level. | `views[name].shareUnder1px`, `instanced` | Choose the level by projected size: LOD, impostor or drop. |
| 5. Quantise attributes | Bytes per vertex of normals, colours, uvs and layers against compact types. | `bytesPerVertex`, `quantiseSavingBytes` | Octahedral or Int8 normals, Uint8 colours, half-float or Uint16 uvs, Uint8 layers. |
| 6. Budgets in CI | Thresholds per category and per leaf. | `DEFAULT_BUDGETS`, `--strict` | Fix, or record why the budget moved. |

## Metrics

Every category (roofs, walls, landmarks, ground, plazas, bridges and tunnels, `street:<kind>`, `street-deck:<kind>`, `geography:<kind>`, courts, `other:<material>`) and the total carry the same figures. A material the audit does not know is listed as `other:<material>` so gaps stay visible. Categories come from `categoryOf`.

- `triangles`, `vertices`, `bytes`, `bytesPerVertex` (attributes only), `verticesPerTriangle`, `indexed` (every geometry has an index).
- `uniqueVertices`: vertices that are bit-identical over all attributes, counted among those the triangles use. `indexSavingBytes` is what an index of the narrowest type would save. Welding on all attributes never moves a vertex: a hard edge with two normals stays two vertices.
- `degenerate`, `area` (m2), `areaHistogram` in decades of m2.
- `views[name]`: `shareUnder1px`, `shareUnder4px`, `medianPx2` and the histogram behind them.
- `reducible` (with `--simplify`): triangles left, saved and the share, at 1 mm and at each chosen view. The simplifier keeps normals (weight 1) and colours (0.5); uvs and layers are not preserved in the estimate, which is fair for planar roofs where they are affine in position. This is an estimate of redundancy, not a change to the scene.
- `leaf`: vertices and megabytes of every typed array the worker returns, as `tile-budget.mjs` counts them.

### Projected pixel area

`pixelsPerMetre = (heightPx / 2) / (tan(fov / 2) * distance)`. The pixel area of a triangle is `area_m2 * pxPerM^2 * mean |n . v|`, where `n` is the unit face normal (y up) and the mean runs over eight viewing headings so the figure does not depend on where the player turned. `v = (sin t cos h, -cos t, sin t sin h)`.

**Tilt convention.** `tilt` is the polar angle of the camera from straight up, the same as `experience.home.tilt_deg` and `camera-math.js` (`polar`): 0 looks straight down, 90 along the horizon, so the home view of 55 looks 35 degrees below the horizontal. It is not an angle below the horizon.

Limits: all content is at the look-at distance, so near content is bigger and far content smaller than reported. Sub-pixel shares at a home view are therefore underestimates for the far part of the frame. Occlusion and the frustum are ignored; frame mode counts what is drawn. The median comes from a quarter-decade histogram (within about 15 percent).

## Instanced content

Trees and street furniture are instances, not positions, so they are estimated from the table `INSTANCE_TRIANGLES` in `geometry-audit.js`:

| Thing | Triangles |
| --- | --- |
| Tree, near level (scaffold 650, sprays 427, stem 28) | 1105 |
| Tree, mid level (far sprays 155, stem 28) | 183 |
| Tree, impostor | 2 |
| Street furniture box (default), sign face, signal lens, stop vault or rib | 12, 2, 80, 100 |

`instanced.trees.triangles` is what the selection would cost if every tree were drawn at that level; it is an upper bound (a dead tree has no crown, a stump is a trunk). The near level is limited to the profile's detail radius (70 m by default, 45 m and 30 m on the lower phone profiles), so frame mode is the measure of what is really drawn.

## Frame mode

`--url` flies the viewer to each view with `perf=1`, waits, and walks the scene: every visible mesh in the camera's layers whose bounding sphere meets the frustum is added to a category with its triangle count (index or position count over three, times the instance count, honouring `drawRange`). Categories come from what the objects carry: building batches (`role` 1 is roofs, 0 walls), landmark batches, the groups named Street space, Vegetation and Base layer, and mesh names. Anything else becomes `other:<root>:<material>`. The report lists them beside `renderer.info.render` (triangles and calls of the last render call, shadow cascades included) and, separately, every visible shadow caster (each cascade draws the casters it sees, so this is an upper bound per cascade). `--budget frameTriangles=N frameCalls=N` with `--strict` turns it into a gate.

Frame mode was written from the viewer's debug hooks and has not yet been run against a live preview. Compare its category sum with `renderer.info` on the first run and fix the category rules for anything that lands in `other:`.

## Building forms and groups

A category total says that roofs waste triangles, not which roofs. Roofs and walls (the building fabric batches) are therefore also split into **groups**, and `landmarks` by material. Each category in the JSON report carries `groups: {dimension: {key: group}}`, biggest group first.

| Dimension | Categories | Key |
| --- | --- | --- |
| `form` | roofs, walls | The roof form of the building, `feature.properties.fabric.roof` (`hipped`, `gabled`, `flat`, `shed`, ...). A hipped roof that `fabricRoof` treats as an **irregular hip** (a courtyard, or a footprint under 74 percent of its frame) is `hipped:irregular`; these roofs are cut on a grid of about a metre. Walls use the roof form of the same building, so the two tables line up. A building with no fabric (status massing) is `massing`. |
| `family` | roofs, walls | `fabric.family` (`plaster`, `brick`, `panel`, `hall`, ...). |
| `material` | landmarks | The shared material key of the landmark batch. Landmarks are mostly one batch (`landmark`), so this shows little beyond the shells. |

A group has `buildings` (entries, that is footprint parts, which wrote triangles in that category), `triangles`, `trianglesPerBuilding`, `area`, `medianAreaM2` (from a quarter-decade histogram, within about 15 percent) and `views[name]` with `under1px`, `under4px`, their shares and the median px2. The groups of one dimension partition their category, so their triangles add up to it; the markdown has one table per category and dimension. Groups are additive: `mergeReports` sums them across leaves, and a total of categories carries none.

How entries map back to features: `computeTile` gives every footprint part that wrote fabric triangles a tile-wide entry. `result.entries.refs[entry]` is the reference number (`section << 24 | index`) of its feature and section 0 is `tile.buildings`; a batch lists its entries in `entries` with the triangle end of each in `ends`. `game/scripts/lib/audit-building-groups.mjs` (`buildingEntryGroups`) reads the form and family from the tile's own features and recomputes the irregular-hip predicate by calling `fabricRoof` itself (it returns `faceSamples` only for an irregular hip, whatever the grid), so nothing in `game/src` was changed and the audit cannot drift from the builder. A multi-polygon footprint is `hipped:irregular` when any of its polygons is, because its entries do not say which polygon they came from. A roof with a mapped `roof_plan` is classified by `fabric.roof` like the rest.

## Distance sweep

`--sweep` adds one view per profile and distance, named `sweep:<profile>:<distance>`, at the manifest's home tilt and a 42 degree field of view, and prints for every category (and every group of `form` and `material` with at least 0.5 percent of all triangles) the number and share of triangles under 1 px2 and under 4 px2. It reuses the review-view machinery of `projectedPixelArea` unchanged, so it has the same limits: all content at the look-at distance, no occlusion. Sweep views count under 1 px2 and under 4 px2 only (no histogram, no median) and never appear in the review tables or in the findings, so `--strict` is not affected. The data is `sweep.profiles[name].rows[]` (`category`, optional `dimension` and `group`, `triangles`, `at[]` with `distance`, `under1px`, `under4px` and the shares) in the JSON, and `## Distance sweep` in the markdown. A row reads, for example, "at 2500 m on the phone, N roof triangles are below a pixel". Use it to choose a detail level by projected size: the distance where a group crosses 50 percent under 1 px2 is where its fine level has stopped paying.

## Wasted triangles

`summary.waste` (and "Wasted triangles, largest first" in the markdown, under the findings) ranks every category and every group of the `form` and `material` dimensions at every review view by the **absolute** number of triangles under 1 px2, so the largest waste is first even when its share is moderate. Each row has the share of its own triangles, the median px2 and its share of all sub-pixel triangles at that view. Rows overlap (a group is part of its category, and `family` is left out because it partitions the same triangles as `form`), so do not add them up. It is a ranking, not a threshold: it raises no finding and does not change `--strict`.

## Reading the findings

`summary.findings` (and the Findings section of the markdown) lists every crossed threshold in plain English, ranked by `impact`: the larger of the saved share of all triangles and the saved share of all bytes. Each has the category, the metric and value, the threshold, the estimated saving, the rung and the standard remedy. Savings of different rungs overlap (welding and quantising both shrink the same bytes; simplifying and dropping sub-pixel triangles both shrink the same triangles), so do not add them up.

Default thresholds, all in `DEFAULT_BUDGETS` and overridable with `--budget`:

| Key | Default | Raised when |
| --- | --- | --- |
| `indexSavingShare`, `indexSavingMinBytes` | 0.15, 1 MB | indexing would save that share and amount of a category |
| `degenerateShare`, `degenerateMinTriangles` | 0.0005, 100 | degenerate triangles exceed that share |
| `losslessShare`, `viewShare`, `reducibleMinTriangles` | 0.05, 0.25, 10000 | the simplifier removes that share (at 1 mm, or at half a pixel at a view) |
| `subPixelShare`, `subPixelMinTriangles` | 0.3, 20000 | that share of a category is under 1 px2 at a view |
| `treeNearOverStatic` | 1 | trees at near level would cost more triangles than all static geometry |
| `quantiseShare`, `quantiseMinBytes` | 0.2, 1 MB | compact attributes would save that share and amount |
| `leafVertices`, `leafMegabytes`, `leafTriangles` | 600000, 30, 300000 | a leaf is over (the first two are the phone budget of `tile-budget.mjs`; the triangle figure is a working number to tune) |

## Tests

`game/tests/geometry-audit.test.js` uses hand-made geometries only: a quad stored as a soup, a plane cut into a grid (lossless for the real meshoptimizer, borders locked per entry), a degenerate triangle, a pixel area at a known view, and the category mapping of a fake tile result. `game/tests/geometry-audit-families.test.js` covers the groups (entries to groups, unmapped triangles, merging, the ranking), the sweep (view names, exact counts at known distances, no leak into the review tables or findings) and, on a fictional tile built with `computeTile`, the mapping from entries back to roof form, irregular hip and family.

## What the generator does about it

- **Indexed leaves (lossless).** Leaf tiles weld vertices that are equal bit for bit inside each footprint entry and draw through an index (`game/src/geometry-optimize.js`, `weldEntries`). Triangle order, `ends` and picking do not change; `vertexEnds` gives each entry's vertex run. Street strips and single meshes are indexed only when that is smaller. Version 1 scenes stay triangle soup. `info.indexed === false` asks for soup, for comparisons.
- **Indexed parents (lossless, after decoding).** `computeTile` still returns an HLOD parent as triangle soup and the baked file format (`hlod-bake.js`) is unchanged. After the parent is built or decoded, the tile worker (and the inline builder) runs `indexOutput` (`game/src/geometry.js`) over its meshes, building batches (with `vertexEnds`, entries welded separately) and street surfaces, so parents reach the GPU in the same indexed form as leaves; `expandIndexed` of the result is the soup, bit for bit.
- **Roof tolerance (opt-in, changes shading slightly).** `geometry.roof_tolerance_m` in the scene manifest simplifies leaf roofs per footprint within that position error, with eaves and courtyard edges locked and the vertex normal in the error. It is off when absent. Review roofs side by side at the gameplay camera before enabling it for a city; nothing in the build writes the field yet.
- **Where the settings come from.** A city or area configuration sets them in a `geometry` block, for example `"geometry": {"roof_detail": "exact"}`. The tile build (`harness/scene_tiles.py`, `GEOMETRY_SETTINGS`) validates the block and copies it to the manifest; an unknown key or value stops the build, and a configuration without the block gives a manifest without it. The game only reads the manifest.
- **Roof detail of leaves (opt-in, `geometry.roof_detail`).** Irregular hips (courtyards, bent wings; most of the Old Town) are sampled on a grid of about a metre and merged where cells are coplanar. Measured on the Vilnius centre, under a quarter of their triangles (23%) have one plane's normal at all three corners and can merge: a vertex on the eave has the normal (0, 1, 0) and a vertex on a hip line has the normal of whichever eave came first in the ring, so every row of cells along an eave and along a hip stays. By zone (254 buildings, 287k triangles of the full form): 69% lie inside one eave's plane but are not merged, 19% straddle a hip or ridge between two planes, 6% are reflex-corner cones, 5% touch the plateau contour, 1% are plateau; of the triangles under 0.1 m2, 82% are in the first group. `"geometry": {"roof_detail": "exact"}` in the scene manifest (read like `roof_tolerance_m`: `tileInfo` to `info.roofDetail`) builds those roofs from their real structure instead. Absent or unknown, the output is bit-identical to before. It applies to leaf roofs of irregular hips only: walls, bands and doors are the full leaf's, the eave outline, eave height, rise and hipRun never change, and HLOD parents drop the setting (`parentInfo`; a parent's `roofGrid` wins). It combines with `roof_tolerance_m`: the simplifier then takes the exact roof as its input.
  - **How** (`fabric-roofs.js`, `tryExact`): each cell of a nested lattice (8, 4, 2, 1 grids) is cut along the lower envelope of the planes found at its probe points, so the pieces follow the real hip, ridge and plateau lines instead of stair steps. A reflex corner's cone becomes a fan of tangent planes within 2 cm under the cone, with the corner's two eave planes as its end facets. A cut is accepted only if the field agrees with it at every probe of every piece, else the cell goes one lattice finer. Vertices where cells of different sizes meet are inserted into each other, every merged plane becomes one face with only its turning corners as vertices (the eave ring's own vertices are kept), and a merged face takes the samples of its own cells. A zero-length eave edge (a duplicated footprint vertex) is never used for a plane; cells that need it stay sampled.
  - **Measured** (local 250-leaf Vilnius scene, `check-triangles.mjs` on the 29 leaves around 25.28735, 54.68582, radius 1500 m, phone profile): roof triangles 799k -> 361k (-55%); roof triangles under 1 px2 on the phone home view 554k -> 141k; roof vertices 1.00M -> 0.78M (flat faces cannot share smooth vertices, so vertices fall less than triangles); roof bytes 53.2 -> 38.1 MB. Mean height error against the analytic field (466 irregular-hip buildings of the centre, area weighted) 21 mm -> 1.8 mm; 99.6% of the roof area is within 1 cm of the field (the full form: 79%). `tile-budget.mjs` over all 250 leaves, one worker: largest leaf 11.2 -> 8.5 MB (247k -> 211k vertices), total 292 -> 277 MB; build time per leaf is higher, mean 18-19 ms -> 22-28 ms and largest leaf 270-300 ms -> 430-890 ms over three runs (timings on a busy machine vary by run).
  - **Known limits.** Flat faces: every plane has its own normal, so the roof shades crisper than the smoothed full form. Reflex cones are faceted, up to 2 cm below the true cone, and a fan face can step up to about 2 cm against a sampled cell. About 1% of the roof area (cone corners with more than two fans in a cell, very large buildings) falls back to the full form's sampled cells, where the error is the full form's (up to 0.6 m on two or three huge buildings). Build time is higher. Review roofs at the gameplay camera before enabling it for a city.
  - `game/tests/roof-detail.test.js` uses fictional L, U, courtyard, bent, T and duplicated-vertex footprints: default output against a hash of the code before the setting, eave rings, the height envelope, watertightness (every piece of an edge shared by two triangles after splitting at the vertices on it, and no height step), no degenerate triangles, deviation from the analytic field, fewer triangles, the walls of a building, `computeTile` of a fictional tile (alone, with `roof_tolerance_m`, and as an HLOD parent).
