// SPDX-License-Identifier: GPL-3.0-or-later
// Strings of lights on ordinary homes (harness/festive_homes.py). The build has decided what hangs where: one small file for
// each square kilometre, nine numbers a string. A square near the camera is one draw, and a string is one flat strip that turns
// to the camera whatever its length, because the shader paints the bulbs. It knows how wide a pixel is there, so far away they
// run together into a line of light instead of flickering.
//
// The squares do not belong to the tiles of the city, so a tile that reloads or gets coarser changes nothing on its homes.
import * as THREE from 'three';

const COLUMNS = 9;           // a point in centimetres, the way to the other end, palette, gap between bulbs, a random number
const DAY_M = 400;           // by day a wire is too thin to see from farther away

const vertexShader = `
  uniform float viewportHeight, reach;
  attribute vec3 from, span, look;
  flat varying vec3 vLook;
  varying vec2 at;           // metres along the string and above it
  varying float pixel, fade;
  void main() {
    vec3 along = span * .01, start = from * .01, middle = start + along * .5, eye = cameraPosition - modelMatrix[3].xyz;
    float size = length(along), away = distance(eye, middle);
    pixel = 2. * away / (projectionMatrix[1][1] * viewportHeight);
    fade = 1. - smoothstep(reach * .55, reach, away);
    along /= size;
    vec3 side = cross(along, normalize(eye - middle));
    side *= (side.y < 0. ? -1. : 1.) / max(length(side), .05);
    float wide = max(.3, pixel * 2.2);
    at = vec2(size * position.x, wide * position.y);
    vLook = look;
    vec4 view = modelViewMatrix * vec4(start + along * at.x + side * at.y, 1.);
    // A little toward the camera, so that the string stays in front of its wall from far away.
    gl_Position = fade > 0. ? projectionMatrix * vec4(view.xyz * (1. - .0012), 1.) : vec4(2., 2., 2., 1.);
  }`;
const fragmentShader = `
  uniform vec3 colors[COLORS];
  uniform float power, lamps;
  flat varying vec3 vLook;
  varying vec2 at;
  varying float pixel, fade;
  vec3 tint(float i) { return colors[int(vLook.x) * 4 + int(mod(i, 4.))]; }
  float edge(float d) { return clamp(.5 - d / max(pixel, .004), 0., 1.); }
  void main() {
    float gap = vLook.y * .01, i = floor(at.x / gap), beside = at.x - (i + .5) * gap;
    // The light of one bulb: a pixel wider than the bulb spreads it.
    float core = max(.028, pixel * .7), halo = max(.12, pixel * 1.1), d = beside * beside + at.y * at.y;
    float bulb = 1.7 * exp(-d / (core * core)) * .028 / core + .42 * exp(-d / (halo * halo)) * .12 / halo;
    bulb *= .75 + .5 * fract(sin((i + vLook.z) * 12.9898) * 43758.5453);
    // The same light spread along the string, in the mean colour.
    float even = 1.77 / gap * (.0476 * exp(-at.y * at.y / (core * core)) + .0504 * exp(-at.y * at.y / (halo * halo)));
    vec3 light = mix(tint(i) * bulb, .25 * (tint(0.) + tint(1.) + tint(2.) + tint(3.)) * even, smoothstep(.25, .6, pixel / gap));
    float most = max(light.r, max(light.g, light.b));
    if (most > 1.) light = mix(light / most, vec3(1.), .45 * (1. - 1. / most));
    float wire = edge(abs(at.y) - .008) * min(1., .016 / pixel);
    float glass = edge(length(vec2(beside, at.y + .03)) - .032) * step(pixel, .05);
    vec3 body = mix(vec3(.13), tint(i) * .8 + .1, glass) * mix(1., .1, lamps);
    // One pass for both: the wire hides what is behind it, the light is added.
    gl_FragColor = vec4(body * max(wire, glass) + light * power, max(wire, glass)) * fade;
  }`;

const strip = new THREE.BufferGeometry()
  .setAttribute('position', new THREE.Float32BufferAttribute([0, -1, 0, 1, -1, 0, 1, 1, 0, 0, 1, 0], 3)).setIndex([0, 1, 2, 0, 2, 3]);

