// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import test from 'node:test';
import {createTrafficState} from '../src/traffic-sim.js';
import {CLEAR_ROAD, asDrivingFactors, drivingFactors} from '../src/driving-weather.js';

const RAIN = drivingFactors({wet: 1, drops: 1}), SNOW = drivingFactors({slush: 1}), FOG = drivingFactors({fog: 1});

test('a dry road in clear air changes nothing, and bad weather always asks for more care', () => {
  for (const nothing of [undefined, {}, {wet: 0, slush: 0, drops: 0, fog: 0}, {wet: NaN}, {wet: -1}]) assert.deepEqual(drivingFactors(nothing), CLEAR_ROAD);
  for (const key of ['wet', 'slush', 'drops', 'fog']) {
    let last = CLEAR_ROAD;
    for (let x = .1; x <= 1; x += .1) {
      const now = drivingFactors({[key]: x});
      assert.ok(now.speed < last.speed && now.headway > last.headway && now.power <= last.power && now.brake <= last.brake, `${key} ${x}`);
      last = now;
    }
    assert.deepEqual(drivingFactors({[key]: 5}), drivingFactors({[key]: 1}));
  }
  assert.ok(RAIN.speed > SNOW.speed && RAIN.brake > SNOW.brake);
  assert.deepEqual(drivingFactors({slush: 1, wet: 1}), SNOW, 'slush is wet already');
  const worst = drivingFactors({wet: 1, slush: 1, drops: 1, fog: 1});
  assert.ok(worst.speed > .55 && worst.headway < 1.7 && worst.brake > .4);
  assert.deepEqual(asDrivingFactors(worst), worst);
  assert.deepEqual(asDrivingFactors({speed: 0, headway: 'x', brake: -1}), CLEAR_ROAD);
  assert.deepEqual(asDrivingFactors(null), CLEAR_ROAD);
});

// A fictional street from west to east, 1.4 km long, with one lane each way and a light in the middle.
const date = '2026-12-04', xy = (x, z) => [x / 111320, -z / 111132], START = 36000;
const street = (id, from, to, s, e, signal) => ({id, way: id.startsWith('east') ? 1 : 2, from, to, coordinates: [xy(...s), xy(...e)],
  speedKph: 50, order: 0, direction: 'forward', highway: 'secondary', offsetM: 0, ...signal && {signal}});
function network() {
  const signal = {id: 'light', approach: 0};
  return {version: 1, bbox: [-.02, -.01, .02, .01], crossings: [], turnRestrictions: [], platforms: [], controls: [], signalPlans: {},
    lanes: [street('east-1', 1, 2, [-700, 0], [0, 0], signal), street('east-2', 2, 3, [0, 0], [700, 0]),
      street('west-1', 4, 5, [700, -12], [0, -12]), street('west-2', 5, 6, [0, -12], [-700, -12])],
    movements: [{from: 'east-1', to: 'east-2', turn: 'through'}, {from: 'west-1', to: 'west-2', turn: 'through'}]};
}
function simulate(road, limits = {}) {
  const sim = createTrafficState(network(), {weekly: Array.from({length: 7}, () => Array(24).fill(.8))}, date, null, null,
    {limits: {carBubble: true, transitFollow: true, carBubbleRadiusM: 600, ...limits}});
  if (road) sim.setRoadWeather(road);
  sim.attachService({version: 1, date, trips: [], stops: {}, shapes: {}, patterns: []}, []);
  sim.setBubble(xy(0, 0));
  return sim;
}
const median = list => list.sort((a, b) => a - b)[list.length >> 1];
// Ten minutes of the street: how fast cars drive where nothing is near, their time gaps and how hard they brake.
function drive(road) {
  const {drivers} = simulate(road), free = [], gaps = [], brakes = [];
  let before = new Map(), seen = 0;
  drivers.seekTo(START);
  for (let t = .5; t <= 600; t += .5) {
    drivers.stepToward(START + t);
    const cars = drivers.poses(xy(0, 0), 900, START + t, 999), lanes = Map.groupBy(cars, c => c.lane);
    for (const list of lanes.values()) {
      list.sort((a, b) => b.m - a.m).forEach((c, i) => {
        const ahead = list[i - 1], gap = ahead ? ahead.m - c.m - (ahead.length + c.length) / 2 : Infinity, was = before.get(c.id);
        if (c.speed > 4 && gap > 80 && c.lane === 'west-2' && c.m > 100) free.push(c.speed);
        if (ahead && c.speed > 5 && gap < 60 && Math.abs(ahead.speed - c.speed) < .5) gaps.push(gap / c.speed);
        if (was && was.speed > c.speed + .1) brakes.push((was.speed - c.speed) / .5);
        seen++;
      });
    }
    before = new Map(cars.map(c => [c.id, c]));
  }
  assert.ok(seen > 5000 && free.length > 50 && gaps.length > 50, `${seen} ${free.length} ${gaps.length}`);
  return {free: median(free), gap: median(gaps), brake: median(brakes)};
}

