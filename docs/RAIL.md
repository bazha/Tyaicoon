# Rail station profiles

A city or area profile may set `rail_station_file` to a JSON file relative to
the profile. The normal build validates the file and embeds it as
`rail_station` in the version 1 scene and tiled manifest. Without the setting,
the scene has no rail station. A change to the file invalidates the build stage
that reads it. The scene works offline.

See [the fictional harbor example](../examples/harbor/rail-station.json).
The profile contains `version` 1, `id`, `name`, `source`, `sourceUrl`,
and an ISO `date` for the timetable. Record the source terms and the evidence
for estimated fields alongside the city profile.

`track` is an ordered list of WGS84 longitude and latitude pairs. Its order
defines direction 1. `stop` is a longitude and latitude pair on the track.
`side` is 1 or -1 relative to the directed track. Platform dimensions are in
metres. `color` is a six-digit hex color and `crowd` is the representative
number of people.

Each call has a string `number` and `destination`, local `arrival` and
`departure` in HH:MM:SS, a `direction` of 1 or -1, and boolean
`estimatedArrival` and `estimatedDeparture`. Allow at least 60 seconds of
dwell and avoid overlapping calls on the track. Preserve source times and mark
estimates explicitly. A joined tiled manifest uses `rail_stations` when it contains multiple distinct
profiles. Conflicting profiles with the same ID are rejected.

## Build and watch

Set `station_rail` to true to include the mapped rails in the area. Inspect the
railway way and platform separately from nearby bus stops. The timetable
provides movement along the reviewed centreline. It does not create track
geometry. Keep the stop within 3 m of that line with at least 44 m of track
on either side. Use a straight section through the doors. Allow 130 seconds
between one departure and the next arrival, including across midnight.
This clearance is for isolated station windows. Use connected services for parallel arrivals.

Run `./city build harbor --tiles`, then `./city preview harbor-tiles`. Look
near Alder Harbor and open the train board. Choose **Watch** on 951.
The local clock changes to 21 June 2026 just before the train arrives.
Check that the train slows to a stop, doors face the yellow edge, travellers
leave before others board and doors close before the train moves. Try
**Follow train** while it is visible. Moving the camera ends tracking.
Scrub outside the call and change the date to check for stray actors.
Build Orchard as a control with no station.

## Local choices

- Set `kind` to `origin` for boarding, `terminal` for alighting or `through`
  for both (default). Give terminal calls an `origin` for the board.
  Reserve estimated times for positioning when an endpoint has only one
  published time. Verify passenger timing against dwell for each layout.
- Set `crowd` from 0 to 36. People, luggage, exact stops, door cycles and
  motion are simulations. Describe uncertainty in `evidence` on the board.
- Omit `consist` for the two-car regional model. Use
  `{"style":"dmu","cars":1}` for the single 26.4 × 3 × 4.2 m railcar.
  Its optional dimensions are `length_m`, `width_m` and `height_m`. Keep
  the default length for the fixed passenger targets at ±6.5 m. Color
  overrides are `body`, `accent`, `roof`, `lower`, `door` and `windows`.
- Use `building` for the clickable station feature ID and `cameraOffset`
  for a local [x, height, z] view in metres. Check both travel directions,
  near and far, in desktop and phone layouts.

The nearest station owns the active platforms and crowds. Nearby trains
remain visible along their paths. Profiles and their calls remain in the base manifest, so measure
download size and selection cost as the city grows. The service ends at
the reviewed track boundary. Joining districts does not invent a connection.

