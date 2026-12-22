// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import * as THREE from 'three';
import {appendOrdinaryBuilding} from '../src/building-fabric.js';
import {facadeName, palettes, paintFacade, renderedTones, wallOf} from '../src/fabric-materials.js';
import {computeTile} from '../src/geometry.js';
import {panelBays, panelReliefProfile} from '../src/panel-blocks.js';
import {panelEntranceType} from '../src/panel-entrances.js';
import {createSharedResources, makeTile, wrapV1} from '../src/tile-build.js';

const rectangle = [[0, 0], [58, 0], [58, 12], [0, 12]];
const survey = Array.from({length:9}, (_,i) => i * 7.25);
const splitRectangle = [...survey.map(x => [x,0]), ...survey.map(x => [58-x,12])];
const families = Object.keys(panelBays);
const originalDesigns = families.filter(family => family !== 'panel-renovated');
function build(family, coords = rectangle, {gable_color, balcony_color, entrance_color, panel_entrances, apartment_entrances,
    roof_color, roof_plan, roof = 'flat', height_m, finish, vacant_treatment, id = 'slab-1', elevation = () => 0,
    ...options} = {}, floors = 5, holes = [], wall_color = '#c4c0b9') {
  const ring = data => data.map(p => new THREE.Vector2(...p));
  const footprint = new THREE.Shape(ring(coords));
  for (const hole of holes) footprint.holes.push(new THREE.Path(ring(hole)));
  const properties = {height_m: height_m ?? floors * 2.85, floors, finish, roof_plan, vacant_treatment,
    fabric: {family, wall_color, gable_color, balcony_color, entrance_color, panel_entrances, apartment_entrances, roof_color, roof}};
  const out = {positions: [], uvs: [], colors: []};
  const part = appendOrdinaryBuilding({id, properties}, footprint, 0, elevation, out, [0,0], options);
  const walls = [];
  for (let i = 0; i < part.wallEnd; i++) walls.push(out.positions.slice(i * 3, i * 3 + 3));
  return {...out, part, walls};
}

test('named panel families use the same palettes as the scene builder', () => {
  const source = readFileSync(new URL('../../harness/city_classify.py', import.meta.url), 'utf8');
  assert.equal(families.length, 5);
  assert.equal(facadeName({family:'panel'}), 'Panel apartment block');
  for (const family of families) {
    const row = source.split('\n').find(line => line.includes('"' + family + '": ['));
    assert.deepEqual([...row.matchAll(/"(#[a-f0-9]{6})"/g)].map(m => m[1]), palettes[family]);
    assert.match(facadeName({family}), /Panel block/);
  }
});

test('projecting and recessed bays follow the outer normal in either winding', () => {
  for (const ring of [rectangle, [...rectangle].reverse()]) {
    const early = build('panel-balcony', ring);
    const loggia = build('panel-loggia', ring);
    const relief = build('panel-relief', ring);
    assert.ok(early.walls.some(([x,y,z]) => z > .8 && y > 2));
    assert.ok(early.walls.some(([x,y,z]) => z < -12.8 && y > 2));
    assert.ok(loggia.walls.some(([x,y,z]) => x > 2 && x < 56 && z < -1 && z > -2));
    for (const facade of [loggia, relief]) {
      assert.ok(facade.walls.every(([x,y,z]) => x >= 0 && x <= 58 && z >= -12 && z <= 0));
    }
  }
});

test('window cells stay independent and the same footprint rebuilds identically', () => {
  for (const family of families) {
    const result = build(family);
    assert.deepEqual(build(family), result);
    const {part, positions, uvs, colors} = result;
    assert.equal(part.wallEnd, part.groundEnd);
    assert.equal(part.end * 3, positions.length);
    assert.equal(colors.length, positions.length);
    assert.equal(uvs.length, part.end * 2);
    assert.ok([...positions,...colors,...uvs].every(Number.isFinite));
    for (let i = 0; i < part.wallEnd; i += 3) {
      const cells = [0,1,2].map(j => Math.floor(uvs[(i+j)*2]*3));
      assert.equal(new Set(cells).size, 1, 'no glazing crosses a night cell');
    }
    const mid = build(family, rectangle, {dropBelow:.5});
    const far = build(family, rectangle, {dropBelow:1, roofGrid:4});
    assert.ok(mid.part.end < part.end && far.part.end < mid.part.end);
    assert.equal(far.part.wallEnd, 24);
    assert.equal(far.part.family, family === 'panel-renovated' ? 'rendered' : 'panel');
    assert.equal(far.part.wallColor, '#c4c0b9');
    assert.equal(far.part.wallEnd, far.part.surfaceStart);
  }
});

test('ordinary glazing variations never tint concrete or frames at near or medium detail', () => {
  for (const family of families) for (const dropBelow of [0, .5]) {
    const {part, uvs, colors} = build(family, rectangle, {dropBelow});
    let fronts = 0;
    for (let i = 0; i < part.wallEnd; i++) {
      if (Math.floor((uvs[i * 2] % 1) * 3) !== 1) continue;
      assert.deepEqual(colors.slice(i * 3, i * 3 + 3), [1, 1, 1]);
      fronts++;
    }
    assert.ok(fronts > 0);
  }
});

test('balcony stacks mix closed glass and open floors without holes, overlaps or a new light cell', () => {
  const counts = new Set(), widths = new Set(), paints = new Set();
  for (let n = 0; n < 8; n++) {
    const row = build('panel-balcony', rectangle, {id:'row-' + n});
    const {uvs, part} = row;
    const stacks = new Map();
    for (let i = 0; i < part.wallEnd * 2; i += 12) {
      const cell = Math.floor(uvs[i] * 3);
      if (cell % 3 !== 1) continue;
      const ranges = stacks.get(cell) ?? [];
      ranges.push([uvs[i+1], uvs[i+5]]);
      stacks.set(cell, ranges);
      widths.add(Math.round((uvs[i+2] - uvs[i]) * 384));
    }
    for (const ranges of stacks.values()) {
      let next = 1, open = 0;
      for (const [low, high] of ranges) {
        assert.equal(low, next);
        assert.ok(high > low);
        if (!Number.isInteger(high)) {
          assert.equal(high, low + .365);
          open++;
        }
        next = Math.ceil(high);
      }
      assert.equal(next, 5);
      counts.add(open);
    }
    paints.add(doors(row)[0].slice(2).join(','));
  }
  assert.deepEqual(counts, new Set([0,1,2]));
  assert.equal(widths.size, 2);
  assert.ok(paints.size > 1);
});

test('partial glazing ends within the open bay and shares its rear window light', () => {
  function screens({part, uvs, walls}) {
    const panes = [], windows = new Set(), widths = new Map();
    for (let i = 0; i < part.wallEnd; i += 6) {
      const u = uvs[i*2], v = uvs[i*2+1], top = uvs[i*2+5], floor = Math.floor(v);
      const key = Math.floor(u) + '/' + floor;
      const width = Math.hypot(walls[i][0]-walls[i+1][0], walls[i][2]-walls[i+1][2]);
      if (top === floor + .365) widths.set(key, width);
      if (v === floor && top === floor + 1 && Math.floor(3*u)%3 === 0) windows.add(key);
      if (v === floor + .28 && top === floor + .79) {
        assert.equal(Math.floor(3*u)%3, 0);
        panes.push([key, width]);
      }
    }
    for (const [key, width] of panes) {
      assert.ok(windows.has(key));
      assert.ok(Math.abs(width - .46 * widths.get(key)) < 1e-7);
    }
    return panes.length;
  }
  for (const family of families) {
    let count = 0;
    for (let n = 0; n < 8; n++) {
      const options = {id:'glass-' + n};
      const row = build(family, rectangle, options);
      count += screens(row);
      assertSameFacade(row, build(family, splitRectangle, options), family);
      assert.equal(screens(build(family, rectangle, {...options, dropBelow:.5})), 0);
    }
    assert.equal(count > 0, family !== 'panel-renovated', family);
  }
});

