// SPDX-License-Identifier: GPL-3.0-or-later
import * as THREE from 'three';

const DEFAULTS = {
  length_m: 26.4, width_m: 3, height_m: 4.2,
  body: '#c9cccf', accent: '#ce2932', roof: '#c5c6c7',
  lower: '#44484d', door: '#ce2932', windows: '#23323b',
};

function surface(quads) {
  const vertices = [], indices = [];
  for (const quad of quads) {
    const n = vertices.length / 3;
    vertices.push(...quad.flat());
    indices.push(n, n + 1, n + 2, n, n + 2, n + 3);
  }
  const g = new THREE.BufferGeometry();
  g.setIndex(indices);
  g.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
  g.computeVertexNormals();
  return g;
}

// The nose is steeply raked above the light clusters, with a much shallower lower apron.
function shellSurfaces() {
  const half = [
    {z: 0, w: 1.5, top: 4.2}, {z: 11.55, w: 1.5, top: 4.2},
    {z: 12.15, w: 1.44, top: 3.94}, {z: 12.90, w: 1.25, top: 2.70},
    {z: 13.2, w: 1.08, top: 2.35},
  ];
  const rings = [...half.slice(1).reverse().map(v => ({...v, z: -v.z})), ...half];
  const shell = [], roof = [], red = [], glazing = [], skirt = [];
  const cross = r => [
    [-r.w * .82, .91, r.z], [r.w * .82, .91, r.z],
    [r.w, 1.24, r.z], [r.w, r.top - .23, r.z],
    [r.w * .79, r.top, r.z], [-r.w * .79, r.top, r.z],
    [-r.w, r.top - .23, r.z], [-r.w, 1.24, r.z],
  ];
  for (let i = 0; i < rings.length - 1; i++) {
    const a = cross(rings[i]), b = cross(rings[i + 1]);
    for (let j = 0; j < 8; j++) {
      const k = (j + 1) % 8;
      (j === 4 ? roof : j === 0 || j === 1 || j === 7 ? skirt : shell)
        .push([a[j], a[k], b[k], b[j]]);
    }
  }
  for (const r of [rings[0], rings.at(-1)]) {
    // Split the front into silver apron and dark lower skirt.
    const z = r.z, w = r.w;
    shell.push([[-w, 1.50, z], [w, 1.50, z], [w, r.top - .23, z], [-w, r.top - .23, z]]);
    shell.push([[-w, r.top - .23, z], [w, r.top - .23, z], [w * .79, r.top, z], [-w * .79, r.top, z]]);
    skirt.push([[-w * .82, .91, z], [w * .82, .91, z], [w, 1.50, z], [-w, 1.50, z]]);
  }
  function section(z) {
    const n = Math.abs(z);
    const i = Math.max(0, half.findIndex((v, k) => k && v.z >= n) - 1);
    const a = half[i], b = half[i + 1], t = (n - a.z) / (b.z - a.z);
    return {w: a.w + (b.w - a.w) * t, top: a.top + (b.top - a.top) * t};
  }
  for (const sign of [-1, 1]) {
    const point = (z, x, y) => [sign * x, y, sign * z];
    // Red window belt wraps around each cab and runs below the side windows.
    for (const side of [-1, 1]) {
      const p = (z, y) => point(z, side * (section(z).w + .018), y);
      for (const [a, b] of [[0, 11.55], [11.55, 12.15], [12.15, 12.9]]) {
        red.push([p(a, 2.12), p(b, 2.12), p(b, section(b).top - .23), p(a, section(a).top - .23)]);
      }
      const q = (z, y) => point(z, side * (section(z).w + .035), y);
      const wedge = [[10.65, 3.83], [11.55, 3.83], [12.12, 3.64], [12.56, 2.34]];
      for (let k = 0; k < wedge.length - 1; k++) {
        const [a, ya] = wedge[k], [b, yb] = wedge[k + 1];
        glazing.push([q(a, 2.34), q(b, 2.34), q(b, yb), q(a, ya)]);
      }
      const s = (z, y) => point(z, side * (section(z).w + .012), y);
      for (const [a, b] of [[0, 11.55], [11.55, 12.15], [12.15, 12.9], [12.9, 13.2]]) {
        skirt.push([s(a, 1.25), s(b, 1.25), s(b, 1.62), s(a, 1.62)]);
      }
    }
    const top = (z, f, lift) => point(z, section(z).w * f, section(z).top + lift);
    for (const [a, b] of [[11.55, 12.15], [12.15, 12.9], [12.9, 13.08]]) {
      red.push([top(a, -.79, .018), top(a, .79, .018), top(b, .79, .018), top(b, -.79, .018)]);
    }
    // One wide pane, with a red surround and no central mullion.
    for (const [a, b] of [[12.02, 12.15], [12.15, 12.9], [12.9, 12.98]]) {
      glazing.push([top(a, -.67, .045), top(a, .67, .045), top(b, .67, .045), top(b, -.67, .045)]);
    }
  }
  return {shell: surface(shell), roof: surface(roof), red: surface(red), glass: surface(glazing), skirt: surface(skirt)};
}

