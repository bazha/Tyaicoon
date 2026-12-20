# Update a joined city

Use this after [joining districts](MUNICIPAL.md) and exporting their tiles. Keep the original atlas and matching bundle together in `BASE/port` and `BASE/port-tiles`. Use a new output directory for each run. A single district from `./city build` cannot substitute for the joined atlas.

```json
{
  "city": "port",
  "profiles": {"sites": "construction.json", "paint": "murals.json"}
}
```

```sh
./city refine /study/edits.json /study/base /study/review-1 --passes sites paint
./city qa /study/review-1/port-tiles --require geometry --out /study/checks
```

Profile paths are relative to the settings file. Omit `--passes` to run the configured group. Each pass uses the IDs of features owned by the atlas. The [worked test](../tests/test_refine.py) constructs a synthetic block, changes a building's status, adds a mural and checks its owner, source credit, unchanged neighbours, repeatability and failure cases.

| Pass | Reviewed input |
| --- | --- |
| [fabric](../harness/visible_fabric.py) | The city's building fabric file (`building_fabric_file`), with its zones, eras, forms, variants and rules, and optionally its [building facts](BUILD.md#building-facts). Decides ordinary buildings again; see below. |
| [sites](../harness/visible_sites.py) | Dated construction status or a model of a known stage. Only remove recorded trees where clearance is supported. |
| [heritage](../harness/visible_heritage.py) | Footprint digest, evidence, measured or inferred roof plans and volumes. The default local tangent plane can be replaced by a host survey grid. |
| [ruins](../harness/visible_ruins.py) | Condition, retained walls and documented roof damage. A vacant address alone cannot establish roof loss. |
| [paint](../harness/street_art.py) | Wall anchors, dimensions, artist, year, sources and an authorised vector drawing. A moved edge requires review. |
| [monuments](../harness/visible_monuments.py) | Reviewed window, geometry recipe, observed dimensions, estimated details and camera. |
| [power](../harness/visible_power.py) | Survey centre, dimensions, mapped stacks, towers or halls, source and terms. Set `industrialSource` for the credit label. |

## Carry the viewer geometry settings

The tile export copies a configuration's `geometry` block to the manifest, and the game reads the manifest only ([geometry settings](GEOMETRY-AUDIT.md#what-the-generator-does-about-it)). An atlas exported before the configuration had the block has none, and refine copies the base manifest, so a refined atlas would ship without the settings. An optional `geometry` key next to `profiles` in the refine settings sets them:

```json
{"city": "port", "profiles": {"sites": "construction.json"}, "geometry": "port.json"}
```

The value is a filename relative to the settings file naming the city configuration to read `geometry` from (the file must have the block), or the block itself: `"geometry": {"roof_detail": "exact", "strip_tolerance_m": 0.01}`. Prefer the filename, so the configuration stays the one source. Both go through the export's validation (`GEOMETRY_SETTINGS`): an unknown key or value stops the run before anything is written. The manifest gets exactly the block the export would write, sorted, and no block when it is empty (`{}`), so a rebuild and a refine agree.

- **Without the key** the manifest is exactly what it was: a block the base manifest has stays, and none is added.
- **With the key** the manifest's block is replaced, whatever it was. `evidence.json` gets a `_geometry` entry with `source` (the filename, or `settings`), `before`, `after` and `changed`.
- **Only the block changes.** A run that no pass changes anything in, but that changes the block, still writes the output, with every leaf, detail and atlas file as the baseline's own bytes and `audit.json` listing no changed leaf. Set `"profiles": {}` to run no pass at all (it reads no district), or leave passes in that find nothing to do. Reviewed targets are validated only when a pass changes leaves. A run that changes neither a leaf nor the block stops with `Nothing changed`, and writes nothing: refining the output again with the same settings is a no-op.
- **What goes stale.** `metrics.tile_geometry` is removed (the settings change the leaf geometry it measured) and so is the `facts` pointer (the facts record the digest of the manifest they were built from). The baked HLOD parents stay when only the block changed: `parentInfo` leaves the leaf-only settings out of a parent, so the parent keys do not depend on them. When a pass changed leaves, `hlod` goes as before.

