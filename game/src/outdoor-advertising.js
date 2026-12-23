import * as THREE from 'three';

const dimensions = Object.freeze({
  'poster-column': [1.32, 2.3, 0.32],
  billboard: [6, 3, 2.4],
  panel: [1.2, 1.8, 0.45],
  banner: [5, 2, 2.3],
});
const aspects = {portrait: 2 / 3, wide: 2, banner: 2.5};
const materialColors = {column: 0x343d38, cabinet: 0x353c3d, steel: 0x515855, canvas: 0xd5d0c0};
const textures = new Map(), pending = new Set();
let requestRender = () => {};

export function creativePath(id, variant) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id ?? '')) return null;
  return `${import.meta.env?.BASE_URL ?? '/'}ad-creatives/${id}-${variant}.png`;
}

export function creativeVariant(aspect) {
  if (aspect < Math.sqrt(aspects.portrait * aspects.wide)) return 'portrait';
  return aspect < Math.sqrt(aspects.wide * aspects.banner) ? 'wide' : 'banner';
}

// Creative images are requested once `promise` settles (the viewer's start-up downloads for the playable frame,
// docs/MUNICIPAL.md R8); the textures exist at once and receive their image when it arrives.
let loadGate = null;
export function deferCreatives(promise) {
  loadGate = promise.then(() => {}, () => {});
}

// Shelters and standalone signs reuse the same local texture and request an on-demand frame when it arrives.
export function creativeTexture(path) {
  if (!textures.has(path)) {
    let complete;
    const loading = new Promise(resolve => { complete = resolve; });
    pending.add(loading);
    const texture = new THREE.Texture();
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.wrapS = THREE.RepeatWrapping;
    texture.anisotropy = 4;
    const ready = () => { pending.delete(loading); complete(); requestRender(); };
    const load = () => new THREE.ImageLoader().load(path, image => {
      texture.image = image;
      texture.needsUpdate = true;
      ready();
    }, undefined, ready);
    if (loadGate) loadGate.then(load); else load();
    textures.set(path, texture);
  }
  return textures.get(path);
}

export function adEmission(lighting, night) {
  switch (lighting) {
    case 'external': return night * 0.26;
    case 'backlit': return night * 0.72;
    case 'digital': return 0.2 + night * 0.85;
    default: return 0;
  }
}

function illuminateFromAbove(shader) {
  // Two frame-mounted fixtures overlap at the middle. Backlit cabinets leave the printed face even.
  shader.fragmentShader = shader.fragmentShader.replace('#include <emissivemap_fragment>', `
    #include <emissivemap_fragment>
    #ifdef USE_EMISSIVEMAP
      vec2 uv = vEmissiveMapUv;
      float dxLeft = (uv.x - 0.22) / 0.65;
      float dxRight = (uv.x - 0.78) / 0.65;
      float left = exp(-4.0 * dxLeft * dxLeft);
      float right = exp(-4.0 * dxRight * dxRight);
      totalEmissiveRadiance *= mix(0.52, min(1.22, left + right), uv.y);
    #endif
  `);
}

function measurement(value, fallback, lower, upper) {
  return Number.isFinite(value) && value >= lower && value <= upper ? value : fallback;
}

export function adDimensions({kind, width_m, height_m, base_height_m}) {
  const fallback = Object.hasOwn(dimensions, kind) ? dimensions[kind] : null;
  return fallback && {
    width: measurement(width_m, fallback[0], 0.1, 60),
    height: measurement(height_m, fallback[1], 0.1, 30),
    base: measurement(base_height_m, fallback[2], 0, 60),
  };
}

