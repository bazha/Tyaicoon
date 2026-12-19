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

Review `changes.json` for ownership, `evidence.json` for decisions and `audit.json` for changed leaves, models and cleared trees. The output invalidates the tile budget, facts index and baked parent references. Rebuild derived assets, credits and stories, then verify the release package. Publish only reviewed, referenced assets. Compare the edited block, the adjacent tile and the distant view in the game before accepting the change.

## Decide ordinary buildings again

The `fabric` pass runs the district build's [fabric rules](BUILD.md#ordinary-buildings) over a joined atlas, so a changed rule, a new archetype or a new variant reaches a city without rebuilding its districts. Point the profile at the city's building fabric file:

```json
{"city": "port", "profiles": {"fabric": "building-fabric.json"}}
```

For each building that has a `fabric` record it uses the same engine, facts (type, use, size, year, wall) and footprint forms (computed from the district's own footprints) as the build, and writes `family`, `context`, `roof`, `rule`, `evidence`, `review`, `form`, `variant`, `label`, `wall_color` and `facts`; other keys of the record stay. A mapped roof shape wins. The context is the district's zone for the building, then the city's zone, then an area `default` or a written `default_context`. A building that the file says nothing about keeps the context it already has. The decision stays as it was for a building that

- an architecture model replaces,
- the education inventory set (`rule` is `education`, or the family is an education family), or
- carries a reviewed roof plan, because a heritage review may have pinned its family with the plan and the atlas does not record which plans did.

To decide with a [building facts file](BUILD.md#building-facts) as well, name it next to `profiles` in the settings, relative to the settings file: `{"city": "port", "profiles": {"fabric": "building-fabric.json"}, "building_facts": "building-facts.json"}`. The pass matches its records to each district's footprints (a point outside the district's bounding box is not counted), merges them as the build does, writes `fabric.facts` and the supplied `year_built` again and credits the file's sources in the atlas. `evidence.json` then adds a `facts` count per district (`records`, `matched`, `unmatched`, `ambiguous`, `outside`, `buildings` and `own_architecture`), and the district's `metrics.buildings.fabric_fact_records` is updated. A year the earlier build wrote from a facts file stays when a later file no longer supplies it.

The pass reads only what the atlas holds. A building without `footprint_area_m2` or `height_m` fails the rules that need them, as in the build; `evidence.json` counts those buildings under `missing_facts`. The pass takes the district's identifier as the key of `areas` in the file.

`evidence.json` lists each changed building with its family, rule and evidence before and after, the number of buildings kept per reason, and how many kept their context. The pass runs before the other passes of the same run, which then see the new family. An atlas built before rules were recorded gains `rule` and `evidence` on every ordinary building, so every leaf with such a building is rewritten once. A run that changes nothing stops with an error instead of writing a copy. Run `./city fabric-review` on the refined atlas to see what still needs a rule.

## Irregular filling stations

Before joining, a fleet of station models can use the host profile option `"outline_canopies": true`. Rebuild the fuel inventory so it retains simple mapped rings. When a combined building fills less than 60% of its rotated envelope, the canopy follows the polygon and pump islands must fit inside it. Review the long fascia, pumps, neighbouring buildings and the forecourt from the gameplay camera. Complex outlines with holes or multiple parts still need a separate review. Leave the option off to reproduce the earlier rectangular recipe.