test('cars drive slower, keep more distance and brake more gently in rain, fog and snow', () => {
  const dry = drive(), same = drive({...CLEAR_ROAD}), rain = drive(RAIN), fog = drive(FOG), snow = drive(SNOW);
  assert.deepEqual(same, dry);
  const all = JSON.stringify({dry, rain, fog, snow});
  for (const [now, factors] of [[rain, RAIN], [fog, FOG], [snow, SNOW]]) {
    assert.ok(Math.abs(now.free / dry.free - factors.speed) < .05, all);
    assert.ok(now.gap > dry.gap * 1.05, all);
    assert.ok(now.brake < dry.brake, all);
  }
  assert.ok(snow.gap > rain.gap && snow.brake < rain.brake, all);
});

test('a change of the weather moves no car: each one adapts as it drives on', () => {
  const sim = simulate(), {drivers} = sim, place = c => c.lane.endsWith('1') ? c.m : 700 + c.m;
  const speeds = [];
  let before = new Map();
  drivers.seekTo(START);
  const generation = drivers.generation;
  for (let t = .5; t <= 900; t += .5) {
    if (t === 300) sim.setRoadWeather(SNOW);
    if (t === 600) sim.setRoadWeather(CLEAR_ROAD);
    drivers.stepToward(START + t);
    const cars = drivers.poses(xy(0, 0), 900, START + t, 999), now = new Map(cars.map(c => [c.id, c]));
    for (const [id, was] of before) {
      const c = now.get(id);
      if (!c) { assert.ok(was.lane.endsWith('2') && place(was) > 1100, `${id} is gone at ${t}`); continue; }
      const moved = place(c) - place(was);
      assert.ok(moved > -.01 && moved < 10, `${id} moves ${moved} m at ${t}`);
      // The weather is no obstacle that appears in front of the car: nobody brakes hard because of it.
      if ((t >= 300 && t < 320 || t >= 600 && t < 620) && was.speed > 5 && c.lane === 'west-2') assert.ok(was.speed - c.speed < .8, `${was.speed} ${c.speed}`);
    }
    const free = cars.filter(c => c.lane === 'west-2' && c.m > 100).map(c => c.speed);
    (speeds[Math.floor((t - .5) / 150)] ??= []).push(...free);
    before = now;
  }
  assert.equal(drivers.generation, generation);
  const [, dry, , snow, , after] = speeds.map(median);
  assert.ok(snow < dry * .8 && after > dry * .93, `${dry}, ${snow}, ${after}`);
});

