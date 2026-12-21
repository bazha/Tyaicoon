# Live weather

The [calendar](../game/README.md#seasons) gives each day its typical snow. A city can also show the snow that is really on the ground today. The browser asks the city's snow provider for a reading, and the reading replaces the calendar's snow while it is valid. A city without a provider, a stale or missing reading and an unreachable provider all leave the calendar in place. Only snow on the ground is read for now: snow falling, rain and fog are not.

## Providers

A city chooses one with `experience.weather.snow.provider`:

| Provider | What it reads | Needs | Limits |
|---|---|---|---|
| `synop` (default) | Snow measured at weather stations, from their SYNOP reports | The edge adapter [`deploy/live-snow.js`](../deploy/live-snow.js) | Mostly one report a day. A listed station can be absent from the feed for a day, or say nothing about snow, so list more than one. |
| `open-meteo` | Snow depth that weather models give for the exact point | Nothing on the server: the browser asks Open-Meteo | Modelled, not measured. Free for non-commercial use only. |

Both give the same reading: `time`, `depth` (cm), `cover` (0–1), `state` (`snow` or `clear`), `source` and `attribution`. The same rules apply to both. A fresh explicit zero clears the snow. A missing, stale or failed reading leaves the calendar. Pinned views and the polling interval are the same too. A provider is a small object in [`snow-report.js`](../game/src/snow-report.js) with `settings`, `request` and `read`. Another source takes one more such object and its name in the harness check (`harness/experience.py`).

## SYNOP: snow measured at stations

Synoptic weather stations report lying snow in section 3 (`333`) of their SYNOP messages. Most European stations do so in the 06 UTC report, some also at other main hours:

- `4E'sss`: E' is the state of the snow cover (code table 0975), sss its depth in centimetres (code table 3889). 997 is less than 0.5 cm, 998 a cover that is not continuous and 999 a depth that could not be measured.
- `3Ejjj` with a digit E: the state of ground without snow or measurable ice (code table 0901). This is an explicit zero.

The code tables are in the WMO Manual on Codes (WMO-No. 306), Volume I.1, FM 12 SYNOP.

A report with neither group says nothing about snow. It does not count as a zero.

Deutscher Wetterdienst republishes the SYNOP bulletins it receives over the WMO Global Telecommunication System as plain text on its [open data server](https://opendata.dwd.de/weather/weather_reports/synoptic/international/). There's a `gda01-synop-YYYYMMDDHHMM.txt` file every few minutes, covering about the last day. No registration is needed. DWD's [legal notice](https://www.dwd.de/EN/service/legal_notice/legal_notice_node.html) allows re-use of its open data under CC BY 4.0 with the source acknowledged. SYNOP reports are also core data that WMO members exchange without charge or conditions. The same directory also has the reports as BUFR. The text is simpler to read on the edge and carries the same groups.

[`deploy/live-snow.js`](../deploy/live-snow.js) reads these files on the edge. Install it like the [live vehicle feed](LIVE_TRANSIT.md#enable-it): as a Worker (`wrangler deploy deploy/live-snow.js --name CITY-snow`), or as a Pages Function that imports it. It needs no settings. The viewer sends the city's stations and window: `GET /api/snow?stations=12195,12295&hours=24`.

1. The adapter lists the directory. It reads the files received within the window in the hour after each main synoptic hour (`TERMS`, default 0, 6, 12 and 18 UTC, from ten minutes before the hour to `SLOT` = 60 minutes after it). The files of the first 20 minutes after each hour, where most reports arrive, are read first, newest first, and then the rest of the slots, newest first. So a station that reports snow once a day still has that report read when it is nearly a whole window old.
2. For each station and observation time, the report received last stands: a correction (`CCx`, `RRx`) replaces the report it corrects, also when it withdraws the snow group. Then the station's newest observation about snow within the window counts.
3. The stations are tried in the given order. The first with such a report gives the reading. A fresh explicit zero is a reading too: it clears the snow and the search ends there. A station whose reports are missing, older than the window or silent about snow is passed over.
4. Files older than the first station's newest report are passed over. Reading stops once every other file is read, or after `MAX_FILES` files (default 40, below the 50 requests a free Cloudflare Worker may make; `complete: false` says so). The answer is cached for `CACHE` seconds (default 1800). Each bulletin file is cached by Cloudflare for a day, because it never changes.

An answer, with illustrative values:

```json
{"version": 1, "time": 1768921200, "hours": 24,
 "source": "https://opendata.dwd.de/weather/weather_reports/synoptic/international/",
 "attribution": "Snow cover: Deutscher Wetterdienst (DWD), SYNOP reports, CC BY 4.0",
 "stations": [{"station": "12195", "status": "missing"}, {"station": "12295", "status": "snow", "time": 1768888800}],
 "reading": {"station": "12295", "time": 1768888800, "depth": 24, "cover": 1, "state": "snow", "group": "47024",
   "source": "https://opendata.dwd.de/…/gda01-synop-202601200609.txt",
   "attribution": "Snow cover: Deutscher Wetterdienst (DWD), SYNOP reports, CC BY 4.0"},
 "files": 3, "complete": true}
```

| Field | Meaning |
|---|---|
| `reading` | `null` when no station has a valid reading: the viewer keeps the calendar |
| `reading.station`, `.time` | the WMO station that gave it and the observation time (Unix seconds) |
| `reading.cover` | the share of the ground covered, 0–1; the viewer's snow amount |
| `reading.depth` | centimetres; 0 for ground without snow or less than 0.5 cm, `null` where only the cover is known |
| `reading.state` | `snow`, or `clear` for an explicit zero: ground without snow, or under 0.5 cm without a state |
| `reading.group`, `.source`, `.attribution` | the SYNOP group read, the file it came from and the licence line |
| `stations[].status` | `snow`, `clear`, `silent` (reports, none about snow), `stale` (only reports older than the window) or `missing` |

The cover comes from E': a quarter for less than half the ground (1 and 5), three quarters for at least half (2 and 6) and all of it for 3, 4 and 7–9. Where E' is missing or 0, the depth decides through the depth ramp below. A cover reported as not continuous (998) without a state is half. The observed state always wins over the depth.

### From depth to cover

A thin layer lies in patches, and a modelled one even more so: 1–2 cm in a model is usually patchy snow outside. Where nothing but a depth tells how much ground is white, [`snow-depth.js`](../game/src/snow-depth.js) ramps the cover:

| Depth | Cover |
|---|---|
| under 0.5 cm (`SNOW_TRACE_CM`) | 0, a clear reading |
| 0.5 cm | 0.25 (`SNOW_FIRST_COVER`) |
| 0.5–5 cm | rising linearly, e.g. 0.5 at 2 cm |
| 5 cm (`SNOW_FULL_CM`) or more | 1 |

The ramp is used for all of Open-Meteo's readings, and for SYNOP only where the state E' is missing or 0 (ground mostly covered with ice).

Settings, all optional: `FEED` (another directory in the same text format), `ATTRIBUTION`, `CACHE`, `ORIGINS`, `STATIONS` and `HOURS` (used when a request names none), `TERMS`, `SLOT` and `MAX_FILES`. A city with another source of snow observations writes the same JSON.

## Open-Meteo: modelled snow for one point

[Open-Meteo](https://open-meteo.com/en/docs) serves a point's current `snow_depth`, the snow depth on the ground in metres. The value comes from weather model data: the default `best_match` combines DWD ICON, NOAA GFS and ECMWF IFS with high-resolution regional models where they exist. Current conditions are based on 15-minute model data, interpolated from hourly data outside central Europe and North America. The answer's `current.time` is the moment the value is valid for. The API answers with `Access-Control-Allow-Origin: *`, so the browser asks it directly:

`GET https://api.open-meteo.com/v1/forecast?latitude=53.8441&longitude=22.9766&current=snow_depth&timezone=GMT`

```json
{"latitude": 53.84405, "longitude": 22.976593, "current_units": {"time": "iso8601", "interval": "seconds", "snow_depth": "m"},
 "current": {"time": "2026-12-21T18:30", "interval": 900, "snow_depth": 0.00}}
```

The [depth ramp](#from-depth-to-cover) gives the cover. A depth under 0.5 cm, including 0, is an explicit zero. A missing value, another unit or an error is no reading.

The [terms](https://open-meteo.com/en/terms) allow the free API for non-commercial use only, under 10,000 calls a day, 5,000 an hour and 600 a minute. Those limits apply to each viewer, because the browser makes the call. At the default interval a viewer makes 48 calls a day. Commercial sites need an API key and the customer endpoint, which can be set as `url`. The data is licensed under [CC BY 4.0](https://open-meteo.com/en/licence). A link to Open-Meteo must stand next to where the data is shown. The default attribution, "Weather data by Open-Meteo.com" linked to https://open-meteo.com/, goes into the credits.

## Enable it

### SYNOP

Pick stations near the city with the SYNOP station list ([WMO OSCAR/Surface](https://oscar.wmo.int/surface/)), then check that they appear in the feed and report the snow groups. A national service may send a station's report late, or not at all on some days, so list a second station. For example, a city in north-eastern Poland might list Suwałki (12195), then Białystok (12295). Add the feed to the area or city profile:

```json
"experience": {
  "weather": {"snow": {"url": "/api/snow", "stations": ["12195", "12295"], "hours": 24, "interval": 1800,
    "attribution": "Snow cover: Deutscher Wetterdienst (DWD), SYNOP reports, CC BY 4.0",
    "source": "https://opendata.dwd.de/weather/weather_reports/synoptic/international/"}}
}
```

`url` may be relative to the site. `stations` lists one to eight WMO numbers, in the order they are tried. `hours` is how long a reading stays valid after its observation, 24 by default. It also bounds the reports searched. `interval` is the polling period in seconds: 1800 by default, at least 300. `attribution` and `source` go into the credits. Rebuild. The build fetches nothing.

### Open-Meteo

```json
"experience": {"weather": {"snow": {"provider": "open-meteo", "hours": 3}}}
```

`lat` and `lon` choose the point and default to the centre of the scene. `url` defaults to `https://api.open-meteo.com/v1/forecast`. `attribution` and `source` default to Open-Meteo's. `hours` and `interval` work as above. The model's current value is always recent, so a short window such as 3 hours drops an old answer quickly.

## What the viewer does

[`snow-report.js`](../game/src/snow-report.js) asks the provider on opening and then every `interval`. It sets the reading's cover with `setWeather` from [weather.js](../game/src/weather.js), so the roofs, ground, trees and ice follow it as they follow the calendar. `weatherReport()` returns the reading in place (time, depth, source and attribution; the station for SYNOP, the point and `modelled: true` for Open-Meteo), or `null` while the calendar shows.

- The reading holds only while it is valid: up to `hours` after its observation. A timer at that moment brings the calendar back, also in a scene without a city clock and between polls, and even if the provider cannot be reached.
- An answer with `complete: false` and no reading (the adapter ran out of requests) does not end a reading that is still valid. Any reading, a fresh explicit zero included, takes effect at once.
- It holds only while the clock is live, which is the default on opening. A clock moved to another hour or day shows the calendar until **Now** is pressed.
- Pinned views keep the calendar: `?season=`, `?snow=`, `?date=`, `?time=`, screenshots (`?shots=1`), benchmarks and survey mode. `?weather=calendar` turns the live reading off.

The offline tests use synthetic bulletins in DWD's layout, `game/tests/fixtures/synop-snow/`: an explicit zero, snow, a missing, silent and stale station, a correction and one that withdraws the snow group, a daily report read within the request budget, wind in knots and radiation groups that look like snow groups. Synthetic Open-Meteo answers in `game/tests/fixtures/open-meteo-snow/` cover snow, a thin layer on the ramp, a trace, an explicit zero, a missing value, another unit and an error.
