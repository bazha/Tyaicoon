# Synthetic Open-Meteo answers for the snow cover provider

Answers in the layout of `https://api.open-meteo.com/v1/forecast?latitude=…&longitude=…&current=snow_depth&timezone=GMT`,
with made-up values for a fictional point, used by `game/tests/snow-report.test.js` with the clock at
2026-01-20 15:00 UTC.

| File | Content | Expected |
|---|---|---|
| `snow.json` | 0.12 m | snow, 12 cm, all ground covered |
| `thin.json` | 0.02 m | snow, 2 cm, half the ground (on the depth ramp) |
| `trace.json` | 0.003 m | 0.3 cm, under the ramp: clear |
| `clear.json` | 0.00 m | explicit zero: clears the snow |
| `missing.json` | `null` | no reading: the calendar |
| `feet.json` | a unit other than metres | no reading |
| `error.json` | an API error | no reading |