test('balcony paint stays below the glass and entrance paint stays behind the door', () => {
  const paint = {balcony_color:'#e5ddc8', entrance_color:'#cda654'};
  for (const family of originalDesigns) for (const dropBelow of [0,.5]) {
    const plain = build(family, rectangle, {dropBelow});
    const row = build(family, rectangle, {dropBelow, ...paint});
    const {part, uvs, colors} = row;
    const wall = new THREE.Color(part.wallColor);
    let fronts = 0, surrounds = 0;
    for (let i = 0; i < part.wallEnd; i += 6) {
      const rgb = new THREE.Color(...colors.slice(i*3,i*3+3));
      if (Math.floor(uvs[2*i] * 3) % 3 !== 1) continue;
      if (Number.isInteger(uvs[2*i+1])) {
        assert.equal(uvs[2*i+5], uvs[2*i+1] + .365);
        assert.equal('#' + rgb.multiply(wall).getHexString(), paint.balcony_color);
        fronts++;
      } else assert.equal(rgb.getHexString(), 'ffffff');
    }
    for (let i = part.wallEnd; i < part.surfaceStart; i += 6) {
      if ('#' + new THREE.Color(...colors.slice(i*3,i*3+3)).getHexString() === paint.entrance_color) surrounds++;
    }
    assert.ok(fronts > 0);
    assert.equal(surrounds, dropBelow ? 0 : doors(plain).length);
    assert.deepEqual(doors(row), doors(plain));
  }
  for (const options of [{roofGrid:4, dropBelow:1}, {finish:{wall_color:'ivory'}}]) {
    assert.deepEqual(build('panel-loggia', rectangle, {...options,...paint}), build('panel-loggia', rectangle, options));
  }
  assert.deepEqual(build('panel-balcony', rectangle, {entrance_color:5, balcony_color:'blue'}), build('panel-balcony'));
  assert.deepEqual(build('panel-renovated', rectangle, {balcony_color:'#df3020'}), build('panel-renovated'));
});

test('the plain far shell keeps the selected family colour even without a city override', () => {
  for (const family of families) {
    const {part} = build(family, rectangle, {dropBelow:1, roofGrid:4}, 5, [], null);
    assert.equal(part.family, family === 'panel-renovated' ? 'rendered' : 'panel');
    assert.equal(part.wallColor, wallOf(family, part.seed));
  }
});

test('only blank exterior panels take the end paint, including around a tower stair', () => {
  const tower = [[0,0],[23,0],[23,16],[0,16]];
  const court = [[5,3],[5,7],[9,7],[9,3]];
  for (const [family, plan, floors, blanks] of [
    ['panel-loggia', rectangle, 5, 8], ['panel-tower', tower, 12, 5],
  ]) for (const ring of [plan, [...plan].reverse()]) for (const dropBelow of [0, .5]) {
    const plain = build(family, ring, {dropBelow}, floors, [court]);
    const gable_color = '#d66c4e';
    const painted = build(family, ring, {dropBelow, gable_color}, floors, [court]);
    assert.deepEqual(painted.part, plain.part);
    assert.deepEqual(painted.positions, plain.positions);
    assert.deepEqual(painted.uvs, plain.uvs);
    const base = new THREE.Color(plain.part.wallColor);
    let tinted = 0;
    for (let i = 0; i < plain.part.end; i++) {
      const rgb = painted.colors.slice(i * 3, i * 3 + 3);
      if (rgb.every((v,k) => v === plain.colors[i * 3 + k])) continue;
      assert.ok(i < plain.part.wallEnd);
      const x = plain.walls[i][0], u = (plain.uvs[2 * i] % 1) * 384;
      assert.ok(x === 0 || x === plan[1][0]);
      assert.ok(u > 4 && u < 18);
      assert.equal('#' + new THREE.Color(...rgb).multiply(base).getHexString(), gable_color);
      tinted++;
    }
    assert.equal(tinted, blanks * 6);
  }
});

test('end paint respects mapped colour and only applies to detailed panel ends', () => {
  const gable_color = '#a9573e';
  for (const [family, options] of [['panel-balcony', {finish:{wall_color:'ivory'}}],
    ['panel-loggia', {roofGrid:4,dropBelow:1}], ['panel-relief', {}], ['panel', {}]]) {
    assert.deepEqual(build(family, rectangle, {...options, gable_color}), build(family, rectangle, options));
  }
  for (const invalid of ['#abc', 'red', {}, ['#123456']]) {
    assert.deepEqual(build('panel-loggia', rectangle, {gable_color:invalid}), build('panel-loggia'));
  }
});

test('a sampled roof tint changes just the flat deck, keeping the plant and eaves at each detail level', () => {
  const roof_color = '#5B646D';
  const linear = new THREE.Color(roof_color).toArray();
  for (const family of families) for (const options of [{}, {dropBelow:.5}, {dropBelow:1, roofGrid:4}]) {
    const plain = build(family, rectangle, options);
    const tinted = build(family, rectangle, {...options, roof_color});
    const first = plain.part.surfaceStart * 3;
    // Two triangles cover the rectangle. All later vertices belong to the rooftop equipment.
    assert.ok(plain.colors.length > first + 18);
    for (let i = first; i < first + 18; i += 3) plain.colors.splice(i, 3, ...linear);
    assert.deepEqual(tinted, plain);
  }
});

test('derived roof colour neither overwrites roof evidence nor accepts CSS shorthands and names', () => {
  const draw = opts => build('panel-tower', rectangle, opts);
  for (const roof_color of ['#ddd', 'grey', '#aabbccff', '529200', '#12345z', 12345, ['#abcdef']]) {
    assert.deepEqual(draw({roof_color}), draw({}));
  }
  for (const opts of [{roof_plan:{color:'#fedcba'}}, {roof_plan:{runs:[]}},
                      {finish:{roof_color:'white'}}, {finish:{roof_material:'metal'}}]) {
    assert.deepEqual(draw({...opts, roof_color:'#13579b'}), draw(opts));
  }
});

test('mapped wall and roof finishes override the panel defaults at every distance', () => {
  const shape = new THREE.Shape(rectangle.map(p => new THREE.Vector2(...p)));
  const finish = {wall_color:'#e2ded1', roof_color:'#6b635b', roof_material:'roof_tiles'};
  for (const family of families) for (const options of [{}, {dropBelow:.5}, {dropBelow:1, roofGrid:4}]) {
    const fabric = {family, wall_color:'#c0bdb5', roof:'flat', roof_finish:'felt'};
    const properties = {fabric, finish, height_m:34, floors:12};
    const out = {positions:[], uvs:[], colors:[]};
    const part = appendOrdinaryBuilding({id:'slab-2', properties}, shape, 0, () => 0, out, [0,0], options);
    assert.equal(part.wallColor, finish.wall_color);
    assert.equal(part.roofFinish, 'tile');
    const start = part.surfaceStart * 3;
    assert.deepEqual(out.colors.slice(start, start + 3), new THREE.Color(finish.roof_color).toArray());
  }
});

