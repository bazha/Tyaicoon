import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {installWater, installWaterSliced, pointInRings} from '../src/hydrography.js';
import {nearWaters} from '../src/water-setup.js';

test('island and shore use the same even-odd rule for map inspection and river height',()=>{
  const rings=[[[0,0],[4,0],[4,4],[0,4]],[[1,1],[2,1],[2,2],[1,2]]];
  assert.ok(pointInRings(.5,.5,rings));
  assert.equal(pointInRings(1.5,1.5,rings),false);
  assert.equal(pointInRings(5,3,rings),false);
});

test('long river cuts close the gap to lower terrain without raising the surface', async () => {
  const {installWater} = await import('../src/hydrography.js');
  const model = {project: p => p, elevation: () => 0};
  function render(waterType, length) {
    const meshes = [];
    const polygon = {geometry: {coordinates: [[[0,0],[6,0],[6,length],[0,length],[0,0]]]},
      properties: {role: 'surface', waterType, level: {origin: [0,0], elevation: 0, east: 0, north: 0}}};
    const water = installWater({version: 1, features: [polygon]}, model, {add: m => meshes.push(m)}, 0, false);
    assert.equal(water.heightAt(2, 2), 0);
    const walls = meshes.find(m => !water.pickable.includes(m)).geometry.attributes.position;
    const minY = Math.min(...Array.from({length: walls.count}, (_, i) => walls.getY(i)));
    for (const mesh of meshes) {
      mesh.geometry.dispose();
      mesh.material.dispose();
    }
    return {minY, count: walls.count};
  }
  const river = render('river', 60);
  const pond = render('pond', 60);
  assert.equal(river.count, pond.count);
  assert.ok(river.minY <= -9);
  assert.equal(pond.minY, -.75);
  assert.equal(render('river', 12).minY, -.75);
});

test('neither opening nor final water raises a lip above the water plane', async () => {
  const model = {project: p => p, elevation: () => 55};
  const layer = {version: 1, features: [{
    geometry: {coordinates: [[[0,0],[6,0],[6,25],[0,25],[0,0]]]},
    properties: {role: 'surface', waterType: 'river', level: {origin: [0,0], elevation: 80, east: 0, north: 0}},
  }]};
  for (const summer of [false, true]) for (const install of [installWater, installWaterSliced]) {
    const meshes = [];
    const water = await install(layer, model, {add: m => meshes.push(m)}, 100, summer, false, {ground: () => -17});
    assert.equal(water.heightAt(2, 2), -20);
    const walls = meshes.find(m => !water.pickable.includes(m)).geometry.attributes.position;
    assert.ok(Math.abs(Math.max(...Array.from({length: walls.count}, (_, i) => walls.getY(i))) + 20) < .001);
    for (const mesh of meshes) { mesh.geometry.dispose(); mesh.material.dispose(); }
  }
});

test('water built in slices on a terrain snapshot has the geometry of the one-piece water, though the terrain changes meanwhile', async () => {
  // The viewer builds the provisional water this way before the first frame (main.js): tiles arrive between slices.
  let lift = 0;
  const hills = (x, z) => 2 + Math.sin(x / 3) * Math.cos(z / 4) * 1.5;
  const model = {project: ([x, z]) => [x, z], elevation: (x, z) => hills(x, z) + lift};
  const lake = {geometry: {coordinates: [[[0, 0], [24, 0], [24, 16], [0, 16], [0, 0]], [[8, 5], [12, 5], [12, 9], [8, 9], [8, 5]]]},
    properties: {role: 'surface', waterType: 'pond'}};
  const river = {geometry: {coordinates: [[-6, 8], [10, 7], [30, 9]]}, properties: {role: 'channel', waterType: 'river', width_m: 5}};
  const stream = {geometry: {coordinates: [[12, -6], [13, 10], [12, 24]]}, properties: {role: 'channel', waterType: 'stream'}};
  const layer = {version: 1, features: [lake, river, stream]};
  const arrays = group => group.children.map(mesh => Object.fromEntries(
    Object.entries(mesh.geometry.attributes).map(([name, attribute]) => [name, Array.from(attribute.array)])));
  const once = new THREE.Group(), whole = installWater(layer, model, once, 0, false, false, {provisional: true});
  const slices = async ground => {
    lift = 0;
    const staged = new THREE.Group(), pauses = [];
    const built = await installWaterSliced(layer, model, staged, 0, false, false, {
      provisional: true, sliceMs: 0, ground, pause: async () => { pauses.push(1); lift = 5; }});   // the live terrain moves
    lift = 0;
    return {staged, built, pauses: pauses.length};
  };
  const {staged, built, pauses} = await slices(hills);   // the snapshot: the terrain as it was when the build began
  assert.ok(pauses > 10, `built in ${pauses + 1} slices`);
  assert.ok(once.children.length >= 3);
  assert.deepEqual(arrays(staged), arrays(once));
  for (const [x, z] of [[2, 2], [10, 7], [20, 8], [13, 12], [6, 14]]) assert.equal(built.heightAt(x, z), whole.heightAt(x, z));
  // Without a snapshot the moving terrain changes the water: why the viewer passes one.
  assert.notDeepEqual(arrays((await slices(model.elevation)).staged), arrays(once));
  assert.deepEqual(built.surfaces.map(surface => surface.bounds), whole.surfaces.map(surface => surface.bounds));
});

