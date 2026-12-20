# Live transit

A scene with a GTFS timetable can also show where the buses and trams really are. The browser polls a small JSON feed of vehicle positions. Each reported vehicle is matched to a scheduled trip. The trip is then drawn from its own plan, delayed by the difference between the report and the timetable. The vehicle keeps its lane, its stops, its body and the yield rules. Raw coordinates are never drawn.

## Enable it

1. Find the city's GTFS-Realtime VehiclePositions feed. Record its licence and attribution like any other source. The trip IDs should come from the same GTFS as `transit.file`. A feed with route numbers only also works, with weaker matching.
2. Serve the feed as JSON from the same site. [`deploy/live-vehicles.js`](../deploy/live-vehicles.js) reads the protobuf on the edge and keeps the vehicles inside a box. It answers with `{version: 1, time, attribution, vehicles: [{id, label, trip, start, route, lat, lon, bearing, speed, time}]}` and caches the answer for `CACHE` seconds, so one upstream request serves every viewer. It has no dependencies.
   - The proxy answers configuration and feed errors (a missing or malformed `BBOX`, a bad `ROUTE_PATTERN`, an unreachable feed) with a 502, the reason and the CORS headers. It accepts `?bbox=west,south,east,north`, cut to its own box.
   - As a Cloudflare Worker: `wrangler deploy deploy/live-vehicles.js --name CITY-live --var FEED:URL --var BBOX:W,S,E,N --var ATTRIBUTION:TEXT`, optionally with `ORIGINS:https://your.site`, `CACHE:15` and `ROUTE_PATTERN`. `ROUTE_PATTERN` is a regular expression whose first group reads the route from the trip id, for feeds without `route_id`, for example `^[^:]+:([^:]+):` for `2026-12-20:166:NdS:4:1007`. Route matching then still works on a day whose trip ids differ from the scene's timetable.
   - As a Pages Function: put `functions/api/vehicles.js` next to the published folder. It imports the module and passes the settings as `env`, as in the example below. `wrangler pages deploy` publishes it with the site.

     ```js
     import feed from '../../tyaicoon/deploy/live-vehicles.js';
     const settings={FEED:'https://example.org/vehicles.pb',BBOX:'20.99,52.20,21.04,52.26',CACHE:'15',ATTRIBUTION:'…'};
     export const onRequestGet=context=>feed.fetch(context.request,{...settings,...context.env},context);
     ```

   Any other service that returns the same JSON also works. A city adapter for a feed that is not GTFS-Realtime writes the same JSON. Two fields help where the operator has them:
   - `start`: the start of the trip under way, in seconds of the service day (GTFS-RT `start_time`). It picks the right trip of a GTFS block when the feed names the vehicle's next trip.
   - `delay`: the operator's own delay in seconds, late positive. The viewer uses it where the position agrees within 3 minutes and keeps the delay derived from the position otherwise. The inspection says which one it shows.
3. Add the address to the area's `transit` object. Rebuild.

   ```json
   "transit": {"file": "…", "date": "…", "url": "…", "terms": "…",
     "realtime": {"url": "/api/vehicles", "interval": 15, "attribution": "Positions: …", "source": "https://…",
     "onByDefault": false, "hideUnreported": false}}
   ```

   `url` may be relative to the site. `interval` is in seconds and defaults to 15. The viewer uses the feed only with `?live=1`, unless `onByDefault` is true; see the limits below before turning it on. `hideUnreported` is described below. The scene keeps `url`, `interval`, `attribution`, `onByDefault` and `hideUnreported` under `liveTransit.realtime`. The timetable carries `routes` (GTFS route_id → [name, mode]) for route matching. `source` and `attribution` are added to the scene's source register. The build fetches nothing from this address.

## What the viewer does