test('a coat of plaster keeps the original openings, footprint and selected paint through LOD changes', () => {
  const shape = new THREE.Shape(rectangle.map(p => new THREE.Vector2(...p)));
  function draw(family, options, wall_finish, override) {
    const fabric = {family, wall_finish, wall_color:'#ddd9ca', roof:'flat'};
    const properties = {fabric, finish:{wall_color:override}, height_m:34, floors:12};
    const out = {positions:[], uvs:[], colors:[]};
    const part = appendOrdinaryBuilding({id:'slab-3', properties}, shape, 0, () => 0, out, [0,0], options);
    return {out, part};
  }
  for (const family of originalDesigns) for (const options of [{}, {dropBelow:.5}, {dropBelow:1, roofGrid:4}]) {
    const plain = draw(family, options);
    const painted = draw(family, options, 'plaster');
    assert.deepEqual(painted.out, plain.out);
    assert.equal(painted.part.family, options.roofGrid ? 'rendered' : family);
    assert.equal(painted.part.wallFinish, options.roofGrid ? undefined : 'plaster');
    assert.equal(painted.part.wallColor, '#ddd9ca');
    assert.equal(draw(family, options, 'plaster', 'white').part.wallColor, 'white');
    assert.equal(draw(family, options, 'plaster', {}).part.wallColor, '#ddd9ca');
    assert.deepEqual(draw(family, options, 'unrecognised'), plain);
  }
  for (const family of ['panel', 'panel-renovated', 'brick']) {
    assert.deepEqual(draw(family, {}, 'plaster'), draw(family, {}));
  }
});

function paintRecord(family, finish, mask = false, wall = '#ddd9ca') {
  const rects = [];
  paintFacade(family, wall, mask, finish)({
    createLinearGradient: () => ({addColorStop(){}}),
    fillRect(x,y,w,h) { rects.push([x,y,w,h,this.fillStyle]); },
  });
  return rects;
}

test('plaster covers concrete joints and aggregate without changing the night glazing mask', () => {
  for (const family of originalDesigns) {
    const painted = paintRecord(family, 'plaster');
    assert.ok(painted.every(([,,w,h]) => !(w === 384 && h < 12 || h === 128 && w <= 2 || h === 1 && w <= 2)));
    assert.ok(painted.some(r => r[4] === '#fffdf53d'));
    const glass = finish => paintRecord(family, finish, true).filter(r => r[4] === '#fff');
    assert.deepEqual(glass('plaster'), glass(undefined));
    if (family === 'panel-loggia') assert.ok(painted.some(r => r[4] === '#636568'));
    if (family === 'panel-relief') assert.ok(painted.some(r => r[4] === '#ffffff63'));
  }
});

test('renovated panel accents stay muted on the near and far layers without changing other rendered blocks', () => {
  for (const color of ['#ead9a0', '#e2b8a2', '#808080']) {
    const accent = renderedTones(color, true).accent;
    const hsl = new THREE.Color(accent).getHSL({}, THREE.SRGBColorSpace);
    assert.ok(hsl.s <= .19);
    if (color === '#808080') assert.equal(hsl.s, 0);
    assert.ok(paintRecord('panel-renovated', undefined, false, color).some(r => r[4] === accent));
    assert.ok(paintRecord('rendered', 'panel-renovated', false, color).some(r => r[4] === accent));
    assert.ok(!paintRecord('rendered', undefined, false, color).some(r => r[4] === accent));
  }
});

test('a worker tile reuses plaster layers without merging them with bare concrete or adding a draw', () => {
  const features = [undefined,'plaster','plaster'].map((wall_finish, i) => {
    const x = .0001 + i * .00025;
    const ring = [[x,.0001],[x+.0002,.0001],[x+.0002,.0007],[x,.0007],[x,.0001]];
    const fabric = {family:'panel-loggia', roof:'flat', wall_color:'#ddd9ca', wall_finish,
      gable_color: i === 1 ? '#ab6243' : '#dbdbdb'};
    return {id:String(i), type:'Feature', geometry:{type:'Polygon',coordinates:[ring]},
      properties:{height_m:15, floors:5, fabric}};
  });
  const tile = wrapV1({bbox:[0,0,.001,.001],buildings:{features}});
  const computed = computeTile(tile);
  assert.deepEqual(computed.fabric.facades, [['panel-loggia','#ddd9ca'], ['panel-loggia','#ddd9ca','plaster']]);
  assert.equal(computed.items.filter(item => item.material === 'fabric:wall').length, 1);
  assert.equal(computed.items.filter(item => item.material === 'fabric:roof').length, 1);
  const shared = createSharedResources(tile.manifest);
  shared.fabric.finish = () => {}; // Skip the browser canvas upload.
  const made = makeTile(structuredClone(computed), tile, shared);
  assert.deepEqual(shared.fabric.table(), computed.fabric);
  made.dispose();
  shared.dispose();
});

test('medium detail preserves projecting balconies above ground-floor windows and entrance canopies', () => {
  const {walls, uvs, positions, part} = build('panel-balcony', rectangle, {dropBelow:.5});
  const balcony = walls.filter((_, i) => Math.floor((uvs[i * 2] % 1) * 3) === 1);
  assert.ok(balcony.length);
  assert.ok(balcony.every(([x,y,z]) => y > 2 && (z > .8 || z < -12.8)));
  assert.ok(positions.slice(part.wallEnd * 3).some((n, i) => i % 3 === 2 && (n > 1.2 || n < -13.2)));
});

test('a mapped stair projection is used once and never duplicated along the opposite wall', () => {
  const block = [[0,0],[12,0],[12,-1.2],[17,-1.2],[17,0],[47,0],[47,12],[0,12]];
  for (const ring of [block, [...block].reverse()]) {
    const {uvs, part} = build('panel-loggia', ring, {}, 9);
    const screenVertices = uvs.slice(0, 2 * part.wallEnd).filter((u,i) =>
      i % 2 === 0 && (u % 1)*384 > 257 && (u % 1)*384 < 330);
    assert.equal(screenVertices.length, 6);
  }
});

function verticesInCell({walls, uvs}, left, right) {
  return walls.filter((_, i) => {
    const u = (uvs[i * 2] % 1) * 384;
    return left < u && u < right;
  });
}

test('a twelve-storey point block has one end stair and paired loggias above the plinth', () => {
  const plan = [[0,0],[23,0],[23,16],[0,16]];
  for (const ring of [plan, [...plan].reverse()]) for (const dropBelow of [0, .5]) {
    const result = build('panel-tower', ring, {dropBelow}, 12);
    const stair = verticesInCell(result, 257, 330);
    assert.equal(stair.length, 6);
    assert.ok(stair.every(([x,y,z]) => (x < .5 || x > 22.5) && z < -6 && z > -10));
    const glazing = verticesInCell(result, 129, 255);
    assert.ok(glazing.every(([x,y,z]) => y > 2.8 && (z > .3 || z < -16.3)));
    if (dropBelow) assert.equal(glazing.length, 8 * 6);
    assert.equal(verticesInCell(result, 332, 382).length, 4 * 6);
  }
});

// Survey cuts add vertices, but every original corner must still sample the
// same floor, window and paint. Compare floor UVs rather than absolute height
// because roof triangulation independently controls clearance for roof plant.
function wallCorners({walls, uvs, colors}) {
  return new Set(walls.map(([x,,z],i) =>
    [x, z, ...uvs.slice(2*i,2*i+2), ...colors.slice(3*i,3*i+3)].map(n => Math.round(n * 1e6)).join(',')));
}

function cells({part, uvs}) {
  const ids = new Set();
  for (let i = 0; i < part.wallEnd; i++) ids.add(Math.floor(uvs[i * 2] * 3));
  return [...ids].sort((a,b) => a - b);
}

function doors({part, positions, colors}) {
  const points = [];
  // Identify the 1.57 m door quad independently of its paint.
  for (let i = part.wallEnd * 3; i < part.surfaceStart * 3; i += 18) {
    const width = Math.hypot(positions[i+3] - positions[i], positions[i+5] - positions[i+2]);
    if (Math.abs(width - 1.57) > 1e-6 || positions[i+7] <= positions[i+1]) continue;
    points.push([positions[i], positions[i+2], ...colors.slice(i,i+3)].map(n => Math.round(n * 1e6)));
  }
  return points;
}

