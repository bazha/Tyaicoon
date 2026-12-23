// SPDX-License-Identifier: GPL-3.0-or-later
import * as THREE from 'three';

// Cross sections are ordered around the body, with a tapered, sloping cab at +Z.
const FLIRT_CAB = [
  {z: 6.8, half: 1.40, top: 3.95},
  {z: 8.0, half: 1.33, top: 3.67},
  {z: 8.8, half: 1.18, top: 3.19},
  {z: 9.45, half: .92, top: 2.63},
  {z: 9.8, half: .67, top: 2.36},
];

function bodyGeometry(middle = false, flirt = false) {
  const section = (half, bottom, top) => [
    [-half * .84, bottom], [half * .84, bottom], [half, bottom + .28],
    [half, top - .38], [half * .78, top], [-half * .78, top],
    [-half, top - .38], [-half, bottom + .28],
  ];
  const rings = middle ? [
    [-9.75, section(1.40, .88, 3.95)],
    [9.75, section(1.40, .88, 3.95)],
  ] : flirt ? [
    [-9.75, section(1.40, .88, 3.95)],
    ...FLIRT_CAB.map(({z, half, top}) => [z, section(half, .88, top)]),
  ] : [
    [-9.75, section(1.40, .88, 3.95)],
    [6.8, section(1.40, .88, 3.95)],
    [8.2, section(1.30, .90, 3.55)],
    [9.35, section(1.04, .94, 2.85)],
    [9.8, section(.67, 1.05, 2.36)],
  ];
  const p = [], idx = [];
  for (const [z, points] of rings) for (const [x, y] of points) p.push(x, y, z);
  for (let r = 0; r < rings.length - 1; r++) for (let j = 0; j < 8; j++) {
    const a = r * 8 + j, b = r * 8 + (j + 1) % 8;
    idx.push(a, b, a + 8, b, b + 8, a + 8);
  }
  for (let j = 1; j < 7; j++) {
    idx.push(0, j + 1, j);
    const n = (rings.length - 1) * 8;
    idx.push(n, n + j, n + j + 1);
  }
  const g = new THREE.BufferGeometry();
  g.setIndex(idx);
  g.setAttribute('position', new THREE.Float32BufferAttribute(p, 3));
  g.computeVertexNormals();
  return g;
}