export function stringGeometry({version, strings}) {
  if (version !== 1 || !strings.length || strings.length % COLUMNS) throw new Error('Not a file of lights on homes');
  const geometry = new THREE.InstancedBufferGeometry(), box = new THREE.Box3(), p = new THREE.Vector3(), way = new THREE.Vector3();
  geometry.setAttribute('position', strip.getAttribute('position'));
  geometry.setIndex(strip.getIndex());
  const rows = new THREE.InstancedInterleavedBuffer(new Float32Array(strings), COLUMNS);
  ['from', 'span', 'look'].forEach((name, k) => geometry.setAttribute(name, new THREE.InterleavedBufferAttribute(rows, 3, 3 * k)));
  geometry.instanceCount = rows.count;
  for (let i = 0; i < strings.length; i += COLUMNS) {
    box.expandByPoint(p.fromArray(strings, i)).expandByPoint(p.add(way.fromArray(strings, i + 3)));
  }
  box.min.multiplyScalar(.01);
  box.max.multiplyScalar(.01);
  geometry.boundingSphere = box.getBoundingSphere(new THREE.Sphere());
  geometry.boundingSphere.radius += 1;
  return geometry;
}

// `homes`: what the group's file says of them. `parts`: the manifest's files, each {file, at}. `read(file)` gives its content, or
// null once the season is over. `uniforms`: the `power` of these lights and that of the street `lamps`, which tells the wires night
// from day. The squares are drawn as children of `parent`.
export function createFestiveHomes({homes, parts = [], parent, project, read, uniforms, measure, drawn, reach}) {
  if (homes.version !== 1) throw new Error('Unknown version of the lights on homes');
  // The shader writes display values, as the bulbs of decorations.js do.
  const colors = homes.palettes.flat().map(tint => new THREE.Color().setStyle(tint, THREE.LinearSRGBColorSpace));
  const material = new THREE.ShaderMaterial({vertexShader, fragmentShader, defines: {COLORS: colors.length},
    uniforms: {...uniforms, colors: {value: colors}, reach: {value: reach}},
    transparent: true, depthWrite: false, toneMapped: false, side: THREE.DoubleSide, premultipliedAlpha: true});
  const half = homes.cell_m / 2 + 30;           // a home on the border reaches over it
  const cells = parts.map(({file, at: [lon, lat, y]}) => ({file, y, spot: project([lon, lat]), mesh: null, state: 'away', away: Infinity}));

  let disposed = false;

  async function load(cell) {
    cell.state = 'loading';
    let state = 'away';
    try {
      const content = await read(cell.file);
      if (!content || disposed || cell.away > reach) return;
      const mesh = cell.mesh = new THREE.Mesh(stringGeometry(content), material);
      mesh.position.set(cell.spot[0], 0, cell.spot[1]);
      mesh.renderOrder = 5;
      mesh.raycast = () => {};
      mesh.onBeforeRender = measure;
      parent.add(mesh);
      state = 'ready';
      drawn();                                  // no shadow changes: the lights cast none
    } catch (error) {
      state = 'failed';                         // asked for again on the next date shown
      console.warn('Lights on homes unavailable', error);
    } finally {
      cell.state = state;
    }
  }

  return {
    // After the squares themselves have gone with `parent`.
    dispose() {
      disposed = true;
      material.dispose();
    },
    retry() { for (const cell of cells) if (cell.state === 'failed') cell.state = 'away'; },
    follow(eye) {
      const far = uniforms.power.value > 0 ? reach : Math.min(reach, DAY_M);
      for (const cell of cells) {
        const [x, z] = cell.spot, {mesh} = cell;
        cell.away = Math.hypot(Math.max(0, Math.abs(eye.x - x) - half), eye.y - cell.y, Math.max(0, Math.abs(eye.z - z) - half));
        if (mesh) mesh.visible = cell.away < far;
        else if (cell.away < far && cell.state === 'away') load(cell);
        if (mesh && cell.away > 1.3 * reach) {
          parent.remove(mesh);
          mesh.geometry.dispose();
          Object.assign(cell, {mesh: null, state: 'away'});
        }
      }
    },
  };
}
