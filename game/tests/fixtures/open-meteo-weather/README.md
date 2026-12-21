# Synthetic Open-Meteo answers for the weather report

Answers in the layout of `https://api.open-meteo.com/v1/forecast?latitude=…&longitude=…&current=temperature_2m,…,snow_depth&wind_speed_unit=ms&timezone=GMT`,
with made-up values for a fictional point, used by `game/tests/weather-report.test.js` with the clock at
2026-01-20 15:00 UTC.

| File | Content | Expected |
|---|---|---|
| `rain.json` | code 61, 0.2 mm in 15 minutes | light rain at 0.8 mm/h, every field filled, explicit zero snow |
| `calm.json` | code 0, no precipitation, no wind, 12 cm of snow | clear, `rate: 0` without a type, calm without a direction, snow lying |
| `sleet.json` | code 3 with rain and snowfall in the last 15 minutes, wind from 360° | sleet from the amounts, conditions still cloudy, direction 0 |
| `partial.json` | °F and km/h, null precipitation and snow depth, fog | only conditions (fog), visibility and cloud |
| `error.json` | an API error | no report |
