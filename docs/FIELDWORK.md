# Field guide for a real city

[Text to City](../README.md) · [Research commands](RESEARCH.md) · [Build guide](BUILD.md) · [Municipal tools](MUNICIPAL.md) · [Game engine](../game/README.md)

A prompt like *“Make the riverfront in my city, with the old market and the buses I remember”* supplies three acceptance checks. Locate the market, identify the skyline facing the river and date the fleet. If the year changes the market or available vehicles, ask about it. Find coordinates, local names and providers independently.

Use this sequence for a first district and again when extending it. Record the outcome for each relevant layer in the study, including gaps and reasons for exclusions. Stop at a working local version unless publication was requested.

## 1. Establish the study

- Write down the place, dates, map bounds, intended camera height and three things the user should recognise. Sketch the whole municipality and pick a first area that includes ordinary streets as well as a landmark.
- Run [research start and review](RESEARCH.md). Search all 17 topics in the local language and English. Follow aliases, former street names and operator names. Check the original provider, data dictionary, licence, capture date, attribution, coordinate system and actual overlap. Keep downloads, queries, archives and checksums outside the code tree.
- Use the user's files first, then municipal and national open data, transport operators and heritage registers. OpenStreetMap provides many useful geometries. Use local archives, libraries and dated photographs for comparisons. Unverified snippets, aggregate counts and a single photograph are leads.
- Mark observed records, derived geometry, estimated dimensions and synthetic additions separately. Track attribution at the attribute level when combining sources. Keep references that cannot be republished out of the site.

## 2. Measure the ground and roofs

Search for the national mapping agency, airborne laser scanning programme, municipal GIS, flight index, acquisition dates, LAS/LAZ, DTM, DSM, point classification, vertical datum and units. Check whether tiles with different years meet at the boundary. Bare earth and roof elevations are different measurements.

For classified point clouds, add a `lidar` object to the [area profile](BUILD.md). Replace every illustrative field with the actual metadata. A file header may supply the horizontal CRS. Set `crs` explicitly when it is missing. Supply heights in metres and reconcile vertical datums before combining files.

```json
{
  "lidar": {
    "files": ["survey-west.laz", "survey-east.laz"],
    "crs": "EPSG:32630",
    "datum": "Replace with the documented vertical datum",
    "z_unit": "m",
    "cell_m": 3,
    "max_gap_m": 15,
    "source": {
      "name": "Example municipal flight",
      "url": "https://example.org/flight",
      "license": "Replace with the actual terms",
      "date": "2025-05-10"
    }
  }
}
```

```sh
./city lidar ../study/area.json --out ../study/measured
./city build ../study/measured/area.json --tiles --preview
./city play ../study/measured/area.json
```

The [point cloud adapter](../harness/geography_lidar.py) reads local files in chunks. It uses class 2 for ground and class 6 for building returns. The narrow district grid uses up to four nearby ground samples with inverse-square weighting. A grid gap beyond `max_gap_m` stops preparation. Review `coverage.json` for file hashes, ground gaps, counts and per-building samples. With at least three supported building returns it estimates the 90th percentile above local ground within the footprint. A manual height override wins. This estimate cannot by itself determine a ridge direction, spire or eave height.

### Use a municipal grid and a detailed slope

Set `lidar.surface_crs` to a suitable local projected CRS in metres, for example `"EPSG:32630"` for the fictional Orchard fixture. This selects the [shared raster workflow](../harness/lidar_surface.py). `lidar.crs` describes the input file when its header omits a CRS. The two coordinate systems may differ. The projected workflow keeps 2 m cells, averages classified ground returns, fills gaps from up to eight measured cells, retains the highest classified building return per cell and resamples to `cell_m`. The horizontal projection does not establish a vertical datum.

For a hill or an embankment, add a top-level patch inside the source bounds. This small example fits Orchard.

```json
{
  "terrain_detail_normal": {
    "bbox": [-2.0005, 38.9997, -1.9995, 39.0003],
    "width": 64, "height": 48, "fade_m": 12
  }
}
```