/** A single double-ended diesel railcar. Coordinates and pose follow createRailTrain. */
export function createRailDmu({scene, profile = {}, night = () => 0}) {
  const spec = {...DEFAULTS, ...profile.consist};
  const color = (key, fallback) => /^#[0-9a-f]{6}$/i.test(spec[key]) ? spec[key] : fallback;
  const mat = (c, extras = {}) => new THREE.MeshStandardMaterial({color: c, side: THREE.DoubleSide, roughness: .55, ...extras});
  const materials = {
    body: mat(color('body', DEFAULTS.body)), roof: mat(color('roof', DEFAULTS.roof)),
    red: mat(color('accent', DEFAULTS.accent)), door: mat(color('door', DEFAULTS.door)),
    glass: mat(color('windows', DEFAULTS.windows), {roughness: .19, metalness: .18}),
    skirt: mat(color('lower', DEFAULTS.lower)), dark: mat(0x25292e),
    steel: mat(0x788087, {metalness: .55}), lamp: mat(0xffe6bb, {emissive: 0xffd69a, emissiveIntensity: .8}),
    tail: mat(0xc13227, {emissive: 0x7d140b, emissiveIntensity: .4}),
  };
  // The driver clears the cab glazing and light clusters even when the roof carries snow.
  for (const key of ['glass','red','lamp','tail','door','dark']) materials[key].defines.SNOW_CLEARED = 1;
  const surfaces = shellSurfaces();
  const geometry = {...surfaces, box: new THREE.BoxGeometry(1, 1, 1), wheel: new THREE.CylinderGeometry(1, 1, 1, 16)};
  // Only the saloons glow. The driver needs an unlit windscreen at night.
  materials.cab = materials.glass.clone();
  materials.glass.emissive.set(0xffdfaa);
  materials.glass.emissiveIntensity = 0;
  const group = new THREE.Group();
  scene.add(group);
  group.visible = false;
  group.matrixAutoUpdate = false;
  const batches = new Map(), dummy = new THREE.Object3D();
  function add(shape, material, pos, scale, rot = [0, 0, 0], slide = null, lamp = 0) {
    const key = shape + ':' + material;
    if (!batches.has(key)) batches.set(key, {shape, material, parts: []});
    dummy.position.set(...pos);
    dummy.rotation.set(...rot);
    dummy.scale.set(...scale);
    dummy.updateMatrix();
    batches.get(key).parts.push({local: dummy.matrix.clone(), slide, lamp});
  }
  const B = (m, x, y, z, sx, sy, sz, rot, slide, lamp) => add('box', m, [x, y, z], [sx, sy, sz], rot, slide, lamp);
  for (const [shape, material] of [['shell', 'body'], ['roof', 'roof'], ['red', 'red'], ['glass', 'cab'], ['skirt', 'skirt']]) {
    add(shape, material, [0, 0, 0], [1, 1, 1]);
  }
  for (const side of [-1, 1]) {
    for (const z of [-9.55, -4.55, -2.27, 0, 2.27, 4.55, 9.55]) {
      const width = Math.abs(z) > 9 ? 1.35 : 1.85;
      B('dark', side * 1.526, 3.10, z, .045, 1.44, width + .10);
      B('glass', side * 1.555, 3.10, z, .035, 1.26, width);
    }
    for (const z of [-6.5, 6.5]) {
      B('dark', side * 1.54, 2.58, z, .07, 2.86, 1.64);
      for (const half of [-1, 1]) {
        const slide = {side, distance: half * .76};
        B('door', side * 1.59, 2.58, z + half * .39, .07, 2.72, .75, undefined, slide);
        B('glass', side * 1.635, 3.08, z + half * .39, .035, 1.28, .53, undefined, slide);
      }
      B('steel', side * 1.55, 1.18, z, .20, .09, 1.65);
    }
    // Cab access door, grab rails and mirrors sit behind the raked side glass.
    for (const z of [-10.65, 10.65]) {
      B('dark', side * 1.523, 2.45, z, .035, 2.36, .035);
      B('steel', side * 1.55, 2.08, z - .17, .08, .07, .23);
      B('red', side * 1.65, 3.43, z + Math.sign(z) * .35, .29, .45, .23);
      B('dark', side * 1.805, 3.43, z + Math.sign(z) * .35, .035, .34, .17);
    }
    // Service hatches and intake louvers below the saloon windows.
    for (const z of [-4.6, 0, 4.6]) {
      B('dark', side * 1.514, 1.56, z, .025, .32, 1.45);
      for (const y of [1.46, 1.55, 1.64]) B('steel', side * 1.532, y, z, .025, .025, 1.31);
    }
    for (const z of [-8.7, 8.7]) {
      B('steel', side * 1.54, 1.89, z, .08, .06, .30);
    }
  }
  for (const z of [-8.4, 8.4]) {
    B('dark', 0, .66, z, 1.75, .32, 2.95);
    for (const dz of [-.98, .98]) for (const side of [-1, 1]) {
      add('wheel', 'dark', [side * 1.0, .43, z + dz], [.43, .23, .43], [0, 0, Math.PI / 2]);
      add('wheel', 'steel', [side * 1.13, .43, z + dz], [.21, .045, .21], [0, 0, Math.PI / 2]);
    }
    for (const side of [-1, 1]) {
      B('steel', side * 1.12, .70, z, .16, .16, 2.35);
      for (const dz of [-.65, .65]) B('dark', side * 1.17, .76, z + dz, .17, .21, .27);
    }
  }
  B('skirt', 0, .86, 0, 1.8, .38, 12);
  for (const z of [-3.6, 3.6]) {
    B('roof', 0, 4.22, z, 1.40, .12, 2.6);
    B('dark', 0, 4.29, z, 1.20, .08, 2.30);
    for (const dz of [-.9, -.6, -.3, 0, .3, .6, .9]) B('steel', 0, 4.34, z + dz, 1.14, .035, .06);
  }
  for (const end of [-1, 1]) {
    // Short red chevrons meet on the painted silver apron.
    for (const side of [-1, 1]) B('red', side * .43, 2.26, end * 13.217, .88, .055, .028, [0,0,side*.17]);
    // Destination panel above the windscreen, lights below, and the exposed coupling.
    B('dark', 0, 4.12, end * 11.78, .90, .15, .16, [end * .3, 0, 0]);
    B('lamp', 0, 4.12, end * 11.89, .54, .06, .08, [end * .3, 0, 0], null, end);
    for (const side of [-1, 1]) {
      B('dark', side * .76, 2.04, end * 13.21, .43, .25, .11);
      for (const dx of [-.10, .10]) {
        for (const [material, lamp] of [['lamp', 1], ['tail', -1]]) {
          B(material, side * .76 + dx, 2.04, end * 13.28, .13, .14, .07, undefined, null, lamp * end);
        }
      }
    }
    B('dark', 0, 1.18, end * 13.30, .65, .34, .58);
    B('steel', 0, 1.18, end * 13.59, .42, .24, .20);
    // Wiper on the centre of the inclined glass.
    B('dark', .17, 3.18, end * 12.64, .035, .04, .75, [end * 1.02, .25, 0]);
  }
  for (const batch of batches.values()) {
    batch.mesh = new THREE.InstancedMesh(geometry[batch.shape], materials[batch.material], batch.parts.length);
    batch.mesh.frustumCulled = false;
    batch.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    group.add(batch.mesh);
  }
  const matrix = new THREE.Matrix4(), basis = new THREE.Matrix4();
  const forward = new THREE.Vector3(), right = new THREE.Vector3(), up = new THREE.Vector3();
  const tiny = new THREE.Vector3(1e-8, 1e-8, 1e-8);
  let previousOpen = NaN, previousDirection = 0;
  function update(pose, doorOpen = 0, visible = true, direction = 1) {
    materials.glass.emissiveIntensity = .54 * night() ** 2;
    group.visible = !!visible;
    if (!visible) return;
    const length = Number.isFinite(spec.length_m) && spec.length_m > 0 ? spec.length_m : DEFAULTS.length_m;
    const width = Number.isFinite(spec.width_m) && spec.width_m > 0 ? spec.width_m : DEFAULTS.width_m;
    const height = Number.isFinite(spec.height_m) && spec.height_m > 0 ? spec.height_m : DEFAULTS.height_m;
    const a = pose(-length * 8.4 / 26.4), b = pose(length * 8.4 / 26.4);
    forward.set(b.x - a.x, b.y - a.y, b.z - a.z);
    if (forward.lengthSq() < 1e-8) forward.set(Math.sin(a.yaw), 0, Math.cos(a.yaw));
    forward.normalize();
    right.set(forward.z, 0, -forward.x).normalize();
    up.crossVectors(forward, right).normalize();
    basis.makeBasis(right, up, forward);
    basis.scale(new THREE.Vector3(width / 3, height / 4.2, length / 26.4));
    basis.setPosition((a.x + b.x) / 2, (a.y + b.y) / 2, (a.z + b.z) / 2);
    group.matrix.copy(basis);
    group.matrixWorldNeedsUpdate = true;
    const open = Math.max(0, Math.min(1, doorOpen || 0)), travel = direction < 0 ? -1 : 1;
    if (open === previousOpen && travel === previousDirection) return;
    for (const batch of batches.values()) {
      batch.parts.forEach(({local, slide, lamp}, i) => {
        matrix.copy(local);
        if (slide && slide.side === (profile.side === -1 ? -1 : 1)) matrix.elements[14] += slide.distance * open;
        if (lamp && lamp !== travel) matrix.scale(tiny);
        batch.mesh.setMatrixAt(i, matrix);
      });
      batch.mesh.instanceMatrix.needsUpdate = true;
    }
    previousOpen = open;
    previousDirection = travel;
  }
  function dispose() {
    scene.remove(group);
    for (const batch of batches.values()) batch.mesh.dispose();
    for (const g of Object.values(geometry)) g.dispose();
    for (const m of Object.values(materials)) m.dispose();
  }
  return {group, update, dispose};
}