test('the worker hears of the weather only when it changes, and a new timetable keeps it', () => {
  const sent = [], sim = createTrafficState(network(), {weekly: Array.from({length: 7}, () => Array(24).fill(.8))}, date, {postMessage: m => sent.push(m)}, null, {limits: {}});
  sim.setRoadWeather({...CLEAR_ROAD});
  assert.equal(sent.length, 0);
  for (let i = 0; i < 3; i++) sim.setRoadWeather({...SNOW});
  sim.setRoadWeather(CLEAR_ROAD);
  assert.deepEqual(sent, [{type: 'road', road: SNOW}, {type: 'road', road: {...CLEAR_ROAD}}]);
});

test('a jump in time shows the traffic of the weather at once, and a step back goes on from where it was', () => {
  const sim = simulate(), {drivers} = sim, cars = t => drivers.poses(xy(0, 0), 900, t, 999);
  const free = t => median(cars(t).filter(c => c.lane === 'west-2').map(c => c.speed));
  drivers.seekTo(START + 200);
  sim.setRoadWeather(SNOW);
  drivers.seekTo(START + 260);
  drivers.seekTo(START + 180);
  let before = new Map(cars(START + 180).map(c => [c.id, c]));
  for (let t = START + 180.5; t < START + 200; t += .5) {
    drivers.stepToward(t);
    const now = new Map(cars(t).map(c => [c.id, c]));
    for (const [id, c] of now) if (c.lane === 'west-2' && before.has(id)) assert.ok(before.get(id).speed - c.speed < .8, `${id} at ${t - START}`);
    before = now;
  }
  drivers.seekTo(START + 7200);
  const snow = free(START + 7200);
  sim.setRoadWeather(CLEAR_ROAD);
  drivers.seekTo(START + 14400);
  const dry = free(START + 14400);
  assert.ok(snow < dry * .85, `${snow}, ${dry}`);
});

test('on a phone, where a jump starts the cars anew, they start at the speed of the weather', () => {
  const after = road => {
    const cars = [];
    for (let k = 1; k <= 8; k++) {
      const sim = simulate(null, {mobileLanes: true}), {drivers} = sim, t = START + 1000 * k;
      drivers.seekTo(START);
      if (road) sim.setRoadWeather(road);
      drivers.seekTo(t);
      cars.push(...drivers.poses(xy(0, 0), 900, t, 999).filter(c => c.lane === 'west-2' && c.m > 60));
    }
    return {speed: median(cars.map(c => c.speed)), braking: cars.filter(c => c.braking).length / cars.length};
  };
  const dry = after(), snow = after(SNOW), all = JSON.stringify({dry, snow});
  assert.ok(snow.speed < dry.speed * .74 && snow.speed > dry.speed * .6, all);
  assert.ok(snow.braking < dry.braking + .1, all);
});

test('each factor does its own part', () => {
  // How fast cars start at the light, and their speed shortly before it while they brake, over ten minutes.
  const light = road => {
    const {drivers} = simulate(road), starts = [], stops = [];
    let before = new Map();
    drivers.seekTo(START);
    for (let t = .5; t <= 600; t += .5) {
      drivers.stepToward(START + t);
      const cars = drivers.poses(xy(0, 0), 900, START + t, 999);
      for (const c of cars) {
        const was = before.get(c.id);
        if (!was || was.lane !== 'east-1' || c.lane !== 'east-1') continue;
        if (was.speed > .5 && was.speed < 4 && c.speed > was.speed) starts.push(c.speed - was.speed);
        if (c.m > 640 && c.m < 670 && was.speed > c.speed && c.speed > 1) stops.push(c.speed);
      }
      before = new Map(cars.map(c => [c.id, c]));
    }
    // Most pass on green: those that have to stop are the slowest.
    return {start: median(starts), stop: stops.sort((a, b) => a - b)[Math.floor(stops.length / 10)]};
  };
  const dry = light(), weak = light({...CLEAR_ROAD, power: .5}), slippery = light({...CLEAR_ROAD, brake: .4});
  assert.ok(weak.start < dry.start * .75, `${weak.start}, ${dry.start}`);
  assert.ok(slippery.stop < dry.stop - .1, `${slippery.stop}, ${dry.stop}`);
});
