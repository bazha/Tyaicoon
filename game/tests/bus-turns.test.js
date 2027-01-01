import test from 'node:test';
import assert from 'node:assert/strict';
import {limitTransitAdvances} from '../src/transit-footprints.js';
import {bodyOverlap} from '../src/traffic-collisions.js';

// Buses of one stiff box on straight fictional ways, advanced second by second as the follower does.
const bus = (id, [x, z], [dx, dz], more = {}) => ({id, dx, dz, start: [x, z], at: 0, speed: 5, step: 5, jam: 0, length: 12, ...more});
// Straight on, or 40 m, a bend of `turn` radians with the radius `r`, and straight on.
function place(b, m) {
  const heading = Math.atan2(b.dz, b.dx), {turn = 0, r = 1} = b, side = Math.sign(turn), arc = Math.abs(turn) * r;
  const on = (x, z, a, d) => ({x: x + Math.cos(a) * d, z: z + Math.sin(a) * d});
  if (!turn || m <= 40) return on(...b.start, heading, m);
  const from = on(...b.start, heading, 40), a = heading + Math.min(m - 40, arc) / r * side;
  return on(from.x + (Math.sin(a) - Math.sin(heading)) * r * side, from.z + (Math.cos(heading) - Math.cos(a)) * r * side, a, Math.max(0, m - 40 - arc));
}
function body(b, m) {
  const front = place(b, m + 4), rear = place(b, m - 4), size = Math.hypot(front.x - rear.x, front.z - rear.z);
  return [{x: (front.x + rear.x) / 2, z: (front.z + rear.z) / 2, dx: (front.x - rear.x) / size, dz: (front.z - rear.z) / size, length: b.length, width: 2.55}];
}
function second(buses) {
  const records = buses.map(b => ({id: b.id, length: b.length, from: b.at, to: b.at + b.speed, minimum: b.at, recover: null, turns: true,
    standing: b.step < .05, jam: b.jam, keptBy: b.keptBy, position: m => place(b, m), footprints: m => body(b, m)}));
  const limits = limitTransitAdvances(records);
  buses.forEach((b, i) => {
    b.step = limits.get(b.id) - b.at;
    b.jam = b.step < .05 && b.speed ? b.jam + 1 : 0;
    b.keptBy = records[i].keeps;
    b.at += b.step;
  });
}
const overlap = (a, b) => bodyOverlap(body(a, a.at)[0], body(b, b.at)[0], 0);

test('buses in opposite lanes do not wait for each other', () => {
  const a = bus('a', [-60, 0], [1, 0]), b = bus('b', [60, 3.2], [-1, 0]);
  for (let t = 0; t < 24; t++) second([a, b]);
  assert.equal(a.at, 120);
  assert.equal(b.at, 120);
});

test('a bus never goes through the one it queues behind', () => {
  const first = bus('z', [0, 0], [1, 0], {speed: 0}), behind = bus('a', [-20, 0], [1, 0]), third = bus('b', [-40, 0], [1, 0]);
  for (let t = 0; t < 120; t++) second([first, behind, third]);
  assert.ok(overlap(first, behind) < .01 && overlap(behind, third) < .01);
  assert.ok(behind.at <= 8.01 && third.at <= 16.02);
});

test('buses that turn and cross at one place all get through, and only after a long wait past each other', () => {
  let seed = 7;
  const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const some = id => {
    const heading = random() * 2 * Math.PI, r = 9 + random() * 15, turn = random() < .4 ? 0 : (random() < .5 ? -1 : 1) * (.6 + random());
    const b = bus(id, [0, 0], [Math.cos(heading), Math.sin(heading)], {r, turn, at: random() * 30, speed: 0, later: 4 + random() * 5, go: random() * 20});
    const middle = place(b, 40 + Math.abs(turn) * r / 2);
    b.start = [(random() - .5) * 10 - middle.x, (random() - .5) * 10 - middle.z];
    return b;
  };
  let pairs = 0, past = 0;
  for (let n = 0; n < 200; n++) {
    const pair = [some('a'), some('b')], [a, b] = pair;
    if (overlap(a, b) > 0) continue;
    pairs++;
    let waited = false, through = false;
    for (let t = 0; t < 150; t++) {
      for (const one of pair) if (t >= one.go) one.speed = one.later;
      second(pair);
      waited ||= a.jam >= 10 && b.jam >= 10;
      // Beside a standing bus the swinging end may graze it.
      if (overlap(a, b) > .61) { assert.ok(waited, `pair ${n} at ${t} s`); through = true; }
    }
    past += through;
    assert.ok(a.at > 150 && b.at > 150, `pair ${n}: ${a.at} and ${b.at}`);
  }
  assert.ok(pairs > 150 && past < pairs * .05, `${past} of ${pairs} went past each other`);
});

test('whose turn it is does not depend on where in the city two vehicles meet', () => {
  // The same two meetings at many places, also left of and above the origin, with others far away in between.
  const at = (id, x, z, dx, dz, rail) => ({id, length: 18, from: 0, to: 14, minimum: 0, recover: null, turns: true, rail, standing: false,
    position: m => ({x: x + dx * m, z: z + dz * m}), footprints: m => [{x: x + dx * m, z: z + dz * m, dx, dz, length: 18, width: 2.55}]});
  const places = Array.from({length: 61}, (_, n) => [(n - 30) * 7, (30 - n) * 11]);
  for (const [rail, near, far] of [[false, 18, 23], [true, 18, 25]]) {
    const run = (x, z) => {
      const limits = limitTransitAdvances([at('a', x - near, z, 1, 0, rail), at('far', x + 4000, z, 1, 0, rail),
        at('far too', x, z - 4000, 1, 0, !rail), at('b', x, z - far, 0, 1, rail)]);
      return ['a', 'b', 'far', 'far too'].map(id => +limits.get(id).toFixed(6));
    };
    const here = run(0, 0);
    assert.equal(here[0], 14, 'the nearer one goes');
    assert.ok(here[1] < 13, 'the other one waits');
    assert.deepEqual(here.slice(2), [14, 14]);
    for (const place of places) assert.deepEqual(run(...place), here, `${place}`);
  }
  // `c` has to wait for `a`, so it does not keep `b` waiting. That holds only when `a` is asked first, as in the list.
  for (const [x, z] of places) {
    const limits = limitTransitAdvances([at('a', x + 9, z, -1, 0), at('b', x - 27, z + 8, 1, 0), at('c', x, z - 14, 0, 1)]);
    assert.ok(limits.get('c') < .01, `${limits.get('c')}`);
    assert.equal(limits.get('b'), 14, `${[x, z]}`);
  }
});
