# Live weather

The [calendar](../game/README.md#seasons) gives each day its typical snow. A city can also show the snow that is really on the ground today. The browser asks the city's snow provider for a reading, and the reading replaces the calendar's snow while it is valid. A city without a provider, a stale or missing reading and an unreachable provider all leave the calendar in place. A city with a [whole weather report](#the-weather-report) can also show [rain, wet streets, fog, snowfall and overcast light](#rain-and-street-surfaces).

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

## The weather report

Besides snow on the ground, a city can follow a whole weather report: temperature, the current conditions, precipitation, visibility, wind and cloud. [`weather-report.js`](../game/src/weather-report.js) defines its shape, shared by every provider. The viewer keeps the fields that are valid (`liveWeather()` in [weather.js](../game/src/weather.js)) for the [weather button](#the-weather-button). Current conditions and cloud cover also drive the street view. The snow in `liveWeather()` is always the snow on the map, with its source: the snow block's reading where a city has one, and none while the calendar shows.

### Shape

Every field is optional. Each carries its own `time` (Unix seconds: the observation time, or the time a model value is valid for) and `from`, a key into `sources`. A source names its `provider`, whether it is `modelled`, the `fields` it fills, `station` (any identifier, such as `00101` or `vilniaus-ams`) or `lat`/`lon`, `source` and `attribution`. A field may set `modelled` itself where one source mixes both. Units are fixed, so the answer carries no unit strings.

A synthetic example from placeholder station 00101:

```json
{"version": 1,
 "sources": {"s": {"provider": "report", "modelled": false, "station": "00101",
   "fields": ["temperature", "conditions", "precipitation", "wind", "cloud", "snow"],
   "source": "https://example.org/weather", "attribution": "Synthetic"}},
 "temperature":   {"value": 1.2, "time": 1768932000, "from": "s"},
 "conditions":    {"value": "rain", "raw": "synthetic:rain", "time": 1768932000, "from": "s"},
 "precipitation": {"rate": 0, "period": 3600, "time": 1768932000, "from": "s"},
 "wind":          {"speed": 3, "direction": 320, "gust": 9, "period": 3600, "time": 1768932000, "from": "s"},
 "cloud":         {"cover": 1, "time": 1768932000, "from": "s"},
 "snow":          {"depth": 0, "cover": 0, "state": "clear", "time": 1768888800, "from": "s"}}
```

| Field | Members | Units |
|---|---|---|
| `temperature` | `value` | °C at 2 m |
| `conditions` | `value`, `raw`, `type`, `intensity`, `shower` | one of `clear`, `partly-cloudy`, `cloudy`, `fog`, `drizzle`, `rain`, `sleet`, `snow`, `hail` and `thunderstorm`, the most significant now; `raw` is the source's own code, e.g. `wmo:61` or `meteo-lt:rain`. With a precipitation word, `type`, `intensity` and `shower` may say exactly what is falling now, e.g. `freezing-rain` for WMO 66 or `hail` for 99. `type` must belong under the word |
| `precipitation` | `rate`, `type`, `intensity`, `shower`, `period` | mm/h of liquid water: the total over the preceding `period` seconds divided by its length; `type` is one of `rain`, `drizzle`, `snow`, `sleet`, `freezing-rain`, `freezing-drizzle` and `hail`; `intensity` is `light`, `moderate` or `heavy` |
| `visibility` | `value` | m |
| `wind` | `speed`, `direction`, `gust`, `period` | m/s at 10 m; degrees the wind blows from (0 north, 90 east), left out when calm or variable; `gust` is the maximum over `period` |
| `cloud` | `cover` | 0–1 |
| `snow` | `depth`, `cover`, `state` | snow lying on the ground, as in the snow reading: cm, 0–1, `snow` or `clear`. Falling snow is only in `conditions` and `precipitation` |

### Rules

- **Absent is unknown, zero is a reading.** A field that is absent leaves the calendar in place for it. `snow: {depth: 0, cover: 0, state: "clear"}` clears the snow, `wind: {speed: 0}` is calm and `cloud: {cover: 0}` is a clear sky. `precipitation: {rate: 0}` says nothing fell over its `period`. It does **not** mean that nothing is falling now. See the next rule.
- **What is falling now** is decided by `fallingNow(report)`. The total is an average over the preceding interval: it can be 0 just after rain has started, and above 0 after the sky has cleared. So the `conditions` word, which describes the moment of its `time`, decides whenever there is one. A precipitation word (`drizzle`, `rain`, `sleet`, `snow`, `hail`, `thunderstorm`) means falling and any other word means not falling, whatever the total. The kind comes from the word's own `type`, `intensity` and `shower`, also when the interval's total is 0. Without them, the precipitation's `type` refines the kind when there was a total of the same family, such as `freezing-rain` under `rain`. Only without `conditions` does a positive `rate` count as falling. For example, Vilniaus AMS reported `conditionCode: "rain"` with a zero hourly `precipitation` at 07:00 UTC on 21 December 2026, so rain was falling.
- **Each field is checked on its own.** A field is dropped if a value has the wrong type, is out of range or is an unknown word, if its `time` or `from` is missing, or if its source does not list it in `fields`. The rest of the report stays. `conditions: fog` needs no `visibility`. A source that does not measure distance leaves `visibility` out of its `fields`.
- **Each field expires on its own**, `hours` after its `time`. By default that is 24 hours for snow and 3 for the rest. A field from more than an hour ahead is dropped. The viewer sets a timer for the earliest expiry, so every field drops on time, also between polls and without a city clock.

### Providers

| Provider | What it gives | Needs |
|---|---|---|
| `report` (default) | any service answering this JSON, such as a city's own Worker | `url`, relative to the site or absolute; optional `station`, sent as `?station=` |
| `open-meteo` | every field, modelled, for one point in one request (`current=temperature_2m,…,snow_depth&wind_speed_unit=ms`). The rate is the 15-minute amount × 4. `weather_code` gives `conditions` with its type, intensity and showers. Where the code says none, the type of a nonzero amount comes from `rain`/`showers`/`snowfall` | nothing; `lat`/`lon` default to the scene's centre. Same terms as the snow provider |

The snow providers declare `fields: ["snow"]`, and `fromSnowReading` turns their reading into a report with only `snow`. A city with only `experience.weather.snow` works as before. A city with only `experience.weather.report` takes its snow from the report. Where both are set, the snow block gives the snow, so a city can pair observed snow with modelled everything else.

```json
"experience": {
  "weather": {"report": {"url": "/api/weather", "station": "vilniaus-ams", "hours": 2, "interval": 900,
    "attribution": "Lietuvos hidrometeorologijos tarnyba (Meteo LT), CC BY-SA 4.0",
    "source": "https://api.meteo.lt/"}}
}
```

`hours` is one number for every field, snow included, or an object such as `{"snow": 24, "other": 3}`. `interval` is the polling period, 1800 s by default and at least 300. `attribution` and `source` go into the credits. The harness (`harness/experience.py`) checks the block. No edge adapter in this repository produces the report from SYNOP yet: the SYNOP adapter gives snow only.

Relative report URLs resolve against the viewer's location by default.

## Rain and street surfaces

A city with `experience.weather.report` uses the existing report without another request or a scene rebuild. The panel and [rain renderer](../game/src/rainfall.js) share the same decision about what falls now. A light rain observation starts the drops even with a zero hourly total. A clear observation stops them even after a wet hour. Drizzle and freezing rain use liquid streaks. Sleet splits the intensity between drops and flakes and wets the paving. Hail has no particle layer. Precipitation never changes the reported ground depth.

The water film is simulated. A known liquid interval can initialise it when the player opens a clearing view. An untyped interval alone cannot tell whether the ground got wet after snow. Once rain stops the film loses one full unit over twenty minutes of elapsed time, independent of the city clock. Repeating the same observation at a later time does not add another layer. Losing the entire report restores the seasonal view. Paved streets, bridges and squares darken and catch highlights from sky and existing street lights. Nearly level paving collects shallow [puddles](../game/src/wet-surface.js). Low spots are synthetic and fixed in world coordinates, so a puddle can cross a tile boundary and recede from the edges as the street dries. Steep surfaces shed the water and distant views lose the fine pattern. Snow masks the standing water on uncleared surfaces.

Puddles reflect the current sky gradient, direct highlights and street lights. A reflected view ray samples the existing lamp field for this street or bridge deck at an estimated six-metre lamp height. A repaint blends both fields. The approximation omits mirrored buildings, vehicles and shelter. There is no second camera, new texture, extra draw or per-tile simulation. Inspect both daylight and night at street level. A bridge's lights should stay on its own deck.

Cloud cover changes the horizon, sky and sun glow and redistributes direct light into diffuse fill over two seconds. A supplied radiation profile already accounts for clouds, so the direct and diffuse measurements keep their values. At night the existing lighting takes over. Without cover, cloudy or rainy conditions give an estimated sky. Zero cloud cover is respected.

### Fog, wind and falling snow

A fog observation thickens the normal distance haze even without a visibility measurement. Where a station provides visibility, the effect increases smoothly below 2,000 m and reaches full strength by 200 m. These are rendering choices. The actual field in metres remains visible in the panel. Humidity and cloud alone do not imply fog. The view takes up to two seconds to clear. The foreground stays readable, and the extra haze fades toward a top-down or strategic view. Survey mode retains its own fog settings. A device profile with tighter limits already in effect can show less change.

Wind direction is the bearing the wind comes from. Westerly wind carries rain and snow east. The renderer smooths changes and limits horizontal drift to 6 m/s. The panel retains the reported speed. A calm, variable or missing wind gives no preferred direction.

[Falling snow](../game/src/snowfall.js) uses the current conditions independently of ground snow. A storm can start before accumulation, and deep snow can remain on a clear day. A phone draws at most 720 flakes from one reusable 8,640-byte position buffer. Larger profiles allow 2,100. Sleet uses both layers at half intensity, up to two draws in total. Both stop at the same overview distance and remain unallocated with reduced motion. Fog uses the existing scene fog with no extra render pass. These visual effects do not change simulation or tile loading.

### Lightning, tree motion and changing cover

A current thunderstorm can produce a [simulated lightning bolt](../game/src/thunderstorm.js). The report supplies no strike location or time. The first bolt appears after 1.5 seconds and later bolts are 12–22 seconds apart. Each fades within 0.8 seconds and uses one transparent draw during the strike. Night and haze attenuate the glow. Reduced motion suppresses lightning.

[Nearby branches and leaves](../game/src/tree-wind.js) move downwind. Their roots stay fixed. Motion fades between 80 and 180 metres from each tree and shuts off in an overview. The shader shares one wind vector and clock across streamed tiles. The phone profile updates them at most 15 times per second. Trunks, distant billboards and shadows stay still. Reduced motion stops tree movement.

[Surface cover](../game/src/snow-pack.js) changes on the ground and roofs independently of water ice and the reported depth. The first fresh snow reading sets the surface immediately. Later positive changes ease toward the new reading at one full scale per 45 seconds. A reported zero clears cover immediately, even in a snow shower. Repeated polls do not restart a transition.

If fresh air temperature is available but ground snow is missing, automatic mode can estimate coverage starting from the seasonal calendar. At or below freezing, current snowfall adds up to 35 percentage points per hour, scaled by the particle intensity. Above 1 °C cover melts at four points per degree per hour, capped at 50 points per hour. This illustrative model runs during viewing, skips long pauses and stores no history. Losing temperature restores the calendar. Manual overrides take priority over automatic estimates. **Simulated cover** shows the rendered percentage separately from station readings. Ground cover alone never starts precipitation.

During thaw the shader reuses the sun shadow already calculated for lighting. Illuminated patches recede faster and snow lingers behind buildings and trees. Contrast builds from the amount lost, tapers with the remaining cover and ends at the measured target. Sun angle and direct intensity attenuate it in low light. At night or without cascades this additional bias vanishes. The model uses the current shadow footprint and retains no per-pixel exposure history. It never writes to the station reading, manual cover or water ice.

### Driving in bad weather

Near the camera the simulated cars drive by the weather shown ([`driving-weather.js`](../game/src/driving-weather.js)): a lower target speed, more time to the car in front, slower starts and gentler braking. In full effect:

| | Speed | Time gap | Acceleration | Braking |
| --- | --- | --- | --- | --- |
| Wet paving | -10 % | +10 % | -10 % | -15 % |
| Snow or freezing rain on the carriageway | -30 % | +30 % | -35 % | -45 % |
| Heavy rain in the air | -5 % | +5 % | | |
| Fog of 200 m or less | -12 % | +20 % | | -10 % |

The worse surface and the worse visibility count, and the two add up. The speeds are the low end of what the [US Federal Highway Administration](https://ops.fhwa.dot.gov/weather/roadimpact.htm) reports for city streets and, for fog, for motorways. The other columns are estimates.

The effect of water follows the water film, so it ends as the street dries. Snow covers the road within three minutes of the first flakes and is gone twenty minutes after the last ones. Snow that lies on the ground does not count, since the streets are drawn cleared, and neither does the snow slider. Drivers get used to a change within some seconds, without any car being moved or placed again. A city without a report, or with its clock pinned, drives as on a dry road.

It changes how cars drive, not how many there are. It is no measured congestion. Cars beyond the lane simulation keep their speed.

Buses and trolleybuses, near the camera and far from it, follow the same four numbers (`busPace`). On each leg the bus takes the time it would need with a top speed of 50 km/h and 1 m/s² at both ends on a dry road, lowered as above. Where the timetable gives it at least that long, nothing changes. On faster legs it gets late, and it makes up for it, at most a quarter faster than planned, where the timetable has time to spare. Once the weather has cost it 45 s it drives at the pace of the timetable again, so that it does not fall behind for good. It stops everywhere, keeps more distance to the bus in front, and does not drive faster than that top speed to catch up after a queue either. Arrival times in the panel stay those of the timetable. Trams keep their timetable. So does a trip that a live feed reports, on time or late: its position has the weather in it already.

### Repeatable preview

Open a game scene with `?rain=dry&time=14:00` and use **Weather → Sky**. This opt-in preview works on the offline examples too. Keep the camera still and compare these choices, then check a street at night.

| Query value | What to check |
| --- | --- |
| `dry` | Dry paving and normal lighting |
| `cloudy` | Softer shadows and sky, dry paving |
| `light` | Sparse streaks with darkening streets |
| `heavy` | Denser rain, readable markings and roof shapes |
| `drying` | Puddles shrink and disappear, followed by the remaining wet film after about 26 seconds |
| `fog` | Distant buildings fade while the nearest block remains legible |
| `snow` | Snow falls in calm air. The ground cover setting stays unchanged |
| `flurry` | Dense snow drifts east in a westerly wind |
| `sleet` | Flakes and streaks fall over wet streets |
| `windy` | Rain blows east in a westerly wind |
| `storm` | Rain, wind and intermittent lightning |
| `breeze` | Nearby trees move east without rain |
| `settling` | Snow falls and covers an initially bare surface over 28 seconds |
| `thaw` | Start at 90% when opened directly. Compare a sunlit plaza with the shaded side of the same block |

Switching directly between **Snow build-up** and **Thaw** continues from the current amount. Moving the snow slider or choosing a season ends the animated cover preview. These choices are synthetic. **Automatic** clears the sky preview and respects manual season or snow settings. **Use live weather** clears all manual settings. A pinned clock returns to the calendar. No preview is enabled by default for a city without a report.

Use `&profile=low&perf=loop` for paired phone-profile runs. The first shower allocates one shared line buffer (720 streaks, 17,280 bytes on lean profiles, 2,100 streaks otherwise). Rain uses a single draw and stops drawing in dry weather or beyond 1,700 m. Repeated showers reuse the buffer. Reduced motion keeps the lighting and wet surfaces without allocating streaks. Compare the same clock, traffic settings and camera, and report hardware results separately from emulation.

## The weather button

A city with `experience.weather.report` or an explicit rain preview gets one more icon in the right-hand column of the game view, under the graphics icon. It shows the current conditions word as an icon (moon instead of sun at night) and the rounded temperature. An unknown temperature is left out, and without any live field the icon is a plain cloud. A city without a report gets no button, and its snow follows the snow block or the calendar as before.

The button opens a panel beside the column. The map stays visible and responds at once.

- **Mode:** *Live weather*, *Seasonal calendar* (with the reason: no live report, or a view pinned to the calendar) or *Manual setting*. While the map's snow follows the calendar but other fields are live, the panel says so.
- **What the report gives:** the weather now in one word, temperature, wind, visibility and the ground snow reading before any visual interpolation. The word comes from `weatherNow` in weather-report.js, which decides as [`fallingNow`](#rules) does. It uses the conditions word when there is one. Otherwise it uses what falls by the precipitation field, and when nothing is known to fall it uses the sky from the cloud cover. It adds *light*, *heavy* and *in showers* where known. The icon, the accessible label and the row all use that one decision, and the row carries the source and time of the field that decided. Fields the report does not give are left out, never shown as zero.
- **Sources:** each source's station or provider, whether it is observed or modelled, how long ago its newest field was valid and its attribution, linked to its `source`. With two sources (observed snow beside modelled weather), each row carries the number of its source.
- **Map effects.** Wind moves nearby trees and carries rain and snow. Fog, cloud lighting and ground snow reflect the report. Street wetness is simulated. The sky selector can preview a different condition while keeping the report labelled separately.
- **Manual controls:** the season (*Calendar* or one of the four: a typical day of it, as with `?season=`) and the snow cover (0–100%). A manual setting lights the button amber and stands until **Use live weather** (or **Back to the calendar** in a pinned view) ends it. Live readings keep arriving underneath and show at once when it ends. A season chosen here does not end the live report: only a change of the city's own season does.

The panel is a non-modal dialog. **Esc** or the close button returns focus to the weather button, and the map's own keys stay with the map while the panel has focus. The texts are in [`hud/weather-text.js`](../game/src/hud/weather-text.js), in one table. A host in another language replaces them before the viewer starts, with `Object.assign(weatherText, {...})`.

## What the viewer does

[`snow-report.js`](../game/src/snow-report.js) asks the provider on opening and then every `interval`. It sets the reading's cover with `setWeather` from [weather.js](../game/src/weather.js), so the roofs, ground, trees and ice follow it as they follow the calendar. `weatherReport()` returns the reading in place (time, depth, source and attribution; the station for SYNOP, the point and `modelled: true` for Open-Meteo), or `null` while the calendar shows.

- The reading holds only while it is valid: up to `hours` after its observation. A timer at that moment brings the calendar back, also in a scene without a city clock and between polls, and even if the provider cannot be reached.
- An answer with `complete: false` and no reading (the adapter ran out of requests) does not end a reading that is still valid. Any reading, a fresh explicit zero included, takes effect at once.
- It holds only while the clock is live, which is the default on opening. A clock moved to another hour or day shows the calendar until **Now** is pressed.
- Pinned views keep the calendar: `?season=`, `?snow=`, `?date=`, `?time=`, screenshots (`?shots=1`), benchmarks and survey mode. `?weather=calendar` turns the live reading off.

The offline tests use synthetic bulletins in DWD's layout, `game/tests/fixtures/synop-snow/`: an explicit zero, snow, a missing, silent and stale station, a correction and one that withdraws the snow group, a daily report read within the request budget, wind in knots and radiation groups that look like snow groups. Synthetic Open-Meteo answers in `game/tests/fixtures/open-meteo-snow/` cover snow, a thin layer on the ramp, a trace, an explicit zero, a missing value, another unit and an error.
