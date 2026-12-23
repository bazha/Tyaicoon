// Near ground (docs/FIELDWORK.md), on by default (?ground=1 draws the previous ground): the tile ground near the camera drawn per surface class with a
// small shared tiling detail, tinted by the orthophoto's low-frequency colour, fading to the production ground with
// distance and pixel footprint.
//
// - The harness writes one class map per leaf tile (harness/near_ground.py): 2 m cells, class and evidence status,
//   plus an 8 m tint grid. They live in <scene>/near-ground/ and are fetched when a tile's ground material is made.
// - One atlas for the whole city: a texture array, one layer per class, albedo (RGBA8, sRGB) and slope (RG8). It is
//   generated here, once, from seeded periodic noise; each layer's mean colour is the class reference colour of
//   configs/near-ground.json, so `reference * tint` reproduces the orthophoto's tone at distance.
// - Per tile: one R8 class texture and one RGBA8 tint texture, as uniforms of the tile's existing ground material: no
//   extra draw call, no extra program per tile (all tile grounds share the near-ground program).
// - Repetition: every layer is read at two scales and angles and mixed by a 37 m noise; class edges are blended
//   bilinearly over a noise-warped position, so cell boundaries read as soft, irregular lines.
// Season, weather and night stay material state: the class is all the harness supplies.
import * as THREE from 'three';
import table from '../../configs/near-ground.json' with {type: 'json'};
import {atlasPixels, decodeClassMap, srgbToLinear} from './near-ground-atlas.js';
import {fetchNamed} from './named-fetch.js';

export {decodeClassMap};

const LAYERS = table.classes.length;
// Metres per repeat of each layer (artistic estimates; paving and setts follow production joint spacing).
const PERIOD = {reserved: 4, rubber: 2.4, turf: 3, lawn: 3.2, meadow: 4.4, worn_grass_soil: 4, sand: 3, gravel: 2.2, asphalt_yard: 3.6,
  concrete: 6, paving: 2.08, forest_floor: 5, garden: 4.8, railway_ballast: 2.4, water_edge: 4, setts: 1.44};
// Fade: full detail below FOOTPRINT[0] metres per pixel, none above FOOTPRINT[1]; and with camera distance.
const FOOTPRINT = [0.45, 2.2];
const DISTANCE = [650, 1250];
// A class texture is made when its tile first comes within RELEASE_M of the camera, and then kept until the tile
// itself is unloaded (its ground material disposed): releasing and re-creating textures as the camera moved grew
// Safari's WebContent by about 200 MB over a 35 s pan on an iPhone profile (2026-12-12 crash, memory review).
const RELEASE_M = DISTANCE[1] + 50;
// Share of the orthophoto's hue kept in the tint (its luminance is kept whole): the graded photo is bluish in shade.
const CHROMA = 0.55;
// ?nearDebug=1 near colour unlit, 2 tint ratio / 2, 3 weight and blend total, 6 slope, 7 class id (R = id * 16,
// G = 255 where the near detail outweighs production; black elsewhere) for colour masks (review only).
const NEAR_DEBUG = typeof location !== 'undefined' ? Number(new URLSearchParams(location.search).get('nearDebug') ?? 0) : 0;

// The city's near-ground atlas as a texture array: layers 0..L-1 albedo (sRGB bytes, decoded in the shader),
// L..2L-1 slope (RG, world x and z, 0.5 = flat). A single sampler keeps the tile ground within 16 texture units.
export function nearAtlasTexture(data, size) {
  const texture = new THREE.DataArrayTexture(data, size, size, LAYERS * 2);
  texture.format = THREE.RGBAFormat;
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = true;
  texture.anisotropy = 4;
  texture.needsUpdate = true;
  return texture;
}