function assertSameFacade(whole, split, family) {
  const corners = wallCorners(split);
  for (const key of wallCorners(whole)) assert.ok(corners.has(key), family + ' lost ' + key);
  assert.deepEqual(cells(split), cells(whole));
  assert.ok(doors(whole).length > 0);
  assert.deepEqual(doors(split), doors(whole));
}

function doorCentres({part, positions}) {
  const points = [];
  for (let i = part.wallEnd * 3; i < part.surfaceStart * 3; i += 18) {
    const width = Math.hypot(positions[i+3] - positions[i], positions[i+5] - positions[i+2]);
    if (Math.abs(width - 1.57) < 1e-6 && positions[i+7] - positions[i+1] > 1.2) {
      points.push(new THREE.Vector2((positions[i]+positions[i+3])/2, -(positions[i+2]+positions[i+5])/2));
    }
  }
  return points;
}

test('supplied entrances replace every guessed stair, even at gables and across survey cuts', () => {
  const centres = [[14.5, 0], [36.25, 0], [58, 4], [28.8, 12]];
  const origin = new THREE.Vector2(115, -204), angle = .62;
  const world = ([x, y]) => new THREE.Vector2(x - 29, y - 6).rotateAround(new THREE.Vector2(), angle).add(origin);
  const panel_entrances = centres.map(p => world(p).sub(origin).toArray());
  for (const family of families) for (const reverse of [false, true]) for (const dropBelow of [0, .5]) {
    const draw = plan => {
      const points = plan.map(p => world(p).toArray());
      return build(family, reverse ? points.reverse() : points, {panel_entrances, dropBelow}, 9);
    };
    const full = draw(rectangle), cut = draw(splitRectangle);
    const doors = doorCentres(cut);
    assert.equal(doors.length, centres.length);
    for (const c of centres) assert.ok(doors.some(p => p.distanceTo(world(c)) < .1), family);
    assert.deepEqual(doorCentres(full).map(p => p.toArray().map(x => x.toFixed(5))).sort(),
      doors.map(p => p.toArray().map(x => x.toFixed(5))).sort());
    assert.ok([...cut.positions, ...cut.uvs, ...cut.colors].every(Number.isFinite));
    for (let i = 0; i < cut.part.wallEnd; i += 6) {
      const key = Math.floor(cut.uvs[i * 2] * 3);
      for (let j = 1; j < 6; j++) assert.equal(Math.floor(cut.uvs[(i + j) * 2] * 3), key);
    }
  }
});

const ordinaryApartments = ['brick', 'plaster', 'rendered', 'panel'];
test('ordinary apartments replace the single guessed door on both near and medium tiles', () => {
  const apartment_entrances = [[-14.5, -6], [7.25, -6], [0, 6]];
  for (const family of ordinaryApartments) for (const dropBelow of [0, .5]) {
    for (const outline of [rectangle, splitRectangle, [...splitRectangle].reverse()]) {
      const row = build(family, outline, {apartment_entrances, dropBelow});
      const original = build(family, outline, {dropBelow});
      const doors = doorCentres(row);
      assert.equal(doors.length, 3, family);
      for (const [x,y] of apartment_entrances) {
        assert.ok(doors.some(p => p.distanceTo(new THREE.Vector2(x + 29, y + 6 + Math.sign(y)*.09)) < 1e-6));
      }
      assert.ok(!fittingFaces(row).some(({width, a, c}) => Math.abs(width - 1.65) < 1e-6 && c.y-a.y > 1.2));
      assert.equal(row.part.family, family);
      assert.deepEqual(row.positions.slice(row.part.surfaceStart * 3), original.positions.slice(original.part.surfaceStart * 3));
      assert.ok([...row.positions, ...row.uvs, ...row.colors].every(Number.isFinite));
    }
  }
});

test('only an aligned footpath end lifts the apartment door and its landing above the paving', () => {
  const lonLat = ([x, y]) => [x / 111320, y / 111132];
  const ring = [...rectangle, rectangle[0]].map(lonLat);
  const fabric = {family: 'rendered', roof: 'flat', apartment_entrances: [[-12, -6], [12, -6]]};
  const block = {id: 'slab-1', type: 'Feature', geometry: {type: 'Polygon', coordinates: [ring]},
    properties: {height_m: 25.6, floors: 8, fabric}};
  function draw(points, dropBelow = 0, props = {}) {
    const path = {id: 'walk', type: 'Feature', geometry: {type: 'LineString', coordinates: points.map(lonLat)},
      properties: {kind: 'path', highway: 'footway', width: 2, ...props}};
    const tile = wrapV1({bbox: [-.001, -.001, .001, .001], buildings: {features: [block]}, geography: {features: [path]}});
    const {items, street} = computeTile(tile, {dropBelow, roofGrid: dropBelow >= 1 ? 4 : 0});
    const p = items.find(item => item.material === 'fabric:roof').geometry.attributes.position.array;
    function heights(centre, offset) {
      const ys = [];
      for (let i = 0; i < p.length; i += 3) {
        if (Math.abs(p[i] - centre) < 2 && Math.abs(p[i+2] - offset) < 1e-5) ys.push(p[i+1]);
      }
      return ys;
    }
    return {frame: heights(17, .09), step: heights(17, 1.32), other: heights(41, .09),
      pavement: street.surfaces[0]?.geometry.attributes.position.array[1]};
  }
  const walk = [[17, 0], [17, -10]];
  const near = draw(walk);
  assert.ok(near.pavement > .6);
  assert.equal(Math.min(...near.frame), near.pavement);
  assert.ok(Math.max(...near.frame) - near.pavement >= 2);
  assert.ok(Math.abs(Math.max(...near.step) - near.pavement - .12) < 1e-5);
  assert.ok(Math.min(...near.step) < 0);
  assert.equal(Math.min(...near.other), 0);
  assert.deepEqual(draw([...walk].reverse(), .5).frame, near.frame);
  assert.deepEqual(draw(walk, 1).frame, []);
  for (const line of [[[17, -.5], [17, -10]], [[17, 0], [22, 0]], [[17, 0], [17, 5]],
                       [[17, -5], [17, 0], [17, 5]]]) {
    assert.equal(Math.min(...draw(line).frame), 0);
  }
  for (const props of [{layer: 1}, {bridge: true}, {footway: 'crossing'}]) {
    assert.equal(Math.min(...draw(walk, 0, props).frame), 0);
  }
});

test('low brick entrances reserve two metres over a walk without covering the next window', () => {
  const apartment_entrances = [[-12, -6], [12, -6]];
  const walkEndAt = x => x < 20 ? {height: .71, peak: .71, slope: 0} : undefined;
  for (const [storey, thickness] of [[2, 0], [2.04, .09], [2.18, .21]]) {
    for (const dropBelow of [0, .5]) {
      const height_m = .48 + storey * 5 + .25;
      const result = build('brick', rectangle, {apartment_entrances, walkEndAt, height_m, dropBelow});
      const faces = fittingFaces(result).filter(({a}) => Math.abs(a.x - 17) < 2);
      const door = faces.find(({width}) => Math.abs(width - 1.57) < 1e-6);
      assert.equal(door.a.y, .71);
      assert.ok(door.c.y - door.a.y >= 2);
      const hood = faces.find(({width, a, c}) => Math.abs(width - 3.3) < 1e-6 && c.y > a.y);
      if (thickness) assert.ok(Math.abs(hood.c.y - hood.a.y - thickness) < 1e-6);
      else assert.equal(hood, undefined);
      const windowBottom = .48 + storey * (1 + 30.5 / 128);
      assert.ok(faces.every(({a,b,c}) => Math.max(a.y,b.y,c.y) < windowBottom - .03));
    }
  }
});

