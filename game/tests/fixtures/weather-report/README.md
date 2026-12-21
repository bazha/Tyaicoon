# Weather reports for the tests

Reports in the shape of `game/src/weather-report.js` (docs/WEATHER.md), used by `game/tests/weather-report.test.js`.
All are synthetic, with the placeholder station 00101, except the two Vilniaus AMS files.

| File | Content | Expected |
|---|---|---|
| `synop.json` | synthetic: every field from placeholder station 00101 at 18 UTC on 2026-01-20, snow from its 06 UTC report | all fields kept; snow expires 24 hours after 06 UTC, the rest 3 hours after 18 UTC |
| `broken.json` | synthetic: a temperature as text, an unknown conditions word, a cloud cover in percent, snow without a time, a source without a provider | those fields dropped; a zero total loses its type, calm wind its direction |
| `cleared.json` | synthetic: 1.4 mm of rain in the preceding hour, a clear sky now (2026-01-20 15:00 UTC) | nothing is falling now |
| `fog.json` | synthetic: fog without a visibility distance | fog kept, no visibility field |
| `meteo-lt-vilniaus-ams-0700.json` | real: the Vilniaus AMS observation for 2026-12-21 07:00 UTC from the Meteo LT API (`/v1/stations/vilniaus-ams/observations/2026-12-21`, read on 2026-12-21), other hours left out. Data: Lietuvos hidrometeorologijos tarnyba, CC BY-SA 4.0 | `conditionCode: "rain"` with `precipitation: 0` |
| `vilniaus-ams-0700.json` | that observation mapped to the report as a city's Worker might map it; no visibility, which the station does not give | rain is falling now although the hourly total is 0 |
