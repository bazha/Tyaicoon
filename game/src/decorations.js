// SPDX-License-Identifier: GPL-3.0-or-later
// Decorations that a place puts up for some days of the year (manifest `decorations`, harness/decorations.py).
// Each group has its own days and its own small file, which is asked for on the first day shown that is one of them. After
// that the group is only shown and hidden, so moving the date back and forth never loads or adds it twice. The date and the
// lamps come from the city clock (city-clock.js): by day the objects stand unlit, at dusk they light up with the street lamps.
// With the city calendar (city-calendar.js) a group can have a light of its own, such as a garland that goes out at 23:00.
// All sites of a group are merged: one draw by day, at most three with the lights on.
// In a city joined from districts (calendar-areas.js) a group has a box. Such a group is loaded only while the camera is near it and
// is taken apart when the camera leaves, and only so many of them exist at once, the nearest first.
import * as THREE from 'three';
import {lightPower, standsOn} from './city-calendar.js';
import {boxDistance, groundBox, LEAVE, moveGate} from './calendar-areas.js';
import {createFestiveHomes} from './festive-homes.js';
import {fetchNamed, pause, readWanted} from './named-fetch.js';

export {standsOn};

// A tube of four sides along its path; a model's east, north, up become the viewer's x, y, z.
function tubeMesh({path, radius}) {
  const sides = 4, position = [], index = [], points = [];
  for (let i = 0; i < path.length; i += 3) points.push(new THREE.Vector3(path[i], path[i + 2], -path[i + 1]));
  const along = new THREE.Vector3(), u = new THREE.Vector3(), v = new THREE.Vector3();
  points.forEach((p, i) => {
    along.subVectors(points[Math.min(i + 1, points.length - 1)], points[Math.max(i - 1, 0)]).normalize();
    u.set(0, 1, 0);
    if (Math.abs(along.y) > 0.9) u.set(1, 0, 0);
    v.crossVectors(along, u).normalize();
    u.crossVectors(v, along);
    for (let k = 0; k < sides; k++) {
      const a = 2 * Math.PI * k / sides, c = radius * Math.cos(a), s = radius * Math.sin(a);
      position.push(p.x + u.x * c + v.x * s, p.y + u.y * c + v.y * s, p.z + u.z * c + v.z * s);
      if (!i) continue;
      const b = i * sides, n = (k + 1) % sides;
      index.push(b + k, b - sides + k, b + n, b + n, b - sides + k, b - sides + n);
    }
  });
  return {position, index};
}

function solidMesh({vertices, faces}) {
  const position = [];
  for (let i = 0; i < vertices.length; i += 3) position.push(vertices[i], vertices[i + 2], -vertices[i + 1]);
  return {position, index: faces};
}

function geometryOf({index, ...attributes}, sizes) {
  const geometry = new THREE.BufferGeometry();
  for (const [name, values] of Object.entries(attributes)) {
    geometry.setAttribute(name, new THREE.Float32BufferAttribute(values, sizes[name] ?? 3));
  }
  if (index) geometry.setIndex(index);
  return geometry;
}