test('a tile with raycast chimney stacks still simplifies its apartment entrances', () => {
  const lonLat = ([x, y]) => [x / 111320, y / 111132];
  const ring = [...rectangle, rectangle[0]].map(lonLat);
  const runs = [{kind: 'stacks', axis: [[10, 6], [48, 6]].map(lonLat), width_m: .8, rise_m: .8}];
  const fabric = {family: 'brick', roof: 'gabled', apartment_entrances: [[-12, -6], [12, -6]]};
  const block = {id: 'slab-1', type: 'Feature', geometry: {type: 'Polygon', coordinates: [ring]},
    properties: {height_m: 16, floors: 5, roof_plan: {runs}, fabric}};
  const tile = wrapV1({bbox: [-.001, -.001, .001, .001], buildings: {features: [block]}});
  function draw(dropBelow) {
    const {items} = computeTile(tile, {dropBelow, roofGrid: dropBelow >= 1 ? 4 : 0});
    const batch = items.find(item => item.material === 'fabric:roof');
    const {position, color} = batch.geometry.attributes;
    const roof = [], porches = [];
    for (let i = 0; i < position.array.length; i += 3) {
      const [x, y, z] = position.array.subarray(i, i + 3);
      if (y > 5) roof.push([x, y, z, ...color.array.subarray(i, i + 3)]);
      // Only porch fittings project beyond the south wall at ground level.
      if (z > .02 && y < 4) porches.push(x);
    }
    return {roof, porches};
  }
  const near = draw(0), medium = draw(.5), far = draw(1);
  assert.ok(near.porches.length > medium.porches.length);
  for (const x of [17, 41]) assert.ok(medium.porches.some(u => Math.abs(u - x) < 1));
  assert.equal(far.porches.length, 0);
  assert.ok(near.roof.some(([, y]) => y > 15.9));
  assert.deepEqual(medium.roof, near.roof);
  assert.deepEqual(far.roof, near.roof);
});

test('pitched apartment roofs leave the doors below the next slab on short storeys', () => {
  for (const [family,roof,height_m,depth,floors] of [
    ['brick','gabled',12.8,12,4], ['rendered','hipped',16,14.75,5], ['panel','gabled',13.4,12,4],
  ]) for (const dropBelow of [0,.5]) {
    const ring = [[0,0],[58,0],[58,depth],[0,depth]];
    const options = {roof,height_m,dropBelow};
    const apartment_entrances = [[-20,-depth/2],[12,-depth/2]];
    const row = build(family, ring, {...options, apartment_entrances}, floors);
    const original = build(family, ring, options, floors);
    const floor = Math.min(...row.walls.map(([,y])=>y).filter(y=>y>.48));
    assert.ok(floor-.48 < 2.1, family);
    const faces = fittingFaces(row);
    const doors = faces.filter(({width,a,c})=>Math.abs(width-1.57)<1e-6 && c.y-a.y>=2);
    const covers = faces.filter(({a,normal})=>normal.y>0 && Math.abs(a.z-1.4)<1e-6);
    assert.equal(doors.length, 2, family);
    assert.equal(covers.length, 2, family);
    const underside = floor - (family === 'panel' ? .12 : 0);
    assert.ok(covers.every(({a})=>a.y <= underside-.029), family);
    assert.deepEqual(row.positions.slice(row.part.surfaceStart*3), original.positions.slice(original.part.surfaceStart*3));
    const upper = r => r.walls.flatMap(([x,y,z],i)=>y>floor ? [[x,y,z, ...r.uvs.slice(i*2,i*2+2)]] : []);
    assert.deepEqual(upper(row), upper(original));
  }
});

test('a short wall with inadequate headroom at one door retains its entire automatic layout', () => {
  const options = {height_m:12.2, roof:'gabled', elevation:x=>x<20 ? -.4 : 0};
  const draw = apartment_entrances => build('brick', rectangle, {...options,apartment_entrances}, 4);
  assert.equal(doorCentres(draw([[-20,-6]])).length, 1);
  assert.deepEqual(draw([[-20,-6],[12,-6]]), draw());
});

test('a porch across a survey cut blanks both ground windows and keeps the upper light cells', () => {
  for (const family of ordinaryApartments) {
    const row = build(family, splitRectangle, {apartment_entrances:[[-14.5,-6]]});
    const original = build(family, splitRectangle);
    const top = result => result.walls.flatMap(([x,y,z],i) =>
      y > 13 ? [[x,y,z, ...result.uvs.slice(i*2, i*2+2)]] : []);
    assert.deepEqual(top(row), top(original));
    let opaque = 0, glazed = 0;
    for (let i = 0; i < row.part.wallEnd; i += 6) {
      const [[x,y,z],[u,,v]] = row.walls.slice(i,i+2);
      if (z !== 0 || v !== 0 || y !== .48) continue;
      const a = row.uvs[i*2], b = row.uvs[i*2+2];
      if (Math.min(x,u) < 16 && Math.max(x,u) > 13) {
        assert.equal(a, b);
        assert.ok(a * 384 > 2 && a * 384 < 26);
        opaque++;
      } else if (b > a) glazed++;
    }
    assert.equal(opaque, 2);
    assert.ok(glazed > 0);
  }
});

test('ordinary apartment layouts are optional, atomic and independent of named panel families', () => {
  const draw = (apartment_entrances, options = {}, family = 'brick', floors = 5) =>
    build(family, rectangle, {apartment_entrances, ...options}, floors, [[[20,3],[20,9],[26,9],[26,3]]]);
  const valid = [[0,-6]];
  for (const extra of [[2.19,-6], [0,0], [1,NaN], [-6,-3], [-28,-6], [9,-5.7]]) {
    assert.deepEqual(draw([...valid, extra]), draw());
  }
  for (const family of ['panel-relief', 'shopfront', 'office', 'school']) {
    assert.deepEqual(draw(valid, {}, family), draw(undefined, {}, family));
  }
  assert.deepEqual(draw(valid, {}, 'brick', 1), draw(undefined, {}, 'brick', 1));
  const far = {dropBelow:1, roofGrid:4};
  assert.deepEqual(draw(valid, far), draw(undefined, far));
  assert.equal(doorCentres(draw(valid, {dropBelow:1})).length, 0);
});

test('the measured stair occupies its own wall bay with no balcony in front', () => {
  const panel_entrances = [[-14.5, -6], [7.25, -6]];
  for (const dropBelow of [0, .5]) {
    const options = {panel_entrances, dropBelow};
    const full = build('panel-relief', rectangle, options, 9);
    const cut = build('panel-relief', splitRectangle, options, 9);
    assertSameFacade(full, cut, 'panel-relief');
    const landings = verticesInCell(cut, 332, 382), balconies = verticesInCell(cut, 129, 255);
    assert.ok(landings.length > 0 && balconies.length > 0);
    for (const [x,,z] of landings) {
      assert.equal(Math.abs(z), 0);
      assert.ok(Math.min(Math.abs(x - 14.5), Math.abs(x - 36.25)) < 1.651);
    }
    for (const [x,,z] of balconies) {
      if (Math.abs(z) < 1) assert.ok(Math.min(Math.abs(x - 14.5), Math.abs(x - 36.25)) >= 1.64);
    }
    for (const x of [14.5, 36.25]) {
      const xs = landings.map(p => p[0]).filter(v => Math.abs(v - x) <= 1.651);
      assert.ok(Math.abs((Math.min(...xs) + Math.max(...xs)) / 2 - x) < 1e-8);
    }
  }
  const far = {roofGrid: 4, dropBelow: 1};
  assert.deepEqual(build('panel-relief', rectangle, {...far, panel_entrances}), build('panel-relief', rectangle, far));
  assert.equal(doorCentres(build('panel-relief', rectangle, {panel_entrances, dropBelow: 1})).length, 0);
});