Order after a refine that sets the block: run [`tile-budget`](../game/scripts/tile-budget.mjs) (`./city qa --run budget`, or `./city municipal` with the tile budget on) on the output, because the script builds every leaf with `tileInfo(manifest)` and so measures the leaves with the settings on; it writes `metrics.tile_geometry` again. Then bake parents if `hlod` is absent, rebuild the facts bundle and its pointer, then the cards (both name the manifest digest without the `facts` pointer, so every later edit to the manifest makes them stale), and only then pack and lock the release. Anything derived from the manifest hash is the caller's job: refine does not write it.

Review `changes.json` for ownership, `evidence.json` for decisions and `audit.json` for changed leaves, models and cleared trees. The output invalidates the tile budget, facts index and baked parent references. Rebuild derived assets, credits and stories, then verify the release package. Publish only reviewed, referenced assets. Compare the edited block, the adjacent tile and the distant view in the game before accepting the change.

## Decide ordinary buildings again

The `fabric` pass runs the district build's [fabric rules](BUILD.md#ordinary-buildings) over a joined atlas, so a changed rule, a new archetype or a new variant reaches a city without rebuilding its districts. Point the profile at the city's building fabric file:

```json
{"city": "port", "profiles": {"fabric": "building-fabric.json"}}
```

For each building that has a `fabric` record it uses the same engine, facts (type, use, size, year, wall) and footprint forms (computed from the district's own footprints) as the build, and writes `family`, `context`, `roof`, `rule`, `evidence`, `review`, `form`, `variant`, `label`, `wall_color` and `facts`; other keys of the record stay. A mapped roof shape wins. A joined atlas carries contexts that reviewed per-area profiles gave its districts (`estate`, `market`, `timber` ...), so the pass keeps the context a building already has, unless that context is missing or equals the profile's default context (`default_context`, `mixed` when not written). Only then the district's zone for the building decides, then the city's zone, then an area `default` or a written `default_context`; a building that the file says nothing about keeps the context it has. The decision stays as it was for a building that

- an architecture model replaces,
- the education inventory set (`rule` is `education`, or the family is an education family),
- carries a reviewed roof plan, because a heritage review may have pinned its family with the plan and the atlas does not record which plans did, or
- the notable-building check counts: its record in the city facts has a Wikidata item, a heritage register code, an architect or a style (the predicate of `heritage-gaps`). The facts bundle is `BASE/<city>-facts`, or the directory the settings name with `notable_facts` (relative to the settings file; a missing directory is an error). Without a bundle no building is protected as notable, and the run says so.

Two settings keys next to `profiles` choose the earlier, fuller re-decision: `"fabric_context": "derive"` decides every building's context from the profile again, and `"fabric_notable": "derive"` decides notable buildings again. Both default to `"keep"`. Use `derive` only when the profile's zones are the reviewed source for the whole atlas.

To decide with a [building facts file](BUILD.md#building-facts) as well, name it next to `profiles` in the settings, relative to the settings file: `{"city": "port", "profiles": {"fabric": "building-fabric.json"}, "building_facts": "building-facts.json"}`. The pass matches its records to each district's footprints (a point outside the district's bounding box is not counted), merges them as the build does, writes `fabric.facts` and the supplied `year_built` again and credits the file's sources in the atlas. `evidence.json` then adds a `facts` count per district (`records`, `matched`, `unmatched`, `ambiguous`, `outside`, `buildings` and `own_architecture`), and the district's `metrics.buildings.fabric_fact_records` is updated. A year the earlier build wrote from a facts file stays when a later file no longer supplies it.

The pass reads only what the atlas holds. A building without `footprint_area_m2` or `height_m` fails the rules that need them, as in the build; `evidence.json` counts those buildings under `missing_facts`. The pass takes the district's identifier as the key of `areas` in the file.

`evidence.json` lists each changed building with its family, rule and evidence before and after, the number of buildings kept per reason (`model`, `education`, `roof_plan`, `notable`), how many kept their context (`context_kept`, of which `context_reviewed` because it differed from the default) and each context change as `old->new` (`context_moves`). The pass runs before the other passes of the same run, which then see the new family. An atlas built before rules were recorded gains `rule` and `evidence` on every ordinary building, so every leaf with such a building is rewritten once. A run that changes nothing stops with an error instead of writing a copy. [Guard the pass](#guard-the-pass) to see what changed before it is published. Run `./city fabric-review` on the refined atlas to see what still needs a rule.

## Guard the pass

A whole-city run can change streets that were already reviewed. The `fabric` pass therefore prints a change table first, can refuse transitions the city did not expect, checks the reference places and writes a sample of the large changes. Declare the [reviewed contexts](BUILD.md#guard-reviewed-places) in the fabric file, run the pass, read the table, look at the samples, then publish. Reviewed contexts are closed in the pass as in the build, and `evidence.json` lists the decisions refused each rule per district as `reviewed_skipped` (only when there are any).

**The change table** counts the buildings whose family or context changed, grouped by new context, old context, old family, new family and deciding rule. It is printed before the other output of the pass and written as `fabric-changes.json` beside `evidence.json`. Transitions in a reviewed context have their own section. So do buildings inside a reviewed context whose family stayed but whose rule, evidence or roof changed (a refused rule handed the building to the next rule of the same family): old and new rule, old and new evidence, old and new roof, and the count. Outside reviewed contexts a change that keeps family and context is only counted. The decisions the reviewed contexts refused each rule are printed under the table in every run, and written as `reviewed_skipped`.

**Allowed transitions.** Settings keys next to `profiles` declare what the run may do:

```json
{
  "city": "port",
  "profiles": {"fabric": "building-fabric.json"},
  "fabric_transitions": [
    {"context": "market", "from": "hall", "to": "shopfront", "rule": "shop-small", "max": 40},
    {"from": "brick", "to": ["brick", "plaster"], "note": "Brick may be re-rendered"}
  ],
  "fabric_reference": "reference-places.json",
  "fabric_samples": {"min": 25, "size": 20, "seed": "review-1", "base_url": "https://example.org/port/"}
}
```

An entry may name `context` (the new one), `from_context`, `from`, `to` (families) and `rule`, each a value, a list or absent for any, and a `max` number of buildings. With `--strict` any transition no entry covers, or one over its `max`, stops the run with the offending rows, before the output folder is written. A transition in a reviewed context is covered only by an entry that names `context` or `from_context`, so a broad entry cannot let a reviewed place change. A change that keeps the family inside a reviewed context is gated with the same entry form, with `from` equal to `to` (`{"context": "frontage", "from": "plaster", "to": "plaster"}`; `rule` is the new rule). Without `fabric_transitions` nothing is gated (an empty list allows nothing).

```sh
./city refine /study/edits.json /study/base /study/review-1 --passes fabric --strict
```

**Reference places.** `fabric_reference` names the file of [reference places](BUILD.md#guard-reviewed-places) (relative to the settings file). After the pass every building is compared with it, using the street facts of the facts bundle (`BASE/port-facts`, or `notable_facts`) and the address labels of the buildings; street entries count only rule-decided buildings, and the skipped ones are counted in the report. Mismatches, entries that checked nothing and the not-rule-decided counts are printed and written to `fabric-reference.json`; with `--strict` a mismatch or an unmatched entry stops the run.

**A run that changes nothing.** Such a run, and one that fails the gate, writes no output folder, and with it no table. To keep the proof, give a folder: `--report DIR` writes `fabric-changes.json`, `fabric-reference.json` and the sample sheet there in every run, before a strict failure is raised. A run that does write its output puts the same files beside `evidence.json` as well.

**Sample sheet.** For every transition of at least `min` buildings (25 by default) the pass writes `fabric-samples.json` and `fabric-samples.md`: a seeded random sample of `size` buildings (20 by default) with id, address when known, longitude and latitude and a game camera link (`?cam=lon,lat,distance,heading,tilt`, see the [game guide](../game/README.md); `base_url` makes it a full link, `camera` sets `distance_m`, `heading_deg` and `tilt_deg`). The sample depends only on the seed, the transition and the building ids, so the same input gives the same sheet. Open the links in the game before publishing.

## Irregular filling stations

Before joining, a fleet of station models can use the host profile option `"outline_canopies": true`. Rebuild the fuel inventory so it retains simple mapped rings. When a combined building fills less than 60% of its rotated envelope, the canopy follows the polygon and pump islands must fit inside it. Review the long fascia, pumps, neighbouring buildings and the forecourt from the gameplay camera. Complex outlines with holes or multiple parts still need a separate review. Leave the option off to reproduce the earlier rectangular recipe.