let atlasWorker = null;
// Build the atlas pixels in a worker (main-thread fallback without Worker). Resolves {data, size, buildMs}.
function requestAtlas(size) {
  const t0 = performance.now();
  if (typeof Worker === 'undefined') return Promise.resolve({data: atlasPixels(table.classes, size), size, buildMs: performance.now() - t0});
  return new Promise((resolve, reject) => {
    // Held at module level until it answers: an unreferenced worker may be collected before it replies.
    const worker = atlasWorker = new Worker(new URL('./near-ground-atlas-worker.js', import.meta.url), {type: 'module'});
    const done = () => { worker.terminate(); atlasWorker = null; };
    worker.onmessage = ({data}) => { done(); resolve({data: data.pixels, size, buildMs: data.ms, waitMs: performance.now() - t0}); };
    worker.onerror = event => { done(); reject(new Error(event.message || 'near-ground atlas worker failed')); };
    worker.postMessage({classes: table.classes, size});
  });
}

const SHADER_GLOBALS = `
uniform sampler2DArray nearAtlas;  // layers 0..L-1 albedo (sRGB bytes), L..2L-1 slope
uniform sampler2D nearClass;       // R class byte, GBA tint
uniform vec4 nearRect;             // world x, z of the class grid's north-west corner; grid size in metres (x, z)
uniform float nearCell;
uniform float nearReady;
uniform float nearAtlasReady;
uniform float nearPeriod[${LAYERS}];
uniform float nearRoughness[${LAYERS}];
uniform vec4 nearFade;             // footprint from, to (m/px); distance from, to (m)
uniform vec3 nearRef[${LAYERS}];            // class reference colour, linear
uniform vec4 nearBounds[${LAYERS}];         // class mean colour bounds: sRGB value min, max; saturation min, max
float nearClassId = -1.0;
// Factor that turns a class's atlas albedo into the place's colour: the reference times the tint, with the mean
// colour's value and saturation (sRGB, HSV) held within the class bounds. The texture's own detail is untouched.
vec3 nearTone(int layer, vec3 ratio) {
  vec3 ref = nearRef[layer];
  vec3 m = pow(max(ref * ratio, vec3(1e-5)), vec3(1.0 / 2.2));
  vec4 b = nearBounds[layer];
  float v = max(max(m.r, m.g), m.b), lo = min(min(m.r, m.g), m.b);
  float sat = v > 0.0 ? (v - lo) / v : 0.0;
  float v2 = clamp(v, b.x, b.y), s2 = clamp(sat, b.z, b.w);
  vec3 h = sat > 1e-4 ? (m / v - (1.0 - sat)) / sat : vec3(1.0);
  m = v2 * (1.0 - s2 * (1.0 - h));
  return pow(m, vec3(2.2)) / max(ref, vec3(1e-5));
}
float nearWeight = 0.0;
vec3 nearDebugColour = vec3(-1.0);
float nearRough = 1.0;
vec2 nearSlopeXZ = vec2(0.0);
vec4 nearTexel(ivec2 cell) {
  ivec2 size = textureSize(nearClass, 0);
  return texelFetch(nearClass, clamp(cell, ivec2(0), size - 1), 0);
}
int nearClassOf(vec4 texel) { return int(texel.r * 255.0 + 0.5) & 15; }
// Albedo (linear rgb) and slope of one class at ground position m, two scales and angles mixed by a 37 m noise.
void nearLayer(int layer, vec2 m, vec2 dx, vec2 dy, float mixB, out vec3 albedo, out vec2 slope, out float rough) {
  float period = nearPeriod[layer];
  const mat2 turn = mat2(0.6157, 0.7880, -0.7880, 0.6157);
  vec2 uvA = m / period, uvB = turn * m / (period * 1.618) + vec2(0.37, 0.71);
  vec2 dxA = dx / period, dyA = dy / period, dxB = turn * dx / (period * 1.618), dyB = turn * dy / (period * 1.618);
  float l = float(layer), ls = float(layer + ${LAYERS});
  vec3 a = textureGrad(nearAtlas, vec3(uvA, l), dxA, dyA).rgb;
  vec3 b = textureGrad(nearAtlas, vec3(uvB, l), dxB, dyB).rgb;
  vec2 sa = textureGrad(nearAtlas, vec3(uvA, ls), dxA, dyA).rg * 2.0 - 1.0;
  vec2 sb = turn * (textureGrad(nearAtlas, vec3(uvB, ls), dxB, dyB).rg * 2.0 - 1.0);
  albedo = pow(mix(a, b, mixB), vec3(2.2));
  slope = mix(sa, sb, mixB);
  rough = nearRoughness[layer];
}
`;