Run the same `lidar` and `build` commands. Check `coverage.json` and `./city qa ID-tiles --against ID --require terrain`. The output includes a centimetre height patch and paired slope normals in the leaves they intersect. The gap limit applies to both the regular grid and the patch. Distances are interpolated from grid cells. A cell average has different support from a raw point. Roof inference needs at least six usable cells covering at least a third of the footprint. It rejects cells more than 10 m from sampled ground. Mapped levels, height tags and reviewed overrides retain priority. Compare a cold build, a cached rebuild and an adjacent district. Keep the point clouds, tile endpoints, reuse terms and local frame choices in the host.

If the cloud is missing or unsuitable, use a dated [terrain grid](BUILD.md#terrain), check a building register with unambiguous footprint matches and use tagged heights or floors where supported. Document any remaining flat ground, inferred floors and synthetic heights. Review steep streets, shorelines, tunnel portals, bridge approaches and seams in 3D. A flat SVG cannot validate relief.

## Water and waterways

Follow the [water guide](WATER.md) before placing buildings and bridges. Check both banks, open and buried channels, flow direction, shoreline holes and seasonal transport. For a riverfront, record an interior point in the river body so an unrelated pond cannot pass the check. Carry the expected surface through the build and tile review. Update the `water` task separately from terrain and fountains.

## 3. Decide what makes the place recognisable

For flat roofs, can you distinguish repeated equipment from paint, glare and shadows?
Check an aligned, dated overhead image and review both a top view and the usual camera angle.
If the evidence supports only a layout, use [estimated footprints](SCENES.md) in
`fabric.roof_fixtures`. Keep the source in the inspection record and leave uncertain roofs alone.
For panel blocks, check the top of each rectangular unit against nearby unobstructed roof
samples. If a cast shadow confirms a raised unit and the lid itself resembles the roof,
record its zero-based index in `fabric.roof_muted_lids`. Exclude shadows from colour samples
and recheck the indices whenever the fixture order changes.
If separate round covers are visible, record their centres and estimated diameters in
`fabric.roof_caps`. Check their scale against the image resolution and their clearance from
the other equipment. An overhead view alone cannot establish the height, material or function.

Can you distinguish a larger stairwell housing from a row of smaller covers? Compare its long
outline with the positions of the stair windows and check a second angle if available. On a
panel block with a verified fixture layout, record a separate estimate in
[`fabric.roof_housings`](SCENES.md#district-features). Include the roof lip in the dimensions
and check clearance from parapets and fittings. Leave the housing out if its outline is unclear.

For repeated apartment plans, compare both long faces from the street. Check recesses, stair
windows and doors against the footprint before using the same entrance rule elsewhere.
Does each stair open on the side you expect? A roof enclosure can extend towards the opposite
wall. Check mapped entrance nodes, paths and street views. Supply
[`fabric.panel_entrances` or `fabric.apartment_entrances`](SCENES.md#district-features)
for the relevant facade family with evidence for each position. Label estimates from
footpaths or gaps in lawns as estimates. A driveway alone may serve both sides of a block.
These positions replace all automatic doors. Check long blocks for missing stairs and
record incomplete coverage, especially when only one entrance appears on the map.
When a host generates approximate rooftop units, label the layout as synthetic in the inspection
record. Keep the references and exact outlines of reviewed roofs separate.

```sh
./city survey ../study/area.json --out ../study/survey
./city municipal discover survey "market" --builds ../study
```

For citywide work use `--map ../study/region.osm.pbf --boundary ../study/city.geojson` with the corresponding map source and date. The survey supports WGS84 polygon boundaries and complete OSM XML or PBF. It writes candidate records and separate fountain, fuel, education and airport catalogues. Search the index by local name, historical name, address or channel. Preserve the original feature IDs. Review the catalogue before using it as build input.

- **Architecture.** Search the heritage register, local architecture guides, open-house programmes, architects' project pages, worship communities, universities, malls, towers, markets, stations and stadiums. Cross-check names, entrances and footprint geometry. Record independently significant buildings even when absent from the map. Survey ranking reflects available signals. Balance the review across districts and construction eras.
- **Treatment.** Choose ordinary fabric for repeated background buildings, a local family for a recognisable pattern or a dedicated model for a landmark. Record the reason. Keep the main roof pitch, ridge, hips, dormers, courtyard, tower silhouette, attached wings, façade rhythm and neighbour spacing readable. The [recipe catalogue](BUILD.md#choose-the-builders-for-your-place) starts from mapped footprints.
- **Panel housing.** Compare dated views of both long faces and the short ends. Check whether balconies project from the wall, sit in a loggia or have been enclosed. On a tower, locate the escape stair and check for open landings or a perforated screen. Record concrete relief patterns and any later insulation separately. Enclosed balconies alone do not establish that the whole facade was renovated. Use the [panel families](BUILD.md#ordinary-buildings) only where local evidence supports them. A panel wall alone cannot identify a building series.
- **Ordinary buildings.** Before writing fabric rules, learn which building types the city has, when each was built and how they sit on the block. Walk a street from the centre outwards and photograph a sample of ordinary buildings. For each type note the wall material, roof shape, height and storeys, how many sides touch a neighbour, whether it surrounds a court, and which streets or zones it occupies. Look for a building-age register or a planning survey that dates whole areas, and check whether the map carries `start_date`, wall and roof tags. Sort the findings into three lists: what the data maps, local patterns you checked on the ground or in a study, and your estimates. Turn a pattern into a [rule](BUILD.md#ordinary-buildings) only when it can be written with facts the scene has (type, use, age, size, form, zone) and give each rule its evidence. Run `./city fabric-review` and treat every building a fallback decided as an open question. Note which streets stay generic. Where a register, a survey or street imagery (a photograph read by a person or a classifier, such as an open Panoramax sequence) gives a wall material, a construction year or a renovated state for a building, write it as a record of a [building facts file](BUILD.md#building-facts) with the status it deserves: `Observed` for what you saw or what a register states, `Estimated` for what you inferred from imagery or a proxy such as an energy label. A supplied fact beats a guess by form and height, but never beats a mapped fact of better status.
- **Public art.** Check points against an artist's catalogue, commission record or plaque and a dated view. Distinguish an independent work, a wall plaque, a bridge attachment and a piece integrated into a building. Use `monuments: []` to inventory supported mapped points in the district, then supply reviewed entries in `monuments_file`. The [compiler](../harness/monuments.py) checks the target, view, evidence and any wall support. Keep unresolved points visible in the study.
- **Schools and campuses.** Compare mapped sites with education registers. Keep kindergartens, schools and higher education distinct. Reconcile sites with teaching buildings, retain wings, annexes, sports courts and internal courtyards, then inspect one representative per family.
- **Fuel and shops.** Inventory every network present. Verify typical canopy, columns, pump islands, sign, shopfront colours and roof from a representative exterior. Reuse shared profiles across confirmed locations. Check recognition at the normal camera without reading the lettering. Record unknown networks and ambiguous tenants separately.
- **Rail stations.** Check service calendars, source terms, platform sides, station entrances and track direction. Compare cab shape, window rhythm, doors and livery with dated photographs. Record inferred platforms, equipment and passenger counts in the [station profile](RAIL.md).
- **Airports.** Inventory every aerodrome, heliport and hospital pad in or near the area, including a field outside the built area, which stays a gateway (listed from OurAirports, with its OSM objects where they are mapped). Read the codes (ICAO is the key, IATA the public one) from the map first, then from OurAirports, and check them against the operator or the civil aviation authority. For each runway compare the mapped designators, headings, lengths, surfaces and lighting with the register, and read the report's disagreements before choosing a side. Find what the open map lacks: numbered stands, gates, jet bridges, holding positions, taxiway names, PAPI, approach and runway lights, tower, windsocks and fence. Ask the operator for a stand chart and the national AIP for lighting and approach systems. Each source needs its own terms, so enter values by hand with the page cited instead of copying a chart. Run `./city municipal airports AREA --ourairports DIR`, keep the report in the study and record which fallback rules stand in for each missing item. Also ask where the airside service roads run, which stands and taxiways they cross at marked crossings, where buses, fuel bowsers and catering trucks park and where the fuel farm is: the open map often lacks them and the [apron service roads](AIRPORTS.md#apron-service-roads) are then Synthetic. Where the terminal has jet bridges or a stop the map lacks or misplaces, record them with a source in a [local airfield features](AIRPORTS.md#local-airfield-features) file and ask which stands are contact stands. Never present an estimated item as observed. See the [airport guide](AIRPORTS.md).
- **Flight planning.** Verify timetable licence, local clock, model sources, runway ends, hold and exit nodes, and stand availability. Review [the service day](FLIGHT-DAY.md) against hourly counts and preserve each estimate separately.
- **Aircraft.** Which operators and types appear in the dated seasonal timetable? Record the operating airline’s ICAO code separately from the marketing carrier. Check coverage with `node game/scripts/missing-liveries.mjs --file timetable.json`. Compare the [gallery](AIRCRAFT.md) with manufacturer drawings and dated public photographs. Keep schedules in the study and contribute only reusable dimensions and paint descriptions.
- **Fountains.** Reconcile points inside basins, drinking fountains, indoor and private installations, former sites and recent changes. Preserve source IDs. Check the footprint, dry basin, materials, jet layout and operating season against local records. Put the season and daily hours in the [city calendar](BUILD.md#city-calendar) once a source gives them. Mark modelled jets and operating assumptions explicitly. Set `fountains_file` to the reviewed `fountains.json`. Inspect both seasons.
- **Events and opening hours.** Which markets, installations and shows have dated programmes? Record the first and last day, the hours for each weekday, the holiday exceptions and when the lights go out, each with its source and edition. Ask which holidays keep their date every year and which move, and enter a moving one for each year. Look for summer and winter hours with the days they change, and for shows that recur, such as an hourly chime or a Saturday concert. Mark hours a venue publishes as `Observed` and hours you infer from similar places as `Estimated`. Keep hours nobody publishes apart from a confirmed closed day. Write them as a [city calendar](BUILD.md#city-calendar).
- **Rain and clouds.** Which observations describe current conditions, which cover the preceding interval, and how old can each field be? Record station coverage, units, source terms, cloud fraction and any supplied radiation profile. Compare a clear hour after rain and a shower with zero preceding accumulation in the [street preview](WEATHER.md#rain-and-street-surfaces). Treat pavement wetness as simulated.
- **Visibility and precipitation.** Does the source report fog, visibility in metres, wind speed and the bearing it blows from? Distinguish missing directions from north and falling snow from ground cover. Compare a clear day with lying snow, a first snowfall at zero depth and a fog observation without a distance in the [weather preview](WEATHER.md#fog-wind-and-falling-snow).
- **Rain and thaw.** Pick a paved square with shadow from a building, a street with lamps and a nearby sloping surface. Compare the same camera in [After rain and Thaw](WEATHER.md#repeatable-preview) at noon and at night. Identify simulated depressions and the lamp-height approximation separately from mapped surfaces, measured weather and surveyed drainage.
- **Storms and wind.** Record the condition codes for thunderstorms and check whether wind bearings identify the direction of origin. Verify zero wind and missing directions. Test [lightning, nearby trees and changing snow](WEATHER.md#lightning-tree-motion-and-changing-cover) with the same camera and a phone profile. Keep simulated effects separate from observations.
- **Snow on the ground.** Which weather stations near the city report lying snow? Look up the nearest SYNOP stations. Check in the feed that they report and that their 06 UTC reports include the snow groups. Record the order to try them in and any days a report was missing. Set up the [live snow feed](WEATHER.md#enable-it).

## 4. Reconstruct streets and public space

1. Walk the network from a central square to an outer district. Check arterials, local streets, service roads, paths, bridges, underpasses, stairs, crossings and platforms. Record direction, access, surface, lanes, turns and the street name the player will see. Compare with buildings hidden as well as visible.
2. Confirm water polygons and flow, including missing members beyond the extract. Check buried channels and culverts. Inspect bridge clearance and continuity from above and beside the deck. Verify the river visually even when the data contains water records.
3. Review land cover, street trees, parks, surfaces, sports areas and paved plazas against dated orthophotos. Distinguish individual mapped trees from procedural canopy. Keep imagery with uncertain redistribution rights out of the release.
4. Check road signs, signal heads and supports. Inspect poles against above-ground footprints and bridge decks. Record freestanding, attached and unresolved supports separately. Inspect daytime rooflines and nighttime pavement.
5. Find operator lists of illuminated structures, façade floodlights, crown lights and signs. Check business premises, vacancies, entrances, illuminated windows, advertising and stop shelters. Tie the fixture to its support. Keep promotional artwork separate from reusable geometry.

## 5. Research the vehicles

- **Intercity travel.** Does the publisher want to receive players from other cities? Confirm the public game address, permission to list it, the ICAO codes and WGS84 positions of playable airports and the mapped runway lengths and widths. Check rail stations, intercity bus stations and passenger ports independently. A city may have only one mode. Select a clear terminal view and confirm the local greeting for each airport. Keep unconfirmed links out of the [city card](CITY-CARD.md).
- **Flight history.** Which dates, hours and runway ends have low-level coverage? Record the season, time zone, movement totals and gaps. Compare [a typical week](FLIGHTS.md) to independent hourly counts and the airport’s published statistics. Keep scheduled facts separate from track observations. For a dated airport
  board, keep the authorised adapter and snapshots in the private study.
  Refresh a rolling seven-day window and, when needed, current-day statuses
  every 20 minutes. Preserve completed dates, seasonal samples and explicit
  date overrides. Replay reviewed files through `--table` with `--from` and
  `--to`, then run `check-flights`. See [the collection guide](FLIGHTS.md#collect-a-dated-board-in-a-private-study).

Start with the streets the user knows. Record a local bus passing a stop, ordinary cars on a residential road and a service vehicle near the centre as three separate research questions.

| Question | Strong sources | Decision |
| --- | --- | --- |
| Which vehicles were present on the target date? | Operator rosters, procurement awards, delivery and retirement records, dated sightings | List modes, body families, route evidence and gaps. Separate heritage fleets from regular service. |
| What does each look like? | Manufacturer dimensions, front, side, rear and elevated views, operator paint guides | Record length, width, axles, articulation, doors, roof equipment, poles, colours and destination display. Keep source images separate from authored models. |
| Which vehicles are typical on the road? | Local registrations, traffic surveys, taxi and rental fleets, operator and service records | Separate common cars, vans, trucks and special vehicles. Presence alone gives no reliable market share. Mark an invented mix as a scenario. |
| How do trips move? | GTFS calendar and exceptions, stop calls, shapes, block IDs, observed trips and detector counts | Verify service by date, route, direction and block. Compare planned positions and observed movement separately. |

Apply the [engine's fleet and demand contracts](../game/README.md#traffic-and-public-transport). The supplied timetable playback primarily covers buses and trolleybuses. Record unsupported modes explicitly. Review wire spans, swept turns, bays, crossings, traffic lights, queues and vehicle clearance. Verify a trip across a district boundary. Follow a bus through two stops, then inspect one quiet street at night.

## 6. Give places a story

Use [facts and cards](MUNICIPAL.md#facts-and-cards) after geometry IDs stabilise. Work outwards from a building to its address and neighbour, street, nearby stop, district and city. Try a local library, street naming record, oral history collection, transport archive and sourced Wikidata leads. Check each historical claim against the underlying record.

Write short, different observations for ordinary houses on the same street. Explain why a shop faces a particular square or how a stop connects two districts. Check that the selected stop actually precedes the destination on the same trip. Straight-line distance does not establish a walking route or sight line. A missing fact is a research gap. Never invent history to fill a card.

## 7. Check and expand

Rebuild from the offline cache, compare the scene hash and verify the tile reconstruction. Compare reference views against the game, including ordinary roofs and a neighbouring block. Review night and day, a narrow viewport and a second district. Check labels, map links, story citations, loading, movement and the browser console. Use the camera and tile tools in [the municipal guide](MUNICIPAL.md) to record repeatable checks.

Report the achieved boundary, comparison views, checked sources, remaining estimates, build commands, performance and the next untested area. Preserve the previous release before [publishing](DEPLOY.md).

### Connected rail services

Trace the continuous path through switches from each boarding point to the
next. Preserve the operator calendar, track IDs, coordinate reference system
and evidence for pass times separately. Check platform sides and compare
both directions with the [rail guide](RAIL.md#ride-across-a-tiled-city).

For busy stations measure the lateral separation of parallel tracks and
check the approach at both ends. Record the source of each track assignment,
terminal staging, calendar exception and vehicle type. Reconcile domestic
and international train numbers before counting services. Test simultaneous
arrivals and opposing movements with the [multi-track guide](RAIL.md#parallel-platforms-and-service-types).

For [road level crossings](RAIL.md#road-level-crossings), inventory shared
rail and road vertices, approach directions, barriers and separate footways.
Group multiple tracks at the same road. Exclude grade-separated ways and
check the adjacent running line against imagery or mapped nodes. Record
unknown protection, route coverage, measurement date and access restrictions.

For [non-boarding trains](RAIL.md#non-boarding-demos), distinguish the
operator's service days, physical alignment, dispatch path and observed
times. Record gaps and inspect crossings before choosing a replay window.