test('invalid layouts fall back as a whole, including courtyard edges, corners and close neighbours', () => {
  const holes = [[[20,3],[20,9],[26,9],[26,3]]];
  const draw = panel_entrances => build('panel-relief', rectangle, {panel_entrances}, 9, holes);
  const plain = draw(undefined), valid = [0,-6];
  const layout = Array.from({length: 16}, (_, i) => [-26 + 3 * i, -6]);
  assert.equal(doorCentres(draw(layout)).length, 16);
  for (const rows of [[], null, {}, [null], [valid, []], [valid, [9,-6,0]], [valid, [NaN,6]], [valid, ['5',-6]],
    [valid, [5,Infinity]], [valid, valid], [valid, [2.19,-6]], [valid, [-27.96,-6]], [valid, [11,-5.749]],
    [valid, [-6,-3]], [valid, [0,0]], [...layout, [24,-6]]]) {
    assert.deepEqual(draw(rows), plain);
  }
  const edgeCases = draw([[0,-6], [2.2,-6.25], [-27.95,-5.75]]);
  assert.equal(doorCentres(edgeCases).length, 3);
  assert.deepEqual(build('panel', rectangle, {panel_entrances: [valid]}), build('panel'));
  assert.deepEqual(build('panel-loggia', rectangle, {panel_entrances: [valid]}, 1), build('panel-loggia', rectangle, {}, 1));
});

// The 14.4 m end walls are both longer than any individual front or rear span.
const pairedEntries = [[0,0],[4,0],[4,1.3],[12,1.3],[12,0],[20,0],[20,1.3],[28,1.3],[28,0],[32,0],
  [32,14.4],[30,14.4],[30,15.6],[18,15.6],[18,14.4],[14,14.4],[14,15.6],[2,15.6],[2,14.4],[0,14.4]];

function fittingFaces({positions, part}) {
  const faces = [];
  for (let i = part.wallEnd*3; i < part.surfaceStart*3; i += 18) {
    const [a,b,c] = [i,i+3,i+6].map(j => new THREE.Vector3().fromArray(positions,j));
    faces.push({a,b,c, width:a.distanceTo(b), normal:b.clone().sub(a).cross(c.clone().sub(a))});
  }
  return faces;
}

test('low landings follow the higher corner but avoid steep or obstructed approaches', () => {
  const ring = [[0,0],[6,0],[6,1.2],[12,1.2],[12,0],[18,0],[18,12],[0,12]];
  const draw = (outline, options) => fittingFaces(build('panel-relief', outline, {panel_entrances:[[0,-4.8]], ...options}));
  const steps = faces => faces.filter(({a,width,normal}) => a.y > 0 && a.y < .35 && width > 1.8 && normal.y > 0);
  for (const outline of [ring,[...ring].reverse()]) {
    const faces = draw(outline);
    assert.equal(steps(faces).length, 1);
    const [step] = steps(faces);
    assert.ok(Math.abs(step.a.y - .12) < 1e-7);
    assert.ok(Math.abs(step.width - 2.44) < 1e-7 && Math.abs(step.b.distanceTo(step.c) - .64) < 1e-7);
    const canopy = faces.filter(({a,b,c,normal}) => a.y > 2 && normal.y && Math.abs(b.distanceTo(c)-1.3) < 1e-7);
    assert.equal(canopy.length, 2);
    canopy.sort((a,b) => a.a.y-b.a.y);
    assert.ok(canopy[0].normal.y < 0 && canopy[1].normal.y > 0);
    const [climb] = steps(draw(outline,{elevation:(x,z) => (z+1.2)*.16}));
    assert.ok(climb.a.y > .64 * .16 && climb.a.y < .20);
    assert.equal(steps(draw(outline,{elevation:x => (x-9)*.3})).length, 0);
    assert.equal(steps(draw(outline,{dropBelow:.5})).length, 0);
  }
  assert.equal(steps(draw(rectangle,{panel_entrances:[[0,-6]]})).length, 1);
  assert.equal(steps(draw(pairedEntries,{panel_entrances:undefined})).length, 2);
  const obstructed = draw([[0,0],[9.2,.3],[7.8,1.2], ...ring.slice(3)]);
  assert.ok(obstructed.some(({width}) => Math.abs(width - 1.57) < 1e-7));
  assert.equal(steps(obstructed).length, 0);
});

test('panel entrances repeat by construction and keep near details out of coarser tiles', () => {
  const types = [
    ['panel-balcony', 5, 'open', 1.20], ['panel-relief', 5, 'recessed', .64],
    ['panel-loggia', 9, 'sheltered', 1.32], ['panel-relief', 9, 'raised', 1.24],
    ['panel-tower', 12, 'tower', 1.55], ['panel-renovated', 5, 'glazed', 1.14],
  ];
  for (const [family, floors, type, depth] of types) {
    assert.equal(panelEntranceType(family, floors), type);
    for (const coords of [rectangle, [...rectangle].reverse()]) {
      const draw = dropBelow => build(family, coords, {panel_entrances:[[-12,-6],[12,-6]], dropBelow}, floors);
      const close = draw(0), mid = draw(.5);
      assert.deepEqual(doors(close), doors(mid));
      assert.equal(doors(close).length, 2);
      const landings = row => fittingFaces(row).filter(({a,b,c,width,normal}) =>
        a.y < .4 && width > 2 && normal.y > 0 && Math.abs(b.distanceTo(c) - depth) < 1e-6);
      assert.equal(landings(close).length, 2, type);
      assert.equal(landings(mid).length, 0, type);
      assert.equal(doors(draw(1)).length, 0);
      // The upright pull sits on the opening leaf, on the same side for either winding.
      const pulls = fittingFaces(close).filter(({a,b,c,width}) =>
        Math.abs(width - .04) < 1e-7 && Math.abs(c.y - b.y - .31) < 1e-7 && Math.abs(a.z - .18) < 1e-7);
      assert.deepEqual(pulls.map(({a,b}) => Math.round((a.x+b.x)*50)).sort(), [1681,4081]);
    }
  }
});

test('raised entries keep the flight and both handrails inside the bay, or use a low landing', () => {
  const draw = (options = {}) => fittingFaces(build('panel-relief', rectangle,
    {panel_entrances:[[-27.95,-6]], ...options}, 9));
  const treads = faces => faces.filter(({a,width,normal}) => a.y < .4 && width > 1.8 && normal.y > 0);
  const flat = draw();
  const steps = treads(flat);
  assert.deepEqual(steps.map(({a}) => Math.round(a.y*100)), [36,24,12]);
  assert.ok(steps.every(({a,b}) => Math.min(a.x,b.x) > 0 && Math.max(a.x,b.x) < 2.1));
  const posts = faces => faces.filter(({a,b,c,width}) => Math.abs(width-.05) < 1e-7 &&
    a.z === b.z && Math.abs(c.y-a.y-.9) < 1e-7);
  assert.equal(posts(flat).length, 6);
  const slope = draw({elevation:(x,z) => z > 1.5 ? (x-1.05)*.2 : 0});
  assert.equal(treads(slope).length, 1);
  assert.equal(posts(slope).length, 0);
  assert.equal(posts(draw({dropBelow:.5})).length, 0);
});