const model = {
  project: ([x, z]) => [x, z],
  elevation: () => 3,
};

test('water lookup keeps projected shorelines, holes and the first overlapping surface', () => {
  const surface = (coordinates, elevation) => ({
    geometry: {coordinates},
    properties: {role: 'surface', level: {origin: [0, 0], elevation, east: 0, north: 0}},
  });
  const outer = [[0, 0], [8, 0], [8, 6], [0, 6], [0, 0]];
  const hole = [[2, 2], [4, 2], [4, 4], [2, 4], [2, 2]];
  const other = [[3, 1], [10, 1], [10, 5], [3, 5], [3, 1]];
  const project = ([x, z]) => [x - 5.25, 2.5 - z];
  const layer = {version: 1, features: [surface([outer, hole], 10), surface([other], 20)]};
  const result = installWater(layer, {...model, project}, new THREE.Scene(), 0, false);
  assert.deepEqual(result.surfaces[0].bounds, [-5.25, -3.5, 2.75, 2.5]);
  for (const [x, z, expected] of [
    [0, 6, 10], [0, 0, undefined], [2, 3, undefined], [3, 3, 20],
    [4, 3, 10], [6, 3, 10], [8, 3, 20], [10, 3, undefined],
  ]) {
    assert.equal(result.heightAt(...project([x, z])), expected, `at ${x}, ${z}`);
  }
});

test('channel strips skip wet midpoints and retain dry shore and island samples', () => {
  const outer = [[0, 0], [12, 0], [12, 4], [0, 4], [0, 0]];
  const hole = [[3, 1], [6, 1], [6, 3], [3, 3], [3, 1]];
  const surface = {geometry: {coordinates: [outer, hole]}, properties: {role: 'surface'}};
  const channel = {geometry: {coordinates: [[-4.5, 2], [13.5, 2]]}, properties: {role: 'channel'}};
  const result = installWater({version: 1, features: [surface, channel]}, model, new THREE.Scene(), 0, false);
  const positions = result.pickable.find(m => m.userData.feature === channel).geometry.attributes.position;
  assert.equal(positions.count, 3 * 6);
  assert.deepEqual([0, 6, 12].map(i => positions.getX(i)), [-4.5, 1.5, 10.5]);
});

test('shared subdivision vertices preserve the nearest profile height, current and ties across long reaches', () => {
  const bend = Array.from({length: 49}, (_, i) => [Math.min(i, 24)*2.5, Math.max(i-24, 0)*2.5]);
  const profile = bend.map(([x, z]) => [x, z, 100 + (x+z)/10]);
  const surface = {
    geometry: {coordinates: [[[0,0],[60,0],[60,60],[0,60],[0,0]]]},
    properties: {role: 'surface', channelIds: ['bend'], level: {profile}},
  };
  const channel = {
    geometry: {coordinates: bend},
    properties: {role: 'channel', hydroId: 'bend', flow: 'downstream'},
  };
  const result = installWater({version: 1, features: [surface, channel]}, model, new THREE.Scene(), 100, false);
  // The preceding query selects the final reach. At the bisector the first
  // reach must still win, even when it is far from the last sample.
  assert.equal(result.heightAt(59, 55), 11.5);
  assert.equal(result.heightAt(5, 55), .5);
  assert.equal(result.heightAt(5 + 1e-8, 55), 11.5);
  assert.equal(result.heightAt(5 - 1e-8, 55), (5 - 1e-8)/10);
  const {position, current} = result.pickable[0].geometry.attributes;
  assert.ok(position.count > 6);
  for (let i=0;i<position.count;i++) {
    const x = position.getX(i), z = position.getZ(i);
    const first = z <= 60-x;
    assert.ok(Math.abs(position.getY(i) - (first ? x/10 : 6 + z/10)) < 1e-5);
    assert.equal(current.getX(i), first ? 1 : 0);
    assert.equal(current.getY(i), first ? 0 : 1);
  }
});