// Fragment code after the production colour is final (diffuseColor.rgb). Needs groundMetres, groundGrain.
const SHADER_COLOUR = `
  if (nearReady * nearAtlasReady > 0.5) {
    vec2 nearDx = dFdx(groundMetres), nearDy = dFdy(groundMetres);
    float footprint = max(length(nearDx), length(nearDy));
    float viewDistance = length(vViewPosition);
    float w = (1.0 - smoothstep(nearFade.x, nearFade.y, footprint)) * (1.0 - smoothstep(nearFade.z, nearFade.w, viewDistance));
    vec2 warp = (texture2D(groundGrain, groundMetres / 11.0).rg - 0.5) * 1.3;
    float mixB = smoothstep(0.3, 0.7, texture2D(groundGrain, groundMetres / 37.0 + vec2(0.41, 0.17)).r);
    vec2 p = (groundMetres - nearRect.xy) / nearCell + warp - 0.5;
    ivec2 i0 = ivec2(floor(p));
    vec2 f = fract(p);
    vec4 t00 = nearTexel(i0), t10 = nearTexel(i0 + ivec2(1, 0)), t01 = nearTexel(i0 + ivec2(0, 1)), t11 = nearTexel(i0 + ivec2(1, 1));
    int c00 = nearClassOf(t00), c10 = nearClassOf(t10), c01 = nearClassOf(t01), c11 = nearClassOf(t11);
    vec2 inGrid = (groundMetres - nearRect.xy) / nearRect.zw;
    if (any(lessThan(inGrid, vec2(0.0))) || any(greaterThan(inGrid, vec2(1.0)))) w = 0.0;
    if (w > 0.002 && (c00 | c10 | c01 | c11) != 0) {
      // The place's tone: the photo's luminance and part of its hue over the class reference, never more blue
      // than the luminance (shade cast), each channel within 15 % of the luminance.
      vec3 tintBytes = mix(mix(t00.gba, t10.gba, f.x), mix(t01.gba, t11.gba, f.x), f.y);
      vec3 ratio = exp2((tintBytes * 255.0 - 128.0) / 128.0);
      float lum = dot(ratio, vec3(0.2126, 0.7152, 0.0722));
      ratio = mix(vec3(lum), ratio, ${CHROMA.toFixed(2)});
      ratio = clamp(ratio, lum * 0.85, lum * 1.15);
      ratio.b = min(ratio.b, lum * 1.04);
      vec3 colour = vec3(0.0); vec2 slope = vec2(0.0); float rough = 0.0, total = 0.0;
      vec3 al; vec2 sl; float ro;
      int dominant = c00;
      if (c00 == c10 && c00 == c01 && c00 == c11) {
        nearLayer(c00, groundMetres, nearDx, nearDy, mixB, colour, slope, rough);
        colour *= nearTone(c00, ratio);
        total = 1.0;
      } else {
        // Sharpened bilinear weights: soft, a little narrower than a cell.
        vec2 s = smoothstep(0.15, 0.85, f);
        vec4 k = vec4((1.0 - s.x) * (1.0 - s.y), s.x * (1.0 - s.y), (1.0 - s.x) * s.y, s.x * s.y);
        ivec4 c = ivec4(c00, c10, c01, c11);
        float best = 0.0;
        for (int i = 0; i < 4; i++) {
          if (k[i] < 0.001 || c[i] == 0) continue;
          nearLayer(c[i], groundMetres, nearDx, nearDy, mixB, al, sl, ro);
          colour += al * nearTone(c[i], ratio) * k[i]; slope += sl * k[i]; rough += ro * k[i]; total += k[i];
          if (k[i] > best) { best = k[i]; dominant = c[i]; }
        }
        if (total > 0.0) { colour /= total; slope /= total; rough /= total; }
        w *= min(1.0, total);
      }
      if (total > 0.0) {
        // Paint on runways and taxiways stays on top: in a texel marked as paint (land-cover.js groundPaint) the
        // production colour wins where it is lighter (white paint) or more saturated (yellow paint, also on pale
        // concrete) than the detail, i.e. where the line actually lies; the rest of the marked texel keeps the
        // detail, so the line gets no dark rim of flat pavement.
        vec3 prodColour = diffuseColor.rgb;
        float prodChroma = max(prodColour.r, max(prodColour.g, prodColour.b)) - min(prodColour.r, min(prodColour.g, prodColour.b));
        float nearChroma = max(colour.r, max(colour.g, colour.b)) - min(colour.r, min(colour.g, colour.b));
        float paintLift = max(dot(prodColour - colour, vec3(0.2126, 0.7152, 0.0722)), prodChroma - nearChroma - 0.03);
        w *= 1.0 - groundPaint * smoothstep(-0.02, 0.02, paintLift);
        diffuseColor.rgb = mix(diffuseColor.rgb, colour, w);
        nearWeight = w; nearRough = rough; nearSlopeXZ = slope;
        ${NEAR_DEBUG === 1 ? 'nearDebugColour = colour;' : NEAR_DEBUG === 2 ? 'nearDebugColour = ratio * 0.5;' : NEAR_DEBUG === 3 ? 'nearDebugColour = vec3(w, total, 0.0);' : NEAR_DEBUG === 6 ? 'nearDebugColour = vec3(slope * 0.5 + 0.5, 0.0);' : NEAR_DEBUG === 7 ? 'if (w > 0.5) nearClassId = float(dominant);' : ''}
      }
    }
  }
`;