function parts(feature, project, elevation, foundation, gate, add) {
  const p = feature.properties;
  if (feature.geometry?.type !== 'Point' || p?.renderable !== true || !Object.hasOwn(dimensions, p.kind)) return;
  if (p.mount !== 'freestanding' && !(p.kind === 'banner' && p.mount === 'building')) return;
  const [x, z] = project(feature.geometry.coordinates);
  const lift = p.mount === 'freestanding' ? foundation?.lift ?? 0 : 0;
  const y = elevation(x, z) + lift;
  if (![x, y, z].every(Number.isFinite)) return;

  const {width: w, height: h, base} = adDimensions(p);
  const yaw = THREE.MathUtils.degToRad(180 - measurement(p.rotation_deg, 0, 0, 360));
  const sin = Math.sin(yaw), cos = Math.cos(yaw);
  const mount = (shape, material, dx, dy, dz, sx, sy, sz, rotation = 0) => {
    const position = new THREE.Vector3(x + cos * dx + sin * dz, y + dy, z - sin * dx + cos * dz);
    const orientation = new THREE.Quaternion().setFromAxisAngle(THREE.Object3D.DEFAULT_UP, yaw + rotation);
    add(shape, material, new THREE.Matrix4().compose(position, orientation, new THREE.Vector3(sx, sy, sz)), feature);
  };
  const count = [1, 2, 3].includes(p.faces) ? p.faces : 3;
  const variant = creativeVariant(p.kind === 'poster-column' ? Math.PI * w / (count * h) : w / h);
  const path = creativePath(p.creativeId, variant);
  const face = path ? {path, lighting: p.lighting, gate} : 'canvas';

  if (p.kind === 'poster-column') {
    // The paper wraps over the drum. Repeat the artwork on the cylinder in equal sectors so it
    // remains legible from each pavement. Let the proven count override the default poster repeats.
    const top = Math.max(base, 0.02);
    const bottom = (foundation?.baseOffset ?? 0) - lift - 0.02;
    mount('drum', 'column', 0, (top + bottom) / 2, 0, w * 1.05, top - bottom, w * 1.05);
    mount(`paper-${count}`, face, 0, base + h / 2, 0, w, h, w);
    if (p.cap === 'none') return;
    const cap = p.cap === 'dome' ? 'dome' : 'drum';
    const capHeight = measurement(p.total_height_m - base - h, p.cap === 'dome' ? 0.27 : 0.10, 0.035, 1.2);
    mount(cap, 'column', 0, base + h + capHeight / 2, 0, w * 1.10, capHeight, w * 1.10);
    return;
  }

  const mounted = p.mount === 'building';
  const banner = p.kind === 'banner';
  const cabinetDepth = banner ? 0.035 : p.kind === 'panel' ? 0.16 : 0.23;
  const frame = banner ? 0.015 : Math.min(w, h) * 0.028;
  const centerY = base + h / 2;
  const backZ = cabinetDepth / 2 + 0.006;
  mount('box', banner ? 'steel' : 'cabinet', 0, centerY, 0, w, h, cabinetDepth);
  const availableWidth = w - frame * 2, availableHeight = h - frame * 2;
  const faceHeight = path ? Math.min(availableWidth / aspects[variant], availableHeight) : availableHeight;
  const faceWidth = path ? faceHeight * aspects[variant] : availableWidth;
  mount('face', face, 0, centerY, backZ, faceWidth, faceHeight, 1);
  if (!mounted && (p.faces >= 2 || (p.faces == null && p.kind === 'panel')))
    mount('face', face, 0, centerY, -backZ, faceWidth, faceHeight, 1, Math.PI);
  if (!mounted && base > 0) {
    const supports = Number.isInteger(p.support_count) && p.support_count >= 1 && p.support_count <= 5
      ? p.support_count : p.kind === 'billboard' ? 2 : 1;
    const thickness = p.kind === 'billboard' ? 0.20 : 0.14;
    for (let i = 0; i < supports; i++) {
      const dx = supports === 1 ? 0 : (i / (supports - 1) - 0.5) * w * 0.62;
      const foot = Math.min(elevation(x + cos * dx, z - sin * dx) + lift - y - 0.08, base - 0.08);
      mount('box', 'steel', dx, (base + foot) / 2, 0, thickness, base - foot, thickness);
    }
  }
  if (p.lighting === 'external') {
    for (const dx of [-w * 0.28, w * 0.28]) {
      mount('box', 'steel', dx, base + h + 0.025, backZ + 0.04, 0.045, 0.05, 0.18);
      mount('box', 'cabinet', dx, base + h + 0.015, backZ + 0.13, 0.14, 0.065, 0.055);
    }
  }
}