test('the whole entrance bay stays opaque below the stair windows, even across a survey cut', () => {
  for (const family of families) for (const dropBelow of [0,.5]) for (const floors of [5,9]) {
    const row = build(family, splitRectangle, {dropBelow, panel_entrances:[[-14.5,-6]]}, floors);
    const panels = [], stairs = [];
    for (let i = 0; i < row.part.wallEnd; i += 6) {
      const [[x,y,z],[u,,v],[,top]] = row.walls.slice(i,i+3);
      if (Math.abs(z) > .5 || z !== v || Math.min(x,u) >= 16.14 || Math.max(x,u) <= 12.86) continue;
      const texels = [i,i+1].map(j => row.uvs[2*j] % 1 * 384);
      if (y === .48) {
        assert.ok(texels.every(t => t > 4.99 && t < 17.01), family);
        assert.equal(Math.abs(z), 0);
        panels.push({x,u,top});
      } else if (Math.min(...texels) > 257) stairs.push(y);
    }
    assert.equal(panels.length, 2, family);
    assert.equal(panels[0].u, panels[1].x);
    assert.ok(panels[0].x < 13 && panels[1].u > 16);
    const bottom = Math.min(...stairs);
    assert.ok(panels.every(p => p.top === bottom), family);
    const cap = fittingFaces(row).find(({a,b,width,normal}) =>
      a.y > 2 && a.z > 1 && (a.x+b.x) / 2 === 14.5 && width > 2 && normal.y > 0);
    assert.ok(cap && cap.a.y < bottom, family);
  }
});

test('automatic tower stairs have a closed sill above the porch roof', () => {
  const row = build('panel-tower', [[0,0],[23,0],[23,16],[0,16]], {}, 12);
  const bottom = Math.min(...verticesInCell(row,257,330).map(([,y]) => y));
  assert.ok(bottom > 2.82 && Number.isFinite(bottom));
  assert.ok(fittingFaces(row).some(({a,b,c,normal}) =>
    a.y === bottom && normal.y > 0 && Math.abs(b.distanceTo(c) - .48) < 1e-7));
});

test('basement lights avoid doors and require exposed foundations on both ends', () => {
  const panes = elevation => fittingFaces(build('panel-loggia',rectangle,{elevation,panel_entrances:[[-26,-6]]}))
    .filter(({a,width,c}) => Math.abs(width-.82) < 1e-7 && Math.abs(c.y-a.y-.29) < 1e-7 && a.z > 0);
  assert.equal(panes(() => 0).length, 0);
  const exposed = panes(() => -2);
  assert.ok(exposed.length > 0 && exposed.every(({a}) => a.x > 5));
  assert.equal(panes(x => x > 8.5 ? 0 : -2).length, 0);
  // The light centre is outside the porch but its frame would cross a side wall.
  const offset = build('panel-loggia', rectangle, {elevation:() => -2, panel_entrances:[[-24.3,-6]]});
  const frames = fittingFaces(offset).filter(({a,width,c}) =>
    Math.abs(width-.96) < 1e-7 && Math.abs(c.y-a.y-.42) < 1e-7 && a.z > 0);
  assert.ok(frames.length > 0 && frames.every(({a}) => a.x > 6));
});

test('paired stairs follow the recessed side after rotation, reversal and survey cuts', () => {
  const origin = new THREE.Vector2(38, -164);
  for (const angle of [0, .63, 1.94]) for (const clockwise of [false, true]) {
    const ring = pairedEntries.map(([x,y]) => new THREE.Vector2(x,y).rotateAround(new THREE.Vector2(), angle).add(origin));
    if (clockwise) ring.reverse();
    const split = ring.flatMap((p,i) => [p, p.clone().lerp(ring[(i+1) % ring.length], .5)]);
    const local = p => p.clone().sub(origin).rotateAround(new THREE.Vector2(), -angle);
    for (const outline of [ring, split]) {
      const {normal, entrances, length, width} = panelReliefProfile(outline, 'panel-relief', 5);
      assert.ok(Math.abs(length - 32) < 1e-8 && Math.abs(width - 15.6) < 1e-8);
      assert.ok(normal.distanceTo(new THREE.Vector2(Math.sin(angle), -Math.cos(angle))) < 1e-8);
      for (const x of [8, 24]) assert.ok(entrances.some(p => local(p).distanceTo(new THREE.Vector2(x, 1.3)) < 1e-8));
      for (const dropBelow of [0, .5]) {
        const result = build('panel-relief', outline.map(p => p.toArray()), {dropBelow});
        assert.equal(doors(result).length, 2);
        const stair = verticesInCell(result, 332, 382), glazing = verticesInCell(result, 129, 255);
        assert.ok(stair.length > 0 && glazing.length > 0);
        for (const [x,,z] of stair) {
          const p = local(new THREE.Vector2(x, -z));
          assert.ok(Math.abs(p.y - 1.3) < 1e-8 && Math.min(Math.abs(p.x - 8), Math.abs(p.x - 24)) < 1.34);
        }
        for (const [x,,z] of glazing) assert.ok(local(new THREE.Vector2(x, -z)).y > 14);
        for (let i = 0; i < result.part.wallEnd; i += 6) {
          const [a, b] = result.walls.slice(i, i + 2).map(([x,,z]) => local(new THREE.Vector2(x, -z)));
          if (Math.abs(a.x - b.x) > 1e-8 || Math.min(Math.abs(a.x), Math.abs(a.x - 32)) > 1e-8) continue;
          for (let j = 0; j < 6; j++) {
            const u = (result.uvs[(i+j)*2] % 1) * 384;
            assert.ok(u > 4 && u < 18, 'blank ends sample the solid concrete strip');
          }
        }
      }
    }
  }
});

test('the two entrances have nine landing windows each and keep their canopy and light cells', () => {
  const whole = build('panel-relief', pairedEntries);
  const split = pairedEntries.flatMap(([x,y], i) => {
    const [u,v] = pairedEntries[(i+1) % pairedEntries.length];
    return [[x,y], [(x+u)/2,(y+v)/2]];
  });
  assertSameFacade(whole, build('panel-relief', split), 'panel-relief');
  const landings = new Map();
  for (let i = 0; i < whole.part.wallEnd; i += 6) {
    const cell = Math.floor(whole.uvs[2 * i] * 3);
    const u = (whole.uvs[2 * i] % 1) * 384;
    for (let j = 0; j < 6; j++) assert.equal(Math.floor(whole.uvs[2 * (i+j)] * 3), cell);
    if (u > 332 && u < 382 && whole.uvs[2*i+5] - whole.uvs[2*i+1] > .5) {
      landings.set(cell, (landings.get(cell) ?? 0) + 1);
    }
  }
  assert.deepEqual([...landings.values()], [9,9]);
  const fittings = whole.positions.slice(whole.part.wallEnd * 3, whole.part.surfaceStart * 3);
  for (const x of [8, 24]) {
    assert.ok(fittings.some((n, i) => i % 3 === 0 && Math.abs(n - (x - 1.57/2)) < 1e-6 && Math.abs(fittings[i+2] + 1.21) < 1e-6));
    assert.ok(fittings.some((n, i) => i % 3 === 0 && Math.abs(n - (x - 8/6)) < 1e-6 && Math.abs(fittings[i+2]) < 1e-6));
  }
  assert.equal(doors(build('panel-relief', pairedEntries, {roofGrid:4, dropBelow:1})).length, 0);
});

test('a tall foundation does not stretch downhill doors to the height of two storeys', () => {
  for (const family of families) {
    const shape = family === 'panel-relief' ? pairedEntries : rectangle;
    const {part, positions} = build(family, shape, {elevation: () => -3.2});
    let found = 0;
    for (let i = part.wallEnd * 3; i < part.surfaceStart * 3; i += 18) {
      const width = Math.hypot(positions[i+3] - positions[i], positions[i+5] - positions[i+2]);
      if (Math.abs(width - 1.57) > 1e-6 || positions[i+7] <= positions[i+1]) continue;
      assert.equal(positions[i+1], -3.2);
      assert.ok(Math.abs(positions[i+7] - positions[i+1] - 2.43) < 1e-6);
      found++;
    }
    assert.ok(found > 0, family);
  }
});