// The file of one group as up to three geometries, null where it has nothing of the kind. `project` turns longitude and
// latitude into the scene's x and z. The positions are relative to `centre`, [x, z]: as 32-bit numbers they are only good to a
// millimetre or two some ten kilometres from the origin, which shows on a thin wire.
export function decorationGeometry({version, models, sites}, project, centre = [0, 0]) {
  if (version !== 1) throw new Error('Unknown version of the decorations');
  const body = {position: [], color: [], glow: [], index: []}, bulbs = {position: [], color: [], size: []},
    pools = {position: [], color: [], place: [], index: []};
  const color = new THREE.Color(), p = new THREE.Vector3(), matrix = new THREE.Matrix4();
  const up = new THREE.Vector3(0, 1, 0), turn = new THREE.Quaternion(), one = new THREE.Vector3(1, 1, 1);
  const parts = new Map(Object.entries(models).map(([name, {solids = [], tubes = []}]) =>
    [name, [...solids.map(s => [s, solidMesh(s)]), ...tubes.map(t => [t, tubeMesh(t)])]]));
  for (const [name, lon, lat, y, degrees] of sites) {
    const [x, z] = project([lon, lat]), model = models[name];
    matrix.compose(new THREE.Vector3(x - centre[0], y, z - centre[1]), turn.setFromAxisAngle(up, -degrees * Math.PI / 180), one);
    for (const [part, mesh] of parts.get(name)) {
      const first = body.position.length / 3;
      color.set(part.color);
      for (let i = 0; i < mesh.position.length; i += 3) {
        body.position.push(...p.fromArray(mesh.position, i).applyMatrix4(matrix));
        body.color.push(color.r, color.g, color.b);
        body.glow.push(part.glow);
      }
      for (const i of mesh.index) body.index.push(first + i);
    }
    for (const {at, size, color: tint} of model.bulbs ?? []) {
      color.set(tint);
      for (let i = 0; i < at.length; i += 3) {
        bulbs.position.push(...p.set(at[i], at[i + 2], -at[i + 1]).applyMatrix4(matrix));
        bulbs.color.push(color.r, color.g, color.b);
        bulbs.size.push(size);
      }
    }
    for (const {at, radius, strength, color: tint} of model.pools ?? []) {
      const first = pools.position.length / 3;
      color.set(tint).multiplyScalar(strength);
      for (const [u, v] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
        pools.position.push(...p.set(at[0] + u * radius, at[2], -at[1] + v * radius).applyMatrix4(matrix));
        pools.color.push(color.r, color.g, color.b);
        pools.place.push(u, v);
      }
      pools.index.push(first, first + 2, first + 1, first, first + 3, first + 2);
    }
  }
  let solid = null;
  if (body.index.length) {
    // Flat faces: a shared vertex would round the edges.
    solid = geometryOf(body, {glow: 1}).toNonIndexed();
    solid.computeVertexNormals();
  }
  return {body: solid, bulbs: bulbs.size.length ? geometryOf(bulbs, {size: 1}) : null,
    pools: pools.index.length ? geometryOf(pools, {place: 2}) : null};
}

// The middle of the sites, in whole metres.
function centreOf({sites}, project) {
  const low = [Infinity, Infinity], high = [-Infinity, -Infinity];
  for (const [, lon, lat] of sites) project([lon, lat]).forEach((v, i) => {
    low[i] = Math.min(low[i], v);
    high[i] = Math.max(high[i], v);
  });
  return sites.length ? low.map((v, i) => Math.round((v + high[i]) / 2)) : [0, 0];
}

// What a lighting rule says, whatever the order of its fields: two districts have the same rule as two objects. How well it is
// known (`status`) does not change the light.
const contentOf = value => JSON.stringify(value, (key, part) => part && typeof part === 'object' && !Array.isArray(part)
  ? Object.fromEntries(Object.entries(part).sort(([a], [b]) => a < b ? -1 : 1)) : part);
const lightKey = rule => rule && contentOf({...rule, status: undefined});

function bodyMaterial(power) {
  const material = new THREE.MeshStandardMaterial({roughness: 0.7, vertexColors: true, side: THREE.DoubleSide});
  material.onBeforeCompile = shader => {
    shader.uniforms.lampPower = power;
    shader.vertexShader = 'attribute float glow; varying float vGlow;\n' +
      shader.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\n vGlow = glow;');
    shader.fragmentShader = 'uniform float lampPower; varying float vGlow;\n' + shader.fragmentShader
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\n totalEmissiveRadiance += diffuseColor.rgb * vGlow * lampPower;');
  };
  return material;
}