- The feed is used only while the clock is live, which is the default on opening, and only with `?live=1` or `onByDefault`. It is skipped with `?live=0` and in screenshot runs (`?shots=1`). A clock moved to another hour shows the timetable.
- Matching works in this order:
  1. The trip ID, with or without a leading `YYYY-MM-DD:` service date. This lets the feed of another day of the same timetable match.
  2. The route: the feed's `route_id`, looked up in the timetable's `routes`, so a bus line and a trolleybus line with the same number stay apart. A feed that sends route names is matched by name only where that name belongs to one mode. The viewer takes the trip whose schedule puts it nearest in time at the reported point, within 20 minutes.

  A reported heading (bearing, when the vehicle moves) rules out a shape more than 75 degrees off it, which keeps a vehicle off the other direction of a two-way street. A vehicle keeps the trip it had at the previous report while that trip still fits. A report counts only within 60 m of the trip's shape and inside the calls the trip has in the scene, or up to 300 m before the first one: a vehicle waiting at its terminal counts as on time until its departure. Every pass of the shape near the report is tried, so a loop that passes a place twice is matched on the pass nearest its schedule. Where the timetable has GTFS blocks, the other trips of the named trip's block are candidates too: a feed may already name a vehicle's next trip while it finishes the current one. A network slice may cut a GTFS trip into pieces `id#n`. Each trip takes at most one vehicle. Reports older than two minutes are ignored. Trips continued from the previous service day (`previous-day:`) match too, so night vehicles keep their reports after midnight.
- Public transport is never dropped. An unmatched trip stays on the timetable, so a vehicle with a gap in its reports keeps running. With `hideUnreported`, for a city whose feed is known to be complete, trips of a mode the feed reports are drawn only when matched; other modes, such as the metro, keep the timetable. A stale or unreachable feed falls back to the timetable for everything.
- The viewer asks only for the box around the camera target within the vehicle draw distance (`?bbox=`, rounded outward to 0.01°). Phones (the low and minimal profiles) poll at most every 30 s (`liveTransitMinInterval`).
- A new report does not move a vehicle at once. The drawn delay eases toward the new one at half a second per second, and a change of more than two minutes is applied at once.
- Inspecting a vehicle shows the reported vehicle, the source and its delay ("2 min late", "matched by route", "delay reported by the operator" or "estimated from the position").
- The stop board shows predicted times apart from scheduled ones: `00:12 (sched. 00:10)`, or `00:10 (live)` for a reported trip on time. A bus whose scheduled time has passed stays on the board while its predicted time is to come. Departures without a report are scheduled times, as before.

An offline example is `game/tests/fixtures/live-night-line.json`: a fictional night line whose 23:50 trip runs past midnight, reported at 00:05 with the operator's delay and the trip's start.

## City adapters

The viewer reads one small JSON format. Whatever a city has is turned into it on the edge by an adapter. `deploy/live-vehicles.js` holds the shared half, `serve(read)`, which handles CORS, the shared cache, the requested box and the errors. An adapter supplies only `read`:

```js
import {serve, inBox} from '../live-vehicles.js';
export default serve(async ({env, box, config}) => ({time, source, vehicles, trips}));
```

`read` gets the Worker or Pages Function settings (`env`), the box asked for (`box`, already cut to `BBOX`) and `config` (`{bbox, seconds, routePattern}`). It returns the fields below. A thrown error becomes a 502 with its message, and an error with `configuration: true` becomes a configuration error. `version`, `attribution` and `bbox` are added.

