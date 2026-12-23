# Build and review waterways

[Research](RESEARCH.md) · [Terrain](BUILD.md#terrain) · [Work log](TRACKING.md) · [Renderer](../game/src/hydrography.js)

Start with a place someone should recognise. For a riverfront, pick a bend, a crossing and a view from the opposite bank. For a lake, choose a bay and an island or a known stretch of shore. Write down what should be visible before looking at feature counts. In our [Porto trial](RESEARCH.md#what-the-porto-trial-revealed) a fountain and a buried stream survived the query while the Douro surface was missing.

## Try it locally

After [setup](../README.md#build-your-first-district) run these commands from the repository root.

```sh
./city build harbor --tiles --preview
./city water harbor --expect-surface harbour
./city water harbor-tiles --expect-surface harbour
./city verify harbor-tiles --against harbor
./city play harbor
```

Open the [summer quay](http://127.0.0.1:8000/?season=summer&intro=0&time=13:30&cam=-0.000075,-0.00096,40,0,68) and compare the [ordinary view](http://127.0.0.1:8000/?intro=0&time=13:30&cam=-0.000075,-0.00096,40,0,68). The fictional Sound Shuttle moves between the ends of its track in summer. The two floating piers remain when the boat is absent. Stop the server with Ctrl+C. Build `orchard` and run `./city water orchard` to see a district with no mapped water.

## 1. Find the evidence

- Search local names and historic spellings in the language of the place. Check the national mapping agency, river basin authority, municipal drainage maps, lake register, flood surveys and dated aerial imagery. Record map dates, resolution, licence, CRS, units, vertical datum and missing reaches under `water` in the [source register](RESEARCH.md). Leave an unverified dataset as a lead.
- Compare both banks and the channel axis. Record lakes, ponds, reservoirs, canals, drains, islands, intermittent streams, culverts, covered sections and tidal reaches. Keep ornamental fountains with the street furniture. Resolve a disputed boundary with independent evidence or flag it.
- Check the navigation authority and operator separately. Record the service period, local names, pier positions, seasonal timetables, vehicle type and operator photos. Compare summer and winter GTFS feeds. A route can be absent on the selected date. A navigable river alone gives no evidence of a passenger service.

## 2. Get complete geometry

```sh
./city research query --water --bbox -8.6146 41.1399 -8.6114 41.1417 > ../porto-study/water.ql
```

This prints an optional Overpass request. Follow the [download and review procedure](RESEARCH.md) with the generated file. It includes water multipolygons, piers and ferry terminals alongside the usual district objects. Avoid broad queries on public endpoints. A large polygon can enclose the entire window without any member nodes inside it. If needed, use a regional extract with complete ways, outer and inner rings, including members beyond the area. Keep the original in your external cache.

Use `./city research review STUDY --area PROFILE` before building. Raw tag counts include features outside the clipped area. Check `water_type_*`, `surface_channel`, `underground_channel` and `ferry_terminal_or_pier`. Do not equate any of these with a visible surface or an operating ferry.

## 3. Check what the build kept

The [water stage](../harness/area_pipeline.py) runs after ground corrections. Surface polygons preserve island holes. Channel lines carry direction where supported. Covered or underground parts remain in the data and the renderer hides them. Unknown direction stays uncertain. The [level estimator](../harness/hydrography.py) samples terrain inside the polygon, using a local fallback for sparse grids. Standing water uses a flat level. The fitted river slope is capped at 1.5 m per kilometre. A synthetic flat grid, simulated drift and shaded water cannot establish actual depth, discharge or safe clearance.

The viewer cuts each tile's terrain triangles along the surface polygons, islands included, so the shore stays in place at every land-cover resolution and HLOD level ([shoreline.js](../game/src/shoreline.js)). Wet earth runs down from the cut edge of the dry ground to a metre below the lowest water drawn along that piece of shore: a sloping plane at the piece's own outline vertices, a profile at its lowest point, and a surface without a level on the lowest terrain the tile has under and around the piece. The water closes its own edge only below its surface. A tile loaded later brings its own bank. Add `?bankSkirt=0` to hide the bank faces when comparing.

Add optional `water_checks` to the area JSON. This example uses a point inside [Alder Harbor](../examples/harbor/area.json). For your city choose your own WGS84 longitude and latitude strictly inside a verified water body, away from islands and bank edges.

```json
{
  "water_checks": [
    {"role": "surface", "type": "harbour", "at": [0, -0.001]}
  ]
}
```

Use `{"role": "channel", "type": "stream"}` for a stream axis. Use `river` for a river, `lake` for a lake, and so on. Type names match the data exactly. Omitting `at` checks for any open part of the specified role and type. Each failed expectation stops that build, even with cached stages. Check the exit code before opening earlier output.

For an already built river district, run `./city water ID-tiles --expect-surface river --expect-channel river`. Both expectations apply. A buried section, a channel line alone or a fountain cannot satisfy the surface check. Inspect `open_parts` separately from total roles and directed parts. Counts are fragments, so one river may have several entries. For a dry area record the search and its limits. Do not invent a river to pass a check.

## 4. Add a seasonal passenger route when supported

Set `"water_service_file": "water-service.json"` in the district profile. Start from the [worked example](../examples/harbor/water-service.json). The file is resolved beside the area JSON and re-read on each build. Remove the field if there is no verified service or deliberate fictional scenario.

- Provide a stable lowercase service ID, name, evidence note, ISO scenario date, source name, URL, snapshot date, licence and evidence class. Keep the original GTFS track and stops separately. Explain any adjustment of the sailing line or floating pontoon positions. A boarding point on land is different from the centre of a pontoon.
- Supply one ordered `track` in WGS84 longitude/latitude pairs. Each optional pier needs a stable lowercase ID, name, `at` pair and evidence. The entire line and all pier centres must lie inside open surfaces. Check the hull, pontoon footprint, turning room and bridge spans visually. Geometry checks cannot certify navigation.
- Use the same summer date as any seasonal fountains. Check how that date affects other dated services. Outside the summer preview the boat is absent, unless a [calendar entry](BUILD.md#city-calendar) names it under `boats`: it then sails on the days of the entry. The engine illustrates a catamaran shuttling back and forth. Timed stops, passenger boarding, live positions and automatic conversion from a ferry feed require additional work.

## 5. Review the game and hand off

1. Inspect both banks, bridge undersides, islands and tile boundaries from above and near the water. Compare the direction of drift against a known reach. Check shore gaps at the transition from detailed terrain to distant scenery. Inspect at noon and dusk.
2. Follow the boat through a crossing and past a tile edge. Check for jumps, contact with land and disappearing hulls. Compare the same camera with summer off. Rebuild offline, compare hashes and repeat in a second area.
3. Save views and record the coverage separately from recognition. For example, `./city track STUDY water --status active --progress 2/3 --note "Both banks reviewed" --next "Check the northern bridge from below"`. Close the task with evidence, or mark it skipped with a reason if the scope has no relevant water.

The [browser smoke test](../game/scripts/smoke.mjs) with `--harbor` checks movement and the seasonal switch in the packaged example. The local operator, survey registry, source adapters and any artwork remain with the host city.

## Import one dated ferry from GTFS

An alternative to drawing a track in the version 1 service profile is `gtfs_file` relative to that profile. Keep `source` and `scenarioDate`. Supply a ferry `route_id`, the mapped `river` name, a `navigation_map` reference and a `start_near` point in longitude and latitude. Supply `direction` (default `0`) and `trip_id` when several shapes run that day. Verify the calendar, source date and terms before use.

The [river importer](../harness/river_service.py) uses the active service and ordered boarding points. It clips the shape to the mapped river and separates disconnected reaches around land. It stores original boarding coordinates separately from estimated piers. Check the default `clearance_m` of 4.5 and `stop_distance_m` of 85 against the local vessel and banks. Inspect both directions, islands, each stop and bridges before accepting the model. The resulting track is a seasonal visual simulation. It does not model timed calls, passengers or observed vessel locations.