// Thin panels follow the shell sections so glazing stays outside the cab skin.
function panelGeometry(quads) {
  const vertices = [], indices = [];
  for (const quad of quads) {
    const n = vertices.length / 3;
    vertices.push(...quad.flat());
    indices.push(n, n + 1, n + 2, n, n + 2, n + 3);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setIndex(indices);
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
  geometry.computeVertexNormals();
  return geometry;
}

// Small, unlit-by-texture lettering remains available in offline builds and tests.
function linkLettering() {
  const glyphs = {
    L: ['10000','10000','10000','10000','10000','10000','11111'],
    T: ['11111','00100','00100','00100','00100','00100','00100'],
    G: ['01110','10001','10000','10111','10001','10001','01110'],
    I: ['11111','00100','00100','00100','00100','00100','11111'],
    N: ['10001','11001','11001','10101','10011','10011','10001'],
    K: ['10001','10010','10100','11000','10100','10010','10001'],
  };
  const quads = [], word = 'LTG LINK';
  for (let c = 0; c < word.length; c++) {
    const rows = glyphs[word[c]];
    if (!rows) continue;
    for (let y = 0; y < 7; y++) for (let x = 0; x < 5; x++) {
      if (rows[y][x] !== '1') continue;
      const a = (c * 6 + x - 23) * .034, b = (3 - y) * .034;
      quads.push([[a,b,0],[a+.034,b,0],[a+.034,b+.034,0],[a,b+.034,0]]);
    }
  }
  return panelGeometry(quads);
}

function cabPanels(flirt = false) {
  const glass = [], band = [], mask = [];
  const sections = flirt ? FLIRT_CAB : [
    {z: 6.8, half: 1.40, top: 3.95},
    {z: 8.2, half: 1.30, top: 3.55},
    {z: 9.35, half: 1.04, top: 2.85},
    {z: 9.8, half: .67, top: 2.36},
  ];
  function at(z) {
    const i = Math.max(0, sections.findIndex((v, k) => k && v.z >= z) - 1);
    const a = sections[i], b = sections[i + 1], t = (z - a.z) / (b.z - a.z);
    return {half: a.half + (b.half - a.half) * t, top: a.top + (b.top - a.top) * t};
  }
  // Two windshield panes with a narrow centre mullion.
  for (const side of [-1, 1]) {
    const topPoint = (z, inner) => {
      const {half, top} = at(z);
      return [side * (inner ? flirt ? 0 : .045 : half * .74), top + .045, z];
    };
    for (const [a, b] of flirt ? [[7.2, 8], [8, 8.8], [8.8, 9.45], [9.45, 9.55]] : [[7.35, 8.2], [8.2, 9.35], [9.35, 9.48]]) {
      glass.push([topPoint(a, true), topPoint(a, false), topPoint(b, false), topPoint(b, true)]);
    }
    const maskPoint = (z, inner) => {
      const {half, top} = at(z);
      return [side * (inner ? 0 : half * .78), top + .022, z];
    };
    for (const [a, b] of flirt ? [[7.03, 8], [8, 8.8], [8.8, 9.45], [9.45, 9.65]] : [[7.13, 8.2], [8.2, 9.35], [9.35, 9.59]]) {
      mask.push([maskPoint(a, true), maskPoint(a, false), maskPoint(b, false), maskPoint(b, true)]);
    }
    const sidePoint = (z, upper) => {
      const {half, top} = at(z);
      return [side * (half + .035), upper ? top - .42 : top - 1.13, z];
    };
    for (const [a, b] of flirt ? [[6.5, 6.8], [6.8, 8], [8, 8.8]] : [[6.5, 6.8], [6.8, 8.2], [8.2, 8.9]]) {
      // The first short section is on the straight part of the shell.
      glass.push([sidePoint(a, false), sidePoint(a, true), sidePoint(b, true), sidePoint(b, false)]);
    }
    const edge = (z, y) => [side * (at(z).half + .035), y, z];
    for (const [a, b] of flirt ? [[8.8, 9.45], [9.45, 9.8]] : [[8.9, 9.35], [9.35, 9.8]]) {
      band.push([edge(a, flirt ? 1.43 : 1.76), edge(a, flirt ? 2.32 : 1.98),
        edge(b, flirt ? 2.32 : 1.98), edge(b, flirt ? 1.43 : 1.76)]);
    }
  }
  const low = flirt ? 1.43 : 1.76, high = flirt ? 2.32 : 1.98;
  band.push([[-.66, low, 9.825], [.66, low, 9.825], [.66, high, 9.825], [-.66, high, 9.825]]);
  return {windshield: panelGeometry(glass), noseBand: panelGeometry(band), cabMask: panelGeometry(mask)};
}

/** Two or three 20 m cars. pose(offset) returns a railhead position and heading in world coordinates. */
export function createRailTrain({scene, profile = {}, night = () => 0}) {
  const family = profile.consist?.family;
  const doubleDeck = family === 'ej575';
  const threeCar = family === '730ml';
  const flirt = family === 'flirt';
  const articulated = threeCar || flirt;
  const carCount = articulated ? 3 : 2;
  const body = bodyGeometry(false, flirt), middle = bodyGeometry(true), lettering = linkLettering(), box = new THREE.BoxGeometry(1, 1, 1);
  const wheel = new THREE.CylinderGeometry(1, 1, 1, 16);
  const panels = cabPanels(flirt);
  // Raise the saloon and cab together for the two-level CityElefant.
  const deckScale = doubleDeck ? (4.65 - .88) / (3.95 - .88) : 1;
  if (doubleDeck) for (const g of [body, middle, ...Object.values(panels)]) {
    g.translate(0, -.88, 0).scale(1, deckScale, 1).translate(0, .88, 0);
  }
  const materials = {
    shell: new THREE.MeshStandardMaterial({color: 0xe7ebed, roughness: .48}),
    accent: new THREE.MeshStandardMaterial({side: THREE.DoubleSide, color: /^#[\da-f]{6}$/i.test(profile.color) ? profile.color : doubleDeck || articulated ? 0xd83930 : 0x267d9b, roughness: .46}),
    lettering: new THREE.MeshStandardMaterial({color: 0xffffff, side: THREE.DoubleSide, roughness: .55}),
    glass: new THREE.MeshStandardMaterial({color: 0x173344, roughness: .22, metalness: .18, side: THREE.DoubleSide}),
    dark: new THREE.MeshStandardMaterial({color: 0x303940, roughness: .78}),
    steel: new THREE.MeshStandardMaterial({color: 0x77848b, roughness: .55, metalness: .45}),
    lamp: new THREE.MeshStandardMaterial({color: 0xffe6af, emissive: 0xffd69a, emissiveIntensity: .8}),
    red: new THREE.MeshStandardMaterial({color: 0xc84435, emissive: 0x7d140b, emissiveIntensity: .35}),
  };
  for (const key of ['glass','accent','lamp','red']) materials[key].defines.SNOW_CLEARED = 1;
  // Only the saloons glow. The driver needs an unlit windscreen at night.
  materials.cab = materials.glass.clone();
  materials.glass.emissive.set(0xffdfaa);
  materials.glass.emissiveIntensity = 0;
  const group = new THREE.Group();
  scene.add(group);
  const batches = new Map(), cars = [];
  const dummy = new THREE.Object3D(), matrix = new THREE.Matrix4();
  const forward = new THREE.Vector3(), right = new THREE.Vector3(), up = new THREE.Vector3();
  const basis = new THREE.Matrix4(), hiddenScale = new THREE.Vector3(1e-8, 1e-8, 1e-8);
  function add(car, shape, mat, pos, scale, rot = [0, 0, 0], slide = null, lamp = 0) {
    const key = shape + ':' + mat;
    if (!batches.has(key)) batches.set(key, {geometry: {body, middle, lettering, box, wheel, ...panels}[shape], material: materials[mat], parts: []});
    batches.get(key).parts.push({car, pos, scale, rot, slide, lamp});
    const part = batches.get(key).parts.at(-1);
    dummy.position.set(...pos);
    dummy.rotation.set(...rot);
    dummy.scale.set(...scale);
    dummy.updateMatrix();
    part.local = dummy.matrix.clone();
  }
  const B = (c, m, x, y, z, sx, sy, sz, rot, slide) => {
    // Keep wheels and running gear at rail height.
    const lift = doubleDeck && y > 1.2;
    add(c, 'box', m, [x, lift ? .88 + (y - .88) * deckScale : y, z],
      [sx, lift ? sy * deckScale : sy, sz], rot, slide);
  };
  for (let c = 0; c < carCount; c++) {
    const isMiddle = articulated && c === 1;
    cars.push(new THREE.Matrix4());
    add(c, isMiddle ? 'middle' : 'body', 'shell', [0, 0, 0], [1, 1, 1]);
    B(c, 'dark', 0, .88, -1, 2.2, .28, 17.4);
    for (const z of [-6.6, 6.0]) {
      B(c, 'dark', 0, .64, z, 1.70, .31, 2.85);
      for (const dz of [-.9, .9]) for (const side of [-1, 1]) {
        add(c, 'wheel', 'dark', [side * 1.01, .43, z + dz], [.43, .22, .43], [0, 0, Math.PI / 2]);
        add(c, 'wheel', 'steel', [side * 1.14, .43, z + dz], [.19, .035, .19], [0, 0, Math.PI / 2]);
      }
    }
    for (const side of [-1, 1]) {
      B(c, 'accent', side * 1.405, 1.53, -1.5, .035, .29, 16.25);
      const windows = [-8.7, -4.25, -2.45, -.65, 1.15, 2.95, 4.75];
      if (isMiddle) windows.push(8.7);
      if (!doubleDeck) B(c, 'dark', side * 1.408, 2.75, -1.5, .03, 1.17, 16.1);
      for (const z of windows) {
        if (doubleDeck) {
          for (const y of [1.83, 3.37]) {
            B(c, 'dark', side * 1.411, y, z, .035, .79, 1.62);
            B(c, 'glass', side * 1.437, y, z, .028, .65, 1.47);
          }
        } else B(c, 'glass', side * 1.429, 2.76, z, .028, .91, 1.47);
      }
      for (const z of [-6, 6]) {
        B(c, 'dark', side * 1.443, 2.16, z, .055, 2.36, 1.48);
        for (const half of [-1, 1]) {
          // Door leaves slide apart along the car, exposing the dark vestibule.
          const slide = {side, distance: half * .67};
          B(c, 'accent', side * 1.49, 2.16, z + half * .35, .065, 2.21, .68, undefined, slide);
          B(c, 'glass', side * 1.53, 2.73, z + half * .35, .025, .86, .49, undefined, slide);
        }
        B(c, 'steel', side * 1.48, 1.02, z, .20, .09, 1.5);
      }
      if (doubleDeck || articulated) {
        const labelY = doubleDeck ? 2.64 : 1.53;
        const y = doubleDeck ? .88 + (labelY - .88) * deckScale : labelY;
        B(c, 'dark', side * 1.45, labelY, -.6, .055, .38, 1.85);
        add(c, 'lettering', 'lettering', [side * 1.485, y, -.6], [1,1,1], [0, side * Math.PI / 2, 0]);
      }
    }
    if (!isMiddle) {
    if (articulated || doubleDeck) add(c, 'cabMask', 'dark', [0, 0, 0], [1, 1, 1]);
    add(c, 'windshield', 'cab', [0, 0, 0], [1, 1, 1]);
    add(c, 'noseBand', 'accent', [0, 0, 0], [1, 1, 1]);
    // Cab door seams and handles behind the wraparound glass.
    for (const side of [-1, 1]) {
      B(c, 'dark', side * 1.414, 2.33, 6.55, .025, 2.08, .045);
      B(c, 'steel', side * 1.44, 2.05, 6.38, .055, .07, .27);
      B(c, 'dark', side * .48, 2.18, 9.79, .37, .25, .16);
      add(c, 'box', 'lamp', [side * .48, 2.18, 9.88], [.27, .14, .08], [0, 0, 0], null, 1);
      add(c, 'box', 'red', [side * .48, 2.18, 9.88], [.27, .14, .08], [0, 0, 0], null, -1);
    }
    B(c, 'dark', 0, 1.43, 9.81, .78, .33, .09);
    for (const y of [1.32, 1.42, 1.52]) B(c, 'steel', 0, y, 9.87, .67, .025, .04);
    B(c, 'dark', 0, .95, 9.76, .52, .27, .45);
    if (flirt) {
      // FLIRT's broad red lower mask and a single swept windscreen.
      add(c, 'lettering', 'lettering', [0, 2.04, 9.845], [.65,.65,.65]);
      B(c, 'dark', .19, 3.08, 9.17, .035, .035, .72, [.95, .18, 0]);
    }
    }
    // Flexible gangway overlaps the neighbouring car at the inner ends.
    B(c, 'dark', 0, 2.32, -9.94, 1.55, 2.55, .48);
    for (const z of [-10.12, -10.00, -9.88, -9.76]) {
      B(c, 'steel', 0, 3.58, z, 1.58, .055, .045);
      for (const side of [-1, 1]) B(c, 'dark', side * .79, 2.32, z, .075, 2.50, .045);
    }
    if (isMiddle) {
      B(c, 'dark', 0, 2.32, 9.94, 1.55, 2.55, .48);
      for (const z of [9.76, 9.88, 10, 10.12]) {
        B(c, 'steel', 0, 3.58, z, 1.58, .055, .045);
        for (const side of [-1, 1]) B(c, 'dark', side * .79, 2.32, z, .075, 2.50, .045);
      }
    }
    for (const z of [-5.8, -.7, 3.7]) {
      if (flirt && isMiddle && z === -.7) continue;
      B(c, 'steel', 0, 4.00, z, 1.54, .12, 2.25);
      B(c, 'dark', 0, 4.09, z, 1.30, .10, 1.85);
      for (const dz of [-.6, -.2, .2, .6]) B(c, 'steel', 0, 4.15, z + dz, 1.25, .035, .07);
    }
    if (flirt && isMiddle) {
      B(c, 'steel', 0, 4.03, -.7, 1.5, .15, 2.3);
      for (const z of [-1.5, .1]) B(c, 'dark', 0, 4.20, z, .84, .25, .21);
      // A raised diamond pantograph, connected at the roof and contact strip.
      function arm(a, b) {
        const start = new THREE.Vector3(...a), end = new THREE.Vector3(...b);
        const delta = end.clone().sub(start), length = delta.length();
        const rotation = new THREE.Euler().setFromQuaternion(new THREE.Quaternion()
          .setFromUnitVectors(new THREE.Vector3(0, 1, 0), delta.normalize()));
        add(c, 'box', 'steel', start.add(end).multiplyScalar(.5).toArray(),
          [.08, length, .08], [rotation.x, rotation.y, rotation.z]);
      }
      for (const x of [-.32, .32]) {
        arm([x,4.32,-.7], [x,4.95,-1.7]);
        arm([x,4.32,-.7], [x,4.95,.3]);
        arm([x,4.95,-1.7], [x,5.55,-.7]);
        arm([x,4.95,.3], [x,5.55,-.7]);
      }
      B(c, 'dark', 0, 5.58, -.7, 1.55, .08, .16);
    }
  }
  for (const [key, batch] of batches) {
    batch.mesh = new THREE.InstancedMesh(batch.geometry, batch.material, batch.parts.length);
    batch.mesh.name = key;
    batch.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    batch.mesh.frustumCulled = false;
    group.add(batch.mesh);
  }
  group.visible = false;
  let lastOpening = NaN, lastDirection = 0;
  const previous = Array.from({length: carCount}, () => new THREE.Matrix4());
  let initialized = false;
  function update(pose, doorOpen = 0, visible = true, direction = 1) {
    materials.glass.emissiveIntensity = .54 * night() ** 2;
    group.visible = !!visible;
    if (!visible) return;
    const opening = Math.max(0, Math.min(1, doorOpen || 0));
    const travel = direction < 0 ? -1 : 1;
    let changed = !initialized;
    for (let c = 0; c < carCount; c++) {
      const centre = articulated ? (c - 1) * 20 : c ? 10 : -10;
      const back = pose(centre - 6), front = pose(centre + 6);
      // The line between the bogies determines pitch and heading on grades and curves.
      forward.set(front.x - back.x, front.y - back.y, front.z - back.z);
      if (forward.lengthSq() < 1e-8) {
        const p = pose(centre);
        forward.set(Math.sin(p.yaw), 0, Math.cos(p.yaw));
      }
      forward.normalize();
      right.set(forward.z, 0, -forward.x).normalize();
      up.crossVectors(forward, right).normalize();
      if (!c) { forward.negate(); right.negate(); }
      basis.makeBasis(right, up, forward);
      basis.setPosition((front.x + back.x) / 2, (front.y + back.y) / 2, (front.z + back.z) / 2);
      cars[c].copy(basis);
      if (!cars[c].equals(previous[c])) changed = true;
      previous[c].copy(cars[c]);
    }
    if (!changed && opening === lastOpening && travel === lastDirection) return;
    for (const batch of batches.values()) {
      batch.parts.forEach((part, i) => {
        const {car, pos, scale, rot, slide, lamp, local} = part;
        const side = car ? profile.side : -profile.side;
        if (lamp && lamp !== ((car ? 1 : -1) === travel ? 1 : -1)) {
          matrix.multiplyMatrices(cars[car], local).scale(hiddenScale);
        } else if (slide && slide.side === side && opening) {
          dummy.position.set(pos[0], pos[1], pos[2] + slide.distance * opening);
          dummy.rotation.set(...rot);
          dummy.scale.set(...scale);
          dummy.updateMatrix();
          matrix.multiplyMatrices(cars[car], dummy.matrix);
        } else {
          matrix.multiplyMatrices(cars[car], local);
        }
        batch.mesh.setMatrixAt(i, matrix);
      });
      batch.mesh.instanceMatrix.needsUpdate = true;
    }
    initialized = true;
    lastOpening = opening;
    lastDirection = travel;
  }
  function dispose() {
    scene.remove(group);
    for (const batch of batches.values()) batch.mesh.dispose();
    for (const geometry of [body, middle, lettering, box, wheel, ...Object.values(panels)]) geometry.dispose();
    for (const material of Object.values(materials)) material.dispose();
  }
  return {update, dispose, group};
}
