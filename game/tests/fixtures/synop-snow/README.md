# Synthetic SYNOP bulletins for the snow cover adapter

Fictional reports in the layout of Deutscher Wetterdienst's text bulletins
(`opendata.dwd.de/weather/weather_reports/synoptic/international/gda01-synop-YYYYMMDDHHMM.txt`), used by
`game/tests/live-snow.test.js` with the clock at 2026-01-20 15:00 UTC. The station numbers 00101-00111 are
made up. Section 3 (`333`) carries the snow groups: `3Ejjj` with a digit E is ground without snow, `4E'sss` is
the snow cover state E' and depth sss in cm.

| Station | Reports | Expected |
|---|---|---|
| 00101 | 06 UTC: `31001`, ground without snow | explicit zero: clears the snow and ends the search |
| 00102 | 06 UTC: `47024`, even cover, 24 cm | snow, 24 cm |
| 00103 | 06 and 12 UTC: `3/001`, ground state not reported | silent |
| 00104 | 12 UTC only: `41998`, cover under half, not continuous | snow, a quarter of the ground |
| 00105 | 06 UTC `47010`, corrected (`CCA`) to `47012` in a later file | snow, 12 cm |
| 00106 | 12 UTC silent, 06 UTC `48005` | snow, 5 cm, from 06 UTC |
| 00107 | 06 UTC in a bulletin with wind in knots (day 20 + 50): `40997` | under 0.5 cm without a state: clear |
| 00108 | `NIL` | missing |
| 00109 | `55042 20000 30123 40999`: radiation groups after the 5 group | silent |
| 00110 | 12 UTC on the 19th, received late: `47030` | stale (27 hours old) |
| 00111 | none | missing |

`listing.html` is the directory index. `gda01-synop-202601201403.txt` is listed but not a file here: it falls
outside the slots of the synoptic hours and must not be read.