test('adjacent channel strips reuse the terrain at their shared endpoints', () => {
  const channel = {geometry: {coordinates: [[0,0],[12,0]]}, properties: {role: 'channel', width_m: 2}};
  let samples = 0;
  const elevation = (x, z) => { samples++; return x - 2*z; };
  const result = installWater({version: 1, features: [channel]}, {...model, elevation}, new THREE.Scene(), 0, false);
  const {position} = result.pickable[0].geometry.attributes;
  assert.equal(position.count, 24);
  assert.equal(samples, 10);
  for (let i=0;i<position.count;i++) {
    assert.ok(Math.abs(position.getY(i) - (position.getX(i) - 2*position.getZ(i) + .2)) < 1e-5);
  }
});

const water = level => installWater({version: 1, features: [{
  id: 'river',
  geometry: {type: 'Polygon', coordinates: [[
    [-2, -2], [62, -2], [62, 62], [58, 62], [58, 2], [-2, 2], [-2, -2],
  ]]},
  properties: {level, role: 'surface', waterType: 'river'},
}]}, model, new THREE.Scene(), 100, false, true);

test('a water profile follows the grade through a bend and across the full width', () => {
  const river = water({profile: [[0, 0, 110], [60, 0, 106], [60, 60, 104]]});
  assert.equal(river.heightAt(30, 0), 8);
  assert.equal(river.heightAt(30, 1), 8);
  assert.equal(river.heightAt(59, 30), 5);
  assert.equal(river.heightAt(61, 30), 5);
  assert.equal(river.heightAt(-1, 0), 10);
  assert.equal(river.heightAt(60, 61), 4);
  assert.equal(river.heightAt(30, 30), undefined);

  const vertices = river.pickable[0].geometry.attributes.position;
  let interior = false;
  for (let i = 0; i < vertices.count; i++) {
    const x = vertices.getX(i), y = vertices.getY(i), z = vertices.getZ(i);
    if (z > 20 && z < 40) {
      interior = true;
      assert.ok(Math.abs(y - (6 - z / 30)) < 1e-5);
    }
    const sampled = river.heightAt(x, z);
    if (sampled !== undefined) assert.ok(Math.abs(y - sampled) < 1e-5);
  }
  assert.ok(interior, 'the mesh samples the grade between shoreline vertices');
});

test('planar water and terrain-relative fallback keep their existing heights', () => {
  assert.equal(water({origin: [0, 0], elevation: 104, east: .1, north: -.2}).heightAt(30, 0), 7);
  assert.equal(water().heightAt(30, 0), 3.22);
});

test('water faces close down from the rendered edge even over a hump in the terrain', () => {
  for (const level of [undefined, {profile: [[0, 0, 5], [12, 0, 6], [48, 0, 5]]}]) {
    const scene = new THREE.Scene();
    const shape = {geometry: {coordinates: [[[0,0],[48,0],[48,12],[0,12],[0,0]]]}, properties: {role: 'surface', level}};
    const water = installWater({version: 1, features: [shape]},
      {...model, elevation: x => 24 - Math.abs(24 - x)}, scene, 0, false);
    const top = water.pickable[0].geometry.attributes.position;
    const bank = scene.children.find(m => !water.pickable.includes(m));
    const walls = bank.geometry.attributes.position;
    for (let i = 0; i < walls.count; i += 6) {
      for (const j of [i + 1, i + 5]) {
        const point = new THREE.Vector3().fromBufferAttribute(walls, j);
        assert.ok(Array.from({length: top.count}, (_, k) => new THREE.Vector3().fromBufferAttribute(top, k))
          .some(v => v.equals(point)), 'the bank starts on the actual triangulated surface');
      }
    }
  }
});

test('the water built for the opening is what reaches into its tiles', () => {
  const feature = (id, type, coordinates) => ({id, geometry: {type, coordinates}, properties: {}});
  const lake = feature('lake', 'Polygon', [[[-900, -900], [900, -900], [900, 900], [-900, -900]]]);
  const hydro = {version: 1, features: [lake,
    feature('stream', 'LineString', [[90, 50], [300, 50]]), feature('far', 'LineString', [[400, 0], [500, 0]]), feature('pier', 'Point', [40, 40])]};
  const near = nearWaters(hydro, point => point, [[0, 0, 100, 100]]);
  assert.deepEqual(near.features.map(f => f.id), ['lake', 'stream', 'pier']);
  assert.equal(near.version, 1);
  assert.equal(hydro.features.length, 4);
});