// The provider main.js installs with land-cover.js setNearGround. attach() adds the near-ground uniforms and code to a
// tile ground material and starts fetching its class map; until it arrives (or when the tile has none) nearReady is 0
// and the material draws the production ground.
export function createNearGround({sceneUrl, profile}) {
  const root = new URL('near-ground/', new URL(sceneUrl, location.href));
  const index = fetch(new URL('index.json', root)).then(r => r.ok ? r.json() : null).catch(() => null);
  const atlasSize = profile?.name === 'high' ? 256 : 128;
  // Until the atlas arrives every material draws production (nearAtlasReady is shared by all tile grounds).
  const emptyArray = new THREE.DataArrayTexture(new Uint8Array(4 * 2 * LAYERS), 1, 1, 2 * LAYERS);
  emptyArray.needsUpdate = true;
  const atlasUniform = {value: emptyArray}, atlasReady = {value: 0};
  let atlas = null, atlasRequested = false;
  const empty = new THREE.DataTexture(new Uint8Array(4), 1, 1);
  empty.needsUpdate = true;
  const periods = table.classes.map(c => PERIOD[c.name] ?? 4);
  const roughness = table.classes.map(c => c.roughness);
  const references = table.classes.map(c => new THREE.Vector3(...[1, 3, 5].map(i => srgbToLinear(parseInt(c.reference.slice(i, i + 2), 16) / 255))));
  const bounds = table.classes.map(c => new THREE.Vector4(...(c.bounds ?? [0, 1, 0, 1])));
  const fade = new THREE.Vector4(FOOTPRINT[0], FOOTPRINT[1], DISTANCE[0], DISTANCE[1]);
  let requestRender = () => {};
  const stats = {tiles: 0, loaded: 0, missing: 0, released: 0, bytes: 0, gpuBytes: 0, decodes: 0, decodeMs: 0};
  function sharedAtlas() {
    if (atlasRequested) return;
    atlasRequested = true;
    requestAtlas(atlasSize).then(({data, size, buildMs, waitMs}) => {
      const texture = nearAtlasTexture(data, size);
      atlas = {texture, size, buildMs, waitMs, gpuBytes: Math.round(data.length * 4 / 3)};
      atlasUniform.value = texture;
      atlasReady.value = 1;
      emptyArray.dispose();
      console.info(`near-ground atlas ${size}px x ${LAYERS} classes in ${buildMs.toFixed(1)} ms (worker), ${(atlas.gpuBytes / 1048576).toFixed(2)} MB`);
      requestRender();
    }).catch(error => console.warn('near-ground atlas', error));
  }
  function attach(material, {tileKey, center = [0, 0]}) {
    if (!tileKey) return;
    // The atlas is built only for a scene that has class maps (a district bundle may have none).
    index.then(ix => { if (ix?.tiles && Object.keys(ix.tiles).length) sharedAtlas(); });
    const uniforms = {
      nearAtlas: atlasUniform, nearAtlasReady: atlasReady, nearClass: {value: empty},
      nearRect: {value: new THREE.Vector4(0, 0, 1, 1)}, nearCell: {value: 2}, nearReady: {value: 0},
      nearPeriod: {value: periods}, nearRoughness: {value: roughness}, nearFade: {value: fade},
      nearRef: {value: references}, nearBounds: {value: bounds},
    };
    const previous = material.onBeforeCompile, previousKey = material.customProgramCacheKey();
    material.onBeforeCompile = (shader, renderer) => {
      previous?.call(material, shader, renderer);
      Object.assign(shader.uniforms, uniforms);
      shader.fragmentShader = SHADER_GLOBALS + shader.fragmentShader
        .replace('diffuseColor.rgb *= 1.0 + tone;', `diffuseColor.rgb *= 1.0 + tone;\n${SHADER_COLOUR}`)
        .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = mix(roughnessFactor, nearRough, nearWeight);')
        .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
          if (nearWeight > 0.0) normal = normalize(normal + mat3(viewMatrix) * vec3(nearSlopeXZ.x, 0.0, nearSlopeXZ.y) * 0.55 * nearWeight);`)
        .replace('#include <dithering_fragment>', '#include <dithering_fragment>\n' + (NEAR_DEBUG === 7
          ? 'gl_FragColor = nearClassId >= 0.0 ? vec4(nearClassId * 16.0 / 255.0, 1.0, 0.0, 1.0) : vec4(0.0, 0.0, 0.0, 1.0);'
          : NEAR_DEBUG ? 'if (nearDebugColour.r >= 0.0) gl_FragColor = vec4(pow(nearDebugColour, vec3(1.0/2.2)), 1.0);' : ''))
        .replace('if (groundSource > 0.0)', 'if (nearWeight > 0.5) groundSource = 20.0;\nif (groundSource > 0.0)');
    };
    material.customProgramCacheKey = () => previousKey + '|near-ground-v3' + (NEAR_DEBUG ? `|debug${NEAR_DEBUG}` : '');
    stats.tiles++;
    const controller = new AbortController();
    // The compressed file stays in memory (about 25 kB); the GPU texture (about 0.25 MB) exists from the tile's first
    // approach within RELEASE_M until the tile is unloaded, so the near-ground GPU cost follows the loaded tiles.
    const entry = {uniforms, center, buffer: null, map: null, texture: null, rect: null, wanted: true};
    entries.add(entry);
    material.addEventListener('dispose', () => {
      controller.abort();
      release(entry);
      if (entry.buffer) stats.bytes -= entry.buffer.byteLength;
      entries.delete(entry);
      stats.tiles--;
    });
    index.then(async ix => {
      const file = ix?.tiles?.[tileKey];
      if (!file) { stats.missing++; return; }
      const response = await fetchNamed(new URL(file.file, root), {signal: controller.signal});
      if (!response.ok) { stats.missing++; return; }
      const buffer = await response.arrayBuffer();
      if (controller.signal.aborted) return;
      entry.buffer = buffer;
      stats.bytes += buffer.byteLength;
      const view = new DataView(buffer);
      const cell = view.getUint8(5), n = view.getUint16(6, true);
      const x0 = view.getFloat32(12, true) - center[0], z0 = view.getFloat32(16, true) - center[1];
      entry.rect = [x0, z0, x0 + n * cell, z0 + n * cell];
      if (entry.wanted) await upload(entry);
    }).catch(error => { if (error.name !== 'AbortError') console.warn('near-ground', tileKey, error); });
  }
  const entries = new Set();
  // One decoding worker for the session (inflate + per-cell tint): the main thread only uploads the texture. The
  // compressed file is copied, not transferred, because it stays for a later re-upload.
  let decoder = null, nextId = 0;
  const pending = new Map();
  function decode(buffer) {
    if (typeof Worker === 'undefined') {
      const t0 = performance.now();
      return decodeClassMap(buffer).then(map => ({map, ms: performance.now() - t0}));
    }
    if (!decoder) {
      decoder = new Worker(new URL('./near-ground-decode-worker.js', import.meta.url), {type: 'module'});
      decoder.onmessage = ({data}) => {
        const job = pending.get(data.id);
        pending.delete(data.id);
        if (data.error) job?.reject(new Error(data.error)); else job?.resolve({map: data.map, ms: data.ms});
      };
    }
    return new Promise((resolve, reject) => {
      const id = nextId++, copy = buffer.slice(0);
      pending.set(id, {resolve, reject});
      decoder.postMessage({id, buffer: copy}, [copy]);
    });
  }
  async function upload(entry) {
    if (entry.texture || entry.loading || !entry.buffer) return;
    entry.loading = true;
    let map, ms;
    try {
      ({map, ms} = await decode(entry.buffer));
    } catch (error) {
      console.warn('near-ground decode', error);
      return;
    } finally {
      entry.loading = false;
    }
    stats.decodeMs += ms;
    stats.decodes++;
    if (!entry.wanted || !entries.has(entry)) return;
    const texture = new THREE.DataTexture(map.texels, map.n, map.n, THREE.RGBAFormat, THREE.UnsignedByteType);
    texture.minFilter = texture.magFilter = THREE.NearestFilter;
    texture.generateMipmaps = false;
    texture.needsUpdate = true;
    texture.userData.bytes = map.n * map.n * 4;
    entry.texture = texture;
    stats.gpuBytes += texture.userData.bytes;
    stats.loaded++;
    const {uniforms, center} = entry;
    uniforms.nearClass.value = texture;
    uniforms.nearRect.value.set(map.x0 - center[0], map.z0 - center[1], map.n * map.cell, map.n * map.cell);
    uniforms.nearCell.value = map.cell;
    uniforms.nearReady.value = 1;
    requestRender();
  }
  function release(entry) {
    if (!entry.texture) return;
    entry.uniforms.nearReady.value = 0;
    entry.uniforms.nearClass.value = empty;
    stats.gpuBytes -= entry.texture.userData.bytes;
    stats.loaded--;
    stats.released++;
    entry.texture.dispose();
    entry.texture = null;
  }
  // Per rendered frame: make the class texture of a tile whose square comes within RELEASE_M of the camera (ground
  // beyond DISTANCE[1] is fully faded). A made texture stays until its tile is unloaded: no release on distance.
  function update(eye) {
    for (const entry of entries) {
      if (!entry.rect || entry.texture) continue;
      const [x0, z0, x1, z1] = entry.rect;
      const dx = Math.max(0, x0 - eye.x, eye.x - x1), dz = Math.max(0, z0 - eye.z, eye.z - z1);
      entry.wanted = Math.hypot(dx, dz, Math.max(0, eye.y)) < RELEASE_M;
      if (entry.wanted) upload(entry);
    }
  }
  return {
    attach,
    update,
    stopWorkers() {
      atlasWorker?.terminate();
      decoder?.terminate();
    },
    setRender(fn) { requestRender = fn; },
    stats: () => ({...stats, atlasSize, atlasGpuBytes: atlas?.gpuBytes ?? 0, atlasBuildMs: atlas?.buildMs ?? 0, atlasWaitMs: atlas?.waitMs ?? 0}),
  };
}