const LIGHT = {transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false};
const bulbMaterial = uniforms => new THREE.ShaderMaterial({
  ...LIGHT, uniforms,
  vertexShader: `
    attribute vec3 color;
    attribute float size;
    uniform float viewportHeight, power;
    varying vec3 lit;
    void main() {
      vec4 view = modelViewMatrix * vec4(position, 1.);
      float width = size * projectionMatrix[1][1] * viewportHeight * .5 / max(.5, -view.z);
      gl_Position = projectionMatrix * view;
      gl_PointSize = clamp(width, 2., 42.);
      // A point cannot get smaller than two pixels, so it gets fainter instead.
      lit = color * power * clamp(width / 2., .3, 1.);
    }`,
  fragmentShader: `
    varying vec3 lit;
    void main() {
      vec2 uv = gl_PointCoord * 2. - 1.;
      float r = dot(uv, uv);
      gl_FragColor = vec4(lit * (1.5 * exp(-24. * r) + .42 * exp(-5. * r) * max(0., 1. - r)), 1.);
    }`,
});
const poolMaterial = uniforms => new THREE.ShaderMaterial({
  ...LIGHT, uniforms,
  vertexShader: `
    attribute vec3 color;
    attribute vec2 place;
    varying vec3 lit;
    varying vec2 at;
    void main() {
      lit = color;
      at = place;
      vec4 view = modelViewMatrix * vec4(position, 1.);
      // A little toward the camera, so that it does not flicker with the ground from far away.
      gl_Position = projectionMatrix * vec4(view.xyz * (1. - .0015), 1.);
    }`,
  fragmentShader: `
    uniform float power;
    varying vec3 lit;
    varying vec2 at;
    void main() {
      float r = dot(at, at);
      gl_FragColor = vec4(lit * power * exp(-3.5 * r) * max(0., 1. - r), 1.);
    }`,
});

