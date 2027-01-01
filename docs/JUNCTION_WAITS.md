# Who is waiting for whom

Cars in the lane simulation can stop in a ring: each waits for another, so none moves, and queues grow behind them. This page is about finding such rings.

```sh
node game/scripts/check-traffic-waits.mjs SCENE_DIRECTORY LON,LAT --from 08:00 --minutes 16 --transit off
```

The command runs the car bubble around a point as the traffic worker does and prints JSON:

- `cars`, `standing`: cars at the end, and those that have not moved 2 m for 90 s;
- `entered`: moves from one lane to the next over the run, a measure of throughput;
- `overlapSeconds`: how long pairs of cars overlapped by more than 0.1 m;
- `reasons`: why the long-standing cars stand;
- `rings`: groups that waited for one another for 30 s or more, with their place, lanes and reasons. `atEnd` marks one that was still there at the end.

The reasons:

| `why` | The car waits because |
|---|---|
| `body` | its next step would overlap a car on another lane (`privateAdvance`) |
| `admission` | the junction did not let it in; `rule` says which check refused |
| `room` | its exit is full |
| `leader` | of the car ahead, on its lane or the next |
| `transit` | of a bus or tram |
| `light` | of a red light, a pedestrian or a stop sign |

A car that queues behind a ring is not part of it, so a street full of standing cars usually comes down to a few pairs. `for` names the vehicles a car waits for, as far as the check that stopped it knows them.

The recorder (`explainWaits` in `traffic-drivers.js`, `traffic-waits.js`) is off in the game. `game/tests/junction-waits.test.js` has fictional junctions.

## What keeps cars from blocking one another

In the car bubble:

- **Queues in a turn.** A car cuts the corner of a turn, so two cars there are closer together than the metres of the lane say, on sharp turns by several metres. The gap to the car in front is measured along the way they drive (`turnShortcut`).
- **Where a car waits.** At a junction without a mapped stop line its front stays clear of the turns of the others (`clearOfMovements`). This is static geometry, worked out once per lane when a car first needs it.
- **When it may go.** It is let in only if its way through does not touch the way of a car already committed to the junction, or a car standing there. This looks at the junction in front of the car and no further. A committed car keeps its way claimed for 20 s of waiting, then only the ground it stands on.
- **Lights close together.** Two lights with less than 7.5 m between them are one junction with one timer. A car does not fit between them, and on timers of their own it would have to meet both on green at once.
- **Narrow streets.** On a two-way street mapped narrower than two cars, each keeps 1 m from the middle.
- **Where a street divides.** A car that comes onto a one-way half keeps to its side until the halves are apart, so one that waits there leaves the way of the other half free. Not where the halves run closer together than two cars for longer than that.
- **A standing oncoming car.** It is passed without the usual 2 cm of clearance, as long as the two do not touch.

## Tram tracks

A car does not stop on tram tracks and lets the tram pass (`traffic-tracks.js`). Where a lane crosses the path of the timetable's trams at more than 30 degrees, the car waits in front of the tracks while

- a tram stands on them or will be there before the car has cleared them. There is no patience for trams: waiting longer does not give the car the right to go;
- there is no room for the car behind them;
- the next light, too close behind the tracks to wait at, is not green.

It waits before the junction in front of the tracks where the road between them is too short to stand on. That goes by the place where the car may really stand there: a stop line kept back from the turns of trams and buses can leave it in the middle of its own turn, across the way of the others and of the tram.

Tracks too close together to stand between are crossed in one go. So is a short turn behind them that lies on tracks from end to end, unless there is a light at its end. The same holds for a junction without a light right behind the tracks: the car takes its way through before it goes onto the tracks and keeps it until it is through. That is also so where a car would fit in between, but in the way of the others at the junction. If a light it cannot wait at follows right behind that junction, that has to stay green too until it is there. After 16 s of waiting the others are held back for up to 10 s so that the junction empties. A car that cannot get to that junction yet, because another one is in front of it or a roundabout on the way is full, does not keep it.

A roundabout takes cars for half of its length (`ringRoom`). Tracks across it, and the rest in front of them that a car does not fit into, do not count (`lostToTracks`).

A bus follows the same rule for the tracks across its route, and a trip that starts between standing cars comes on when its place is free. It looks at the vehicles that stand where it has to be once it is clear of them, at most as long as a queue may hold it (`carBudget`, 480 s). It has no stop line to wait at, so it always stands right in front of the tracks. A seek puts buses where the timetable has them, which can be on the tracks, and cars from another street can take the room behind the tracks after a bus has started to cross. A tram waits 2 m in front of a crossing with a bus on it: drawn up to the bus itself, it could stand in its way.

A tram in its turn looks for cars along its rails, up to its nose. A car beside them does not hold it, also where the rails turn away from the street.

Limits: only trams with `tram` as their mode and streets at ground level count. Where a street runs along the track, cars and trams share it as before. A long tram section cuts a tight curve and can still touch a car that waits in front of it.

## Buses that meet at a turn

On a bend a bus needs more room than its lane: its nose swings out and its rear cuts in. Two that come towards each other there go through it one after the other, unless their lanes are far enough apart for that bend.

Where the ways of two buses cross or join, one goes and the other waits in front of that place, as trams do. The first is the one already there, or else the nearer one that is not standing. A bus on a turn may touch one that stands beside its way by up to 0.6 m. Two that still keep each other waiting for 10 s go past each other, one after the other (`limitTransitAdvances`).

A tram does not wait for one that it only passes beside, with at least 2.5 m between the tracks. Three trams could otherwise wait for each other for good, each with its tail near the way of the next one.

## When they block one another all the same

Every 2 s the cars that have stood for 15 s or more are searched for rings (`traffic-deadlock.js`). In a confirmed ring one car backs off at 0.5 m/s, at most 10 m, and lets another go:

- only if its going back leaves the other's next 8 m clear, and only as far as that takes;
- only into free road, and not where a bus or tram is about to go. Up to eight cars of the queue behind it make room too;
- then it stands until the other has moved, 15 s at most, and the junction has to let it in again. It stops waiting at once if a bus touches it;
- if it did not help, the next attempt goes at least 2 m farther, 10 m in all.

No car drives through another, and red lights and pedestrians keep their priority: a car that waits for those is in no ring. `deadlocks` in the output counts the rings confirmed, the releases, the rings where no car could back off, and the releases by junction (the node a car was heading to).

A trip comes on at its first stop when no car and no other service stands in its place, at most `carBudget` late. A seek leaves out one of two trips at the same place, and it comes on when the first has left.

Some places still fill up over an hour, mostly chains of short links between signals: each car waits for room behind the next light, so the ring is never closed at one moment.