export function createOutdoorAdvertising({project, render = () => {}}) {
  let night = 0, gates = null;
  // What the city calendar leaves of the light (calendar-gates.js); all of it without an entry.
  const emission = ({adLighting, adGate}) => adEmission(adLighting, night) * (adGate?.level ?? 1);
  requestRender = render;
  const geometries = new Map(), materials = new Map();
  function geometry(shape) {
    if (!geometries.has(shape)) {
      let asset;
      if (shape === 'box') asset = new THREE.BoxGeometry();
      else if (shape === 'face') asset = new THREE.PlaneGeometry();
      else if (shape === 'dome') {
        asset = new THREE.SphereGeometry(0.5, 24, 8, 0, 2 * Math.PI, 0, Math.PI / 2);
        asset.scale(1, 2, 1);
        asset.translate(0, -0.5, 0);
      } else {
        const paper = shape.startsWith('paper-');
        asset = new THREE.CylinderGeometry(0.5, 0.5, 1, paper ? 48 : 24, 1, paper);
        if (paper) {
          const uv = asset.getAttribute('uv');
          const repeats = Number(shape.slice(-1));
          for (let i = 0; i < uv.count; i++) uv.setX(i, uv.getX(i) * repeats + 0.5);
        }
      }
      geometries.set(shape, asset);
    }
    return geometries.get(shape);
  }

  function material(spec) {
    const lighting = spec.lighting ?? 'none';
    const key = spec.path ? spec.path + ':' + lighting + (spec.gate ? ':' + spec.gate.key : '') : spec;
    if (!materials.has(key)) {
      let result;
      if (spec.path) {
        const map = creativeTexture(spec.path);
        result = new THREE.MeshStandardMaterial({map, roughness: 0.86});
        if (['external', 'backlit', 'digital'].includes(lighting)) {
          result.emissive.setHex(0xffffff);
          result.emissiveMap = map;
          result.userData.adLighting = lighting;
          result.userData.adGate = spec.gate;
          result.emissiveIntensity = emission(result.userData);
          if (lighting === 'external') result.onBeforeCompile = illuminateFromAbove;
        }
      } else {
        result = new THREE.MeshStandardMaterial({color: materialColors[spec], roughness: 0.89});
      }
      materials.set(key, result);
    }
    return materials.get(key);
  }

  return {
    add(record) {
      const features = record.render?.outdoor_advertising;
      if (!features?.length) return;
      const {group, elevation, adPaving} = record.result;
      const ground = (x, z) => elevation(x + group.position.x, z + group.position.z);
      // The pavement mesh sits above the terrain datum. Use the same paving index as street trees
      // so a plinth meets the visible pavement without showing a second base underneath the strip.
      const batches = new Map();
      for (const feature of features) {
        parts(feature, (point) => {
          const [x, z] = project(point);
          return [x - group.position.x, z - group.position.z];
        }, ground, adPaving?.get(feature.id), gates?.of('advertising', feature.id) ?? null, (shape, spec, matrix, feature) => {
          const meshMaterial = material(spec);
          const key = shape + ':' + meshMaterial.id;
          if (!batches.has(key)) batches.set(key, {shape, meshMaterial, items: []});
          batches.get(key).items.push({matrix, feature});
        });
      }
      if (!batches.size) return;
      const ads = new THREE.Group();
      ads.name = 'Outdoor advertising';
      for (const {shape, meshMaterial, items} of batches.values()) {
        const mesh = new THREE.InstancedMesh(geometry(shape), meshMaterial, items.length);
        for (const [i, {matrix}] of items.entries()) mesh.setMatrixAt(i, matrix);
        const attributed = items.map(({feature}) => feature);
        mesh.userData.featureAt = hit => attributed[hit.instanceId];
        const lighting = meshMaterial.userData.adLighting;
        if (lighting) mesh.onBeforeRender = (_renderer, _scene, _camera, _geometry, active) => {
          active.emissiveIntensity = emission(meshMaterial.userData);
        };
        mesh.computeBoundingSphere();
        mesh.receiveShadow = true;
        ads.add(mesh);
        record.result.selectables.push(mesh);
      }
      group.add(ads);
    },
    // The gates of the city calendar, given before the first tile is added.
    follow(calendarGates) { gates = calendarGates; },
    ready: () => Promise.all(pending),
    setNight(value) {
      night = value;
      for (const result of materials.values()) {
        if (result.userData.adLighting) result.emissiveIntensity = emission(result.userData);
      }
    },
    owned: () => [...geometries.values(), ...materials.values(), ...textures.values()],
  };
}