// `groups`: the manifest's entries {id, from, to, file} and, in a city joined from districts, `bbox` in degrees. `groupReach` (metres)
// and `limit` (groups that exist at once) hold only for those with a box; the others are always in reach. `changed` hears of a group
// with bodies that appears or goes: a frame and the shadows have to be drawn again. `drawn` hears of lights alone, which cast no
// shadow: a frame is enough. `calendar` (createCityCalendar, createCalendarAreas) decides at the instant of setInstant; without one a
// group stands in its own days and is lit with the street lamps. `reach`: how far away, in metres, lights on homes are drawn
// (festive-homes.js).
export function createDecorations({groups = [], baseUrl, parent, project, calendar = null, groupReach = Infinity, limit = Infinity,
  changed = () => {}, drawn = () => {}, load = fetchNamed, reach = 2000, wait = pause}) {
  const uniforms = {viewportHeight: {value: 1000}, power: {value: 0}}, size = new THREE.Vector2();
  // Groups lit with the street lamps share one power and one set of materials, and so do the groups of each other lighting rule: up
  // to three more materials for a rule, however many groups follow it, but the same programs and draw calls.
  const lights = new Map([[null, {power: uniforms.power, materials: null}]]);
  const lightOf = rule => {
    const key = lightKey(rule);
    if (!lights.has(key)) lights.set(key, {power: {value: 0}, materials: null});
    return lights.get(key);
  };
  const moved = moveGate(), at = new THREE.Vector3();
  let rows = [], eye = null, turned = false, bodies = false, fetches = 0;
  let day = null, instant = null, from = Infinity, until = -Infinity;
  take(groups);

  // The rows of a new list. A group that is in both lists goes on as it is, loaded or loading.
  function take(list) {
    const before = new Map(rows.map(row => [row.entry.id, row]));
    rows = list.map(entry => {
      const old = before.get(entry.id), same = old?.entry.file === entry.file;
      if (same) before.delete(entry.id);
      const row = same ? old : {object: null, solid: false, lights: [], homes: null, loading: false, failed: false, missed: false, stands: false, near: false,
        lighting: {level: 1, followsLamps: true}};
      const light = lightOf(calendar?.ownLight(entry.id) ?? null);
      if (row.light !== light) drop(row);   // its materials are those of another rule
      // `kept`: in reach and among the nearest; what is not kept is not loaded.
      // `asked`: its file may be asked for.
      return Object.assign(row, {entry, light, box: entry.bbox ? groundBox(entry.bbox, project) : null, kept: !entry.bbox || Boolean(row.kept),
        asked: !entry.bbox || Boolean(row.asked)});
    });
    for (const row of before.values()) {
      row.kept = row.asked = false;
      drop(row);
    }
    // A rule that no group follows any more takes its materials along.
    const used = new Set(rows.map(row => row.light));
    for (const [key, light] of lights) {
      if (key === null || used.has(light)) continue;
      freeMaterials(light);
      lights.delete(key);
    }
  }

  function drop(row) {
    if (!row.object) return;
    if (row.object.visible) {
      turned = true;
      bodies ||= row.solid;
    }
    parent.remove(row.object);
    for (const mesh of row.object.children) mesh.geometry.dispose();
    row.homes?.dispose();
    row.object = row.homes = null;
    row.lights = [];
  }

  function freeMaterials(light) {
    for (const material of Object.values(light.materials ?? {})) material.dispose();
    light.materials = null;
  }

  // Which of the groups with a box may exist: those in reach that stand, the nearest first, then those that are loaded and may stand
  // again. One that exists counts as a little nearer, so that two at the limit do not take turns. One whose file has failed (`missed`)
  // takes no place from the others: when it is time to ask again, it is asked for beside them and gets a place once its file is in.
  function choose() {
    const near = [];
    for (const row of rows) {
      if (!row.box) continue;
      const metres = eye ? boxDistance(row.box, eye) : Infinity;
      row.near = Boolean(eye) && metres <= groupReach * (row.near ? LEAVE : 1);
      if (!row.near) row.failed = row.missed = false;
      if (row.near && !row.failed && (row.stands || row.object || row.loading)) near.push({row, metres: metres / (row.kept ? LEAVE : 1)});
    }
    near.sort((a, b) => b.row.stands - a.row.stands || a.metres - b.metres);
    const nearest = list => new Set(list.slice(0, limit).map(({row}) => row));
    const kept = nearest(near.filter(({row}) => !row.missed)), first = nearest(near);
    for (const row of rows) {
      if (!row.box) continue;
      row.kept = kept.has(row);
      row.asked = row.kept || row.missed && first.has(row);
      if (!row.kept) drop(row);
    }
  }

  // The content of a file of a group, or null once the group is no longer needed.
  const read = (row, file = row.entry.file) => readWanted(new URL(file, new URL(baseUrl, globalThis.location?.href)), {wait,
    load: (...request) => { fetches++; return load(...request); }, wanted: () => row.stands && row.asked});

  function materialSet(power) {
    const lit = {viewportHeight: uniforms.viewportHeight, power};
    return {body: bodyMaterial(power), pools: poolMaterial(lit), bulbs: bulbMaterial(lit)};
  }

  const measure = renderer => {
    uniforms.viewportHeight.value = renderer.getRenderTarget()?.height ?? renderer.getDrawingBufferSize(size).y;
  };

  function build(row, content) {
    const centre = content.homes ? [0, 0] : centreOf(content, project);   // the squares of homes have places of their own
    const {body, bulbs, pools} = decorationGeometry(content, project, centre);
    const {body: solid, pools: glow, bulbs: points} = row.light.materials ??= materialSet(row.light.power);
    const object = new THREE.Group();
    object.name = 'Decorations: ' + row.entry.id;
    object.position.set(centre[0], 0, centre[1]);
    const add = mesh => {
      mesh.raycast = () => {};
      object.add(mesh);
      return mesh;
    };
    row.solid = Boolean(body);
    if (body) {
      const mesh = add(new THREE.Mesh(body, solid));
      mesh.castShadow = mesh.receiveShadow = true;
    }
    if (pools) row.lights.push(add(new THREE.Mesh(pools, glow)));
    if (bulbs) {
      const mesh = add(new THREE.Points(bulbs, points));
      mesh.onBeforeRender = measure;
      row.lights.push(mesh);
    }
    row.lights.forEach((mesh, i) => { mesh.renderOrder = 3 + i; });
    if (content.homes) {
      row.homes = createFestiveHomes({homes: content.homes, parts: row.entry.parts, parent: object, project, measure, drawn, reach,
        uniforms: {...uniforms, power: row.light.power, lamps: uniforms.power}, read: file => read(row, file)});
    }
    return object;
  }

  async function fetchGroup(row) {
    row.loading = true;
    const again = row.missed;
    try {
      const content = await read(row);
      if (!content || !row.asked) return;   // left while its file was on the way
      row.object = build(row, content);
      row.object.visible = false;
      parent.add(row.object);
      row.object.updateMatrixWorld(true);
      row.missed = false;
      show();
    } catch (error) {
      row.failed = row.missed = true;
      console.warn(`Decorations ${row.entry.id} unavailable`, error);   // asked for again on the next date shown
    } finally {
      row.loading = false;
    }
    if (row.box && (again || row.failed) && rows.includes(row)) await arrange();   // the places are others now
  }

  // Puts up what stands and is in reach, and asks for the files that are missing.
  function arrange() {
    choose();
    show();
    return Promise.all(rows.filter(row => row.stands && row.asked && !row.object && !row.loading && !row.failed).map(fetchGroup));
  }

  // What the calendar says at the instant shown. It holds until the next boundary, so the paints between two of them ask nothing.
  function decide() {
    for (const row of rows) {
      row.failed = false;
      if (!calendar) row.stands = standsOn(day, row.entry);
      else if (instant !== null) {
        const state = calendar.ofDecoration(row.entry.id, instant);
        row.stands = state.present;
        row.lighting = state.lighting;
      }
    }
    if (calendar && instant !== null) {
      from = instant;
      until = calendar.nextChange(instant);
    }
    return arrange();
  }

  function show() {
    // A group that is away is dark, but the others on its rule are not.
    for (const {stands, lighting, light} of rows) {
      if (stands && light.power !== uniforms.power) light.power.value = lightPower(lighting, uniforms.power.value);
    }
    for (const {object, solid, lights, homes, stands, light: {power}} of rows) {
      if (!object) continue;
      if (object.visible !== stands) {
        turned = true;
        bodies ||= solid;
      }
      object.visible = stands;
      for (const mesh of lights) mesh.visible = power.value > 0;
      if (stands && eye) homes?.follow(eye);
    }
    if (!turned) return;
    const cast = bodies;
    turned = bodies = false;
    if (cast) changed(); else drawn();
  }

  const drawCalls = ({object}) => object?.visible ? object.children.filter(mesh => mesh.visible).length : 0;

  return {
    // The groups there are now, when districts come into reach and leave it.
    setGroups(list) {
      take(list);
      return decide();
    },
    // The camera's place in scene metres, on every frame.
    update(place) {
      eye = {x: place.x, y: place.y, z: place.z};
      return moved(eye) && rows.some(row => row.box) ? arrange() : Promise.resolve();
    },
    // The local date shown, YYYY-MM-DD, and with a calendar the instant shown. Resolves when the files asked for now are in or
    // given up.
    setDate(date, shown = instant) {
      day = date;
      instant = shown;
      for (const {homes} of rows) homes?.retry();
      return decide();
    },
    // The instant shown, on every paint of the clock: only one past a boundary of the calendar, either way, changes anything.
    setInstant(shown) {
      instant = shown;
      return calendar && !(shown >= from && shown < until) ? decide() : Promise.resolve();
    },
    // The power of the street lamps: 0 by day or switched off, 1 at night.
    setLamps(power) {
      uniforms.power.value = power;
      show();
    },
    // Where the camera is, before each frame: the lights on the homes near it are loaded and drawn.
    follow(camera) {
      eye = camera.getWorldPosition(at);
      for (const {object, homes} of rows) if (object?.visible) homes?.follow(eye);
    },
    // With a calendar also `light`, the power of the group's own lights.
    stats: () => rows.map(row => {
      const {entry, object, loading, lights, homes, light} = row;
      return {id: entry.id, loaded: Boolean(object), loading, visible: Boolean(object?.visible), drawCalls: drawCalls(row),
        lit: Boolean(object?.visible) && light.power.value > 0 && Boolean(lights.length || homes),
        ...(calendar && {light: object?.visible ? light.power.value : 0})};
    }),
    // What the decorations cost now, and the files asked for so far.
    totals: () => ({rows: rows.length, present: rows.filter(row => row.object).length, loading: rows.filter(row => row.loading).length, fetches,
      materials: 3 * [...lights.values()].filter(light => light.materials).length + rows.reduce((sum, {homes}) => sum + (homes?.materials ?? 0), 0), drawCalls: rows.reduce((sum, row) => sum + drawCalls(row), 0)}),
    dispose() {
      take([]);
      for (const light of lights.values()) freeMaterials(light);
    },
  };
}