test('the paired stair profile excludes other sizes, designs and ambiguous recesses', () => {
  const match = (plan, family = 'panel-relief', floors = 5) =>
    panelReliefProfile(plan.map(p => new THREE.Vector2(...p)), family, floors);
  for (const family of families.filter(f => f !== 'panel-relief')) assert.equal(match(pairedEntries, family), null);
  assert.equal(match(pairedEntries, 'panel-relief', 9), null);
  assert.equal(match(pairedEntries.map(([x,y]) => [x * 1.12, y])), null);
  assert.equal(match(pairedEntries.map(([x,y]) => [x, y * .9])), null);
  assert.equal(match(pairedEntries.map(([x,y]) => [x, y === 1.3 && x < 15 ? .54 : y])), null);
  assert.ok(match(pairedEntries.map(([x,y]) => [x, y === 1.3 ? .55 : y])));
  assert.equal(match(pairedEntries.map(([x,y]) => [x === 4 ? 7 : x === 12 ? 9 : x, y])), null);
  const half = pairedEntries.slice(0, 10);
  assert.equal(match([...half, ...half.map(([x,y]) => [32-x, 15.6-y])]), null);
});

test('eight short edges per long side retain the bays and painted ends of a 58 x 12 m slab', () => {
  for (const family of families) for (const dropBelow of [0, .5]) {
    const options = {dropBelow, gable_color:'#d66c4e'};
    const whole = build(family, rectangle, options);
    const split = build(family, splitRectangle, options);
    assertSameFacade(whole, split, family);
    if (family === 'panel-balcony') {
      assert.ok(split.walls.every(([x]) => x >= 0 && x <= 58));
      assert.ok(split.walls.some(([x,y,z]) => z > .8));
      assert.ok(split.walls.some(([x,y,z]) => z < -12.8));
    }
  }
});

test('the tile worker keeps projecting balconies on the long sides of a split slab', () => {
  function bounds(plan, dropBelow) {
    const ring = [...plan, plan[0]].map(([x,y]) => [x/111320, y/111132]);
    const feature = {id:'slab-1', type:'Feature', geometry:{type:'Polygon',coordinates:[ring]},
      properties:{height_m:14.25, floors:5, fabric:{family:'panel-balcony', roof:'flat'}}};
    const tile = wrapV1({bbox:[-.001,-.001,.001,.001],buildings:{features:[feature]}});
    const wall = computeTile(tile, {dropBelow}).items.find(item => item.material === 'fabric:wall');
    const positions = wall.geometry.attributes.position.array;
    const x = positions.filter((_,i) => i % 3 === 0), z = positions.filter((_,i) => i % 3 === 2);
    return [Math.min(...x), Math.max(...x), Math.min(...z), Math.max(...z)];
  }
  for (const dropBelow of [0, .5]) assert.deepEqual(bounds(splitRectangle, dropBelow), bounds(rectangle, dropBelow));
});

test('survey splits preserve real steps and the mapped stair on a stepped slab', () => {
  const plan = [[0,0],[12,0],[12,-1.2],[17,-1.2],[17,0],[47,0],[47,12],[0,12]];
  const split = [[0,0],[6,0],[12,0],[12,-.6],[12,-1.2],[14,-1.2],[17,-1.2],[17,0],[34,0],[47,0],[47,12],[20,12],[0,12]];
  for (const family of families) for (const dropBelow of [0, .5]) {
    const whole = build(family, plan, {dropBelow}, 9);
    const result = build(family, split, {dropBelow}, 9);
    assertSameFacade(whole, result, family);
    assert.ok(result.positions.some((x,i) => i % 3 === 0 && x === 14 && result.positions[i+2] === 1.2));
  }
});

test('survey splits keep the original outline and continuous bays across windows, loggias and stairs', () => {
  // The first point bisects a long side across the end of the ring. Another
  // cuts a stair face, and a short segment cuts through a projecting stack.
  const plan = [[11.9,.007],[23,0],[23,8],[23,16],[22.4,16],[0,16],[0,8],[0,0]];
  const simple = [[23,0],[23,16],[0,16],[0,0]];
  for (const family of families) for (const dropBelow of [0, .5]) {
    const result = build(family, plan, {dropBelow}, 12);
    const whole = build(family, simple, {dropBelow}, 12);
    assert.deepEqual(cells(result), cells(whole));
    assert.ok(result.walls.some(([x,y,z]) => x === 11.9 && z === -.007));
    // Both halves of the cut have identical vertex coordinates and atlas U
    // values. No additional transverse wall closes off the stack at the cut.
    const seam = [];
    for (let i = 0; i < result.part.wallEnd; i += 6) {
      const [a,b] = result.walls.slice(i,i+2);
      if (a[0] !== 22.4 && b[0] !== 22.4) continue;
      assert.notEqual(a[0], b[0]);
      const j = a[0] === 22.4 ? i : i + 1;
      seam.push([...result.walls[j], result.uvs[2 * j]]);
    }
    assert.ok(seam.length >= 2);
    for (const v of seam) assert.equal(seam.filter(w => w.every((x,k) => x === v[k])).length, 2);
  }
});

test('ten-storey blocks retain stepped returns and put a single stair on either plan', () => {
  const stepped = [[0,0],[7,0],[7,1],[10,1],[10,0],[14,0],[14,1],[17,1],[17,0],[24,0],
    [24,18],[17,18],[17,17],[14,17],[14,18],[10,18],[10,17],[7,17],[7,18],[0,18]];
  for (const ring of [stepped, [...stepped].reverse(), rectangle]) {
    const result = build('panel-tower', ring, {}, 10);
    assert.equal(verticesInCell(result, 257, 330).length, 6);
    assert.ok(verticesInCell(result, 129, 255).length > 0);
    const depth = ring === rectangle ? 12 : 18;
    assert.ok(result.walls.every(([x,y,z]) => z <= 0 && z >= -depth));
    for (const [x, v] of ring) assert.ok(result.walls.some(([u,y,z]) => u === x && z === -v));
  }
});

test('insulated blocks use enclosed stacks without building a mesh per floor', () => {
  for (const floors of [5, 9]) {
    const result = build('panel-renovated', rectangle, {}, floors);
    const glazing = verticesInCell(result, 129, 255);
    assert.ok(glazing.length > 0);
    assert.equal(new Set(glazing.map(([,y]) => y)).size, 2);
    assert.ok(glazing.every(([x,y,z]) => Math.abs(z + .24) < .001 || Math.abs(z + 11.76) < .001));
    assert.ok(verticesInCell(result, 257, 330).length > 0);
    assert.ok(verticesInCell(result, 332, 382).length > 0);
  }
});

test('courtyards and single-storey buildings have no projecting balcony walls', () => {
  for (const family of families) {
    const courtyard = [[6,3],[6,9],[42,9],[42,3]];
    const {walls} = build(family, rectangle, {}, 5, [courtyard]);
    assert.ok(walls.every(([x,y,z]) => !(x > 6 && x < 42 && z > -9 && z < -3)));
    assert.ok(build(family, rectangle, {}, 1).walls.every(([x,y,z]) => z <= 0 && z >= -12));
  }
});

test('the night mask covers glass and leaves concrete screens, rails and mullions dark', () => {
  for (const family of families) {
    const points = [[44,60],[175,30],[202,98],[281,65],[25,4],[349,55],[281,41],[281,35],[146,22],[146,26]];
    const mask = [];
    paintFacade(family, palettes[family][0], true)({
      createLinearGradient: () => ({addColorStop(){}}),
      fillRect(x,y,w,h) {
        points.forEach(([u,v],i) => {
          if (x<=u && u<x+w && y<=v && v<y+h) mask[i] = this.fillStyle;
        });
      },
    });
    const retrofit = family === 'panel-renovated', tower = family === 'panel-tower';
    assert.deepEqual(mask, ['#fff','#fff','#000',retrofit ? '#fff' : '#000','#000','#fff',
      tower ? '#fff' : '#000',tower || retrofit ? '#fff' : '#000',retrofit ? '#fff' : '#000','#fff'], family);
  }
});