| Field | Required | Meaning |
|---|---|---|
| `version` | yes | `1` |
| `time` | | Unix seconds of the feed |
| `vehicles[]` | yes | one per reported vehicle inside `box` |
| `vehicles[].lat`, `.lon` | yes | WGS 84 degrees |
| `vehicles[].time` | | Unix seconds of the measurement; reports older than 2 minutes are ignored |
| `vehicles[].trip` | | GTFS `trip_id` of the same timetable as the scene, with or without a `YYYY-MM-DD:` prefix |
| `vehicles[].start` | | start of the trip under way, seconds of the service day |
| `vehicles[].route` | | GTFS `route_id`, or a route name where it is unique to one mode |
| `vehicles[].delay` | | the operator's delay in seconds, late positive |
| `vehicles[].bearing`, `.speed` | | degrees clockwise from north, m/s |
| `vehicles[].id`, `.label` | | the vehicle's id and the name shown on inspection |
| `trips[]` | | trip updates: predictions without a position |
| `trips[].trip` | yes | GTFS `trip_id`, as above |
| `trips[].date` | | the trip's service day, `YYYY-MM-DD` (GTFS-RT `start_date`) |
| `trips[].start` | | start of the trip, seconds of the service day |
| `trips[].delay` | | predicted delay at the next stop, seconds |
| `trips[].cancelled` | | `true`: the operator cancelled the trip |
| `trips[].skipped` | | GTFS `stop_id`s the trip will not call at |
| `trips[].skippedSequences` | | skipped stops named only by `stop_sequence`; kept apart and not used (see below) |
| `tripsTime` | | Unix seconds of the trip updates, when they come from another source than the positions |

`liveFeedProblems(json)` in `game/src/transit-live.js` checks this contract. The viewer rejects a feed with problems and keeps the timetable. Run it in an adapter's own tests.

Two adapters come with the engine:
- **GTFS-Realtime**, the default export of `deploy/live-vehicles.js`. It reads `FEED` (VehiclePositions) and, optionally, `TRIP_UPDATES`. Trip updates are not cut to the box, since they carry no position. Only trips with a stop time within an hour before and two hours after now are kept: the delay at the next stop with a prediction, cancellations (`CANCELED`, `DELETED`), skipped stops and the service date. Updates older than `TRIP_UPDATES_MAX_AGE` seconds (default 300) are dropped. If the trip updates fail or are too old, the vehicles are still served, with `tripsError`.
- **An operator's own CSV**, `deploy/live-adapters/operator-csv.js`. Its format is fictional, shaped like the files some operators publish: coordinates ×10⁶, times in seconds since local midnight, the operator's delay and the trip's start. Settings: `FEED`, `TIME_ZONE` and `ROUTE_IDS` (mode → GTFS `route_id` prefix). Its test (`game/tests/live-adapter-csv.test.js`) matches the CSV against the fictional night line. A city with such a file copies this adapter and changes the column names.

What the viewer does with trip updates:
- **Service day.** An update with a `date` applies only to the run of that day, by the clock's local date: a timetable trip on today's run, a previous-day copy (an overnight run) on yesterday's. The timetable may be a representative day, so its own date is not compared. A cancellation for tomorrow never applies today.
- **Age.** Updates older than two minutes by `tripsTime` are not used, whatever the age of the positions.
- **Skipped stops** are compared by stop id only. A skip named only by `stop_sequence` cancels no platform: the timetable keeps no sequence numbers.
- **A vehicle report wins** over a prediction for the same trip.
- **A predicted trip without a vehicle** runs at its delay, and its inspection says "Predicted by the operator (no vehicle position)".
- **A cancelled trip is not drawn.** On the stop board it reads `00:30 cancelled`, as a departure at a skipped stop does.

## Limits

- The lane simulation keeps running scheduled trips at their timetable time. A delayed live vehicle is drawn from its plan, not from the simulation. Cars therefore yield to its scheduled position, not its drawn one. The simulation takes the timetable once and rebuilds every driver when it changes, so a trip cannot leave it for as long as it is live without resetting the street. This is why the feed is off unless asked for (`?live=1`) or turned on per area (`onByDefault`).
- Between reports a vehicle moves on its plan. It may dwell or move a little differently from the real one until the next report.
- A trip outside the scene's service day cannot be drawn: a trip added on the day, or a timetable from another day type with only route matching. The viewer draws the vehicles it can match and says nothing about the rest.

Checks: `node --test game/tests/transit-live.test.js game/tests/live-vehicles-feed.test.js` (fictional line and feed).