The approach and departure model adapts [Zahhar's station motion](https://github.com/zahhar/Tyaicoon/blob/schaffhausen/game/src/station-trains.js)
under GPL-3.0-or-later. The [train body](https://github.com/zahhar/Tyaicoon/blob/schaffhausen/game/src/train-body.js)
informed the consist fields. Acceleration of 0.45 m/s², braking of 0.55 m/s²
and a 16 m/s cap are illustrative.

## Repeat a reviewed day

Set `repeatDaily` to true in the network input to simulate the same reviewed
passenger timetable on every local calendar date, including weekends. All
stations must share one source date. The board identifies the source day and
the simulated daily repeat. This option does not assert that real services run
on weekends or that their times are unchanged. Keep the original evidence and
record this assumption in the city profile. Watch, Ride and crossing replay
keep the clock on the selected date. Demonstrations remain explicitly dated.
Omit the option or set it to false to retain dated service only.

## Ride across a tiled city

Start with a connected sequence of railway ways. Check junctions, bridges,
gauge and platform positions against the map. Retain the source IDs and
service calendar with the city. Never interpolate a straight line between
isolated district profiles. The [fictional network test](../tests/test_rail_network.py)
shows the input for a version 1 rail day.

- Supply `gaugeMm`, named `tracks` of WGS84 pairs, `stations` as above and
  `services`. Each station's stop must be a vertex on every track it uses.
- A service has a unique string `number` for its `date`, a track key `line`
  and a list of station IDs in travel order. Use the same geometry for both
  directions. Each call belongs to one service. The network requires disjoint
  dwells on a platform and replaces the isolated approach clearance.
- Use `pass: true` with equal times for a timing point without passenger
  service. Flag estimated times. Use `regional: true` on a service and its
  calls for the two-car train on a line shared with single railcars.
  Optional `landmarks` add camera views by ID.

Run `./city preview PATH_TO_TILES --rail-network day.json` for an in-memory
preview. For a separate staging directory with the same tiles run
`python -m harness.rail_network day.json PATH_TO_TILES/scene.json --out STAGE/scene.json`.
Both paths validate call order, exact anchors and scene bounds, then replace
station data with the complete rail day. Keep the source manifest intact.

Select **Ride** on the board or add `&ride=NUMBER` to a scene URL. The camera
starts at 8× during the last minute of boarding or at the first modeled
through call. At the end the clock returns to 1×.
**Watch** stays at the selected platform. Manual camera input releases the
train. Check both ends, a through stop and a pass in portrait and landscape.
Verify a clear view of rail heads and sleepers in snow. Observe the complete
ride including tile changes and retest a scene without a railway.

The clock drives an acceleration, cruise and braking curve between calls.
During accelerated replay, scheduled public transport can use timetable
positions to keep the camera responsive. Track coordinates and calls grow
with coverage in the base manifest.
The renderer loads detailed corridor geometry in nearby cells only. There
is no signal dispatch, live train tracking or automatic cross-city transfer.

## Parallel platforms and service types

For a connected day, give a station a `tracks` array of signed lateral
metres in the station's fixed frame, for example `[0,-10,-20]`. Start at
zero and allow at least the platform width plus 3.3 m between centres.
Give every call a zero-based `trackIndex`. Reserve non-overlapping windows
on each track, including clearance for train length and approach. The
compiler rejects a missing track, a conflicting dwell or a pass during a
reservation. T1 on the board denotes index zero. Explain estimated track
labels in the station evidence.

Set `runningOffset` in metres on the service for a parallel running track.
Its sign follows the original named line, even for an inbound service.
The game eases into a platform over a modeled turnout. The same geometry
drives train positions, visible rails and camera tracking. Validate parallel
lines against local evidence and review meets with a clock sweep. Only
the six nearest journeys on phones or twelve on desktop are drawn. A
followed journey always retains its slot. Profiles without track assignments
continue to use a single track.

Use a service `family` and matching call family for door positions. The
available models are `620m` (one car), `ej` (regional), `ej575` (two decks),
`730ml` and `flirt` (three cars). Retain `regional: true` for multi-car
calls on a mixed platform. These are stylized vehicles. Cite the local
fleet and separate route evidence from any inferred vehicle assignment.
Check live counts, lighting, boarding, filtering and Ride in each direction.

## Road level crossings

Review each crossing as one physical site, including every adjoining running
line. Use the optional `crossings` array in a version 1 rail network file.
The same offline compiler validates both a staged manifest and the preview.
For example, the following fictional site requires a `quay` line with
the listed point as one of its WGS84 vertices.

```json
{
  "id": "quay-road", "name": "Quay Road", "grade": "level",
  "line": "quay", "point": [0.004, 0],
  "road": [[0.004, -0.001], [0.004, 0], [0.004, 0.001]],
  "width": 6.5, "barrier": "half", "walkers": 2, "walkSide": 1,
  "source": "https://example.org/quay-road"
}
```

Record an HTTPS evidence URL. The road follows the mapped centreline and
includes the exact track node once, between its ends. Width is the carriageway
in metres. Use `half` for two inbound arms, `no` for an unbarriered site
and `unknown` when the installation is unresolved. Both latter options
show warning signs only. Bridge and tunnel records are rejected. Only
include roads open to two-way motor traffic for this first implementation.

A site may specify `alignments` to replace schematic running offsets locally.
Each entry has a numeric `runningOffset` and a measured `point` on the same road
within 20 m of the reference. Review the modeled 300 m transition in both
directions, away from platform transitions. Inspect every actual approach
before assigning `walkers` (0–12). Relative to the ordered road in model
coordinates, `walkSide` selects +1 or -1 times the normal (dz, -dx).
`walkOffset` is the lateral distance and `walkLift` the local ground clearance
in metres. Keep the assumptions with the city.

The runtime intersects each directed train path with the crossing, inverts
the timetable motion at the front and rear clearance distances, and merges
close intervals for the local service date. A modeled warning starts 24 s
before entry. Arms descend after 4 s over 6 s. The last vehicle clears,
then a 3 s margin and 5 s lift precede road release. Consecutive reservations
with gaps up to 8 s stay closed. The schedule covers off-screen trains and
is sampled again on replay. Pedestrians allow time to finish crossing.
Cars beyond the line can exit. Approaching cars brake and queue in estimated
street traffic. If complete approaches are absent, substitute a short
estimated two-way flow on the supplied road, up to 100 m each way. Check
the vehicle handoff at the ends. For an asphalt approach missing in coarse
tiles, set `approachSurface` to true to place a terrain-following strip
beneath the detailed surface along that short road. Separate lane workers and public transport
do not yet receive these holds. Inspect their coverage before using a site.

Open a nearby landmark and use **Watch train**. Check both directions,
a paused arrival, release, a different date, an unbarriered site and an
overpass. Inspect `window.__viewer.camera.crossings()` and
`window.__viewer.camera.crossingTraffic()` for visible reservations,
people, paths and cars. Exercise the fictional regressions with
`node --test tests/level-*.test.js` in the game directory.

## Non-boarding demos

When evidence covers a route but leaves timetable or dispatch details open,
use a separate opt-in replay. Retain the source, date, missing information
and stock assumptions in the city. Where route accounts disagree, use only
the shared section. Review every bridge, turnout and path. Choose road-free
segments because demo trains do not reserve level crossings.

Add optional fields to the rail network input before compilation. This
fictional example assumes a dated passenger service on the same day and
an existing eastbound track with at least 21 vertices.

```json
{
  "demonstrations": [{
    "id": "port-demo", "label": "Container freight", "kind": "freight",
    "route": "West Junction → Port", "line": "eastbound", "end": 20,
    "cars": 10, "date": "2026-10-12", "start": "12:04:00", "duration": 480
  }]
}
```

The train travels from the first vertex through the inclusive zero-based
`end`. Keep both ends inside the section. Use a unique ID, a local clock
window within the day and 1–24 trailing vehicles of kind `freight` or
`sleeper`. Optional `highViewAfter` (0–1) raises the follow camera over
the next four percent of the run. Optional network `decks` entries have
two `ends` (existing WGS84 track vertices) and a `lift` in metres (0–10).
Review both directions on the resulting grade and 50 m transitions. The
correction applies within 14 m of the span axis, including parallel rails.

Compile and preview as above. Test `&ride=port-demo`, **Trackside**,
**Follow**, **Full train**, **Replay** and **Exit**. Inspect
`window.__viewer.camera.railway()?.demo`. Sample each run against the day's
passenger occupancy before accepting its window. Use `prepareDemo` and
`demoState` from `game/src/rail-demo.js` for repeatable geometry and timing.
The compiler validates structure and length. The city owns clearance checks.
Run `node --test tests/rail-{demo,freight,sleeper}.test.js` from the game.
