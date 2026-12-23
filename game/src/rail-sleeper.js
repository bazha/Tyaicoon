// SPDX-License-Identifier: GPL-3.0-or-later
import * as THREE from 'three';

const ENGINE = 20;
const COACH = 24;
const GAP = .45;

export function sleeperLength(cars = 8) {
  if (!Number.isInteger(cars) || cars < 1) throw new RangeError('Expected a positive coach count');
  return ENGINE + cars * (COACH + GAP);
}

// Closed, chamfered body with a shallow arched roof. Local +Z faces the locomotive nose.
function shell(length, half, top) {
  const ring = [
    [-half * .84, .93], [half * .84, .93], [half, 1.22],
    [half, top - .38], [half * .86, top - .14], [half * .48, top],
    [-half * .48, top], [-half * .86, top - .14], [-half, top - .38], [-half, 1.22],
  ];
  const vertices = [], indices = [], n = ring.length;
  for (const z of [-length / 2, length / 2]) for (const [x, y] of ring) vertices.push(x, y, z);
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    indices.push(i, j, i + n, j, j + n, i + n);
  }
  for (let i = 1; i < n - 1; i++) indices.push(0, i + 1, i, n, n + i, n + i + 1);
  const g = new THREE.BufferGeometry();
  g.setIndex(indices);
  g.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
  g.computeVertexNormals();
  return g;
}

/** Instanced, non-boarding diesel and sleeping cars. pose(s) supplies railhead coordinates. */
export function createSleeperTrain(scene, cars = 8) {
  const length = sleeperLength(cars);
  const group = new THREE.Group();
  scene.add(group);
  const geometries = {
    box: new THREE.BoxGeometry(1, 1, 1),
    wheel: new THREE.CylinderGeometry(1, 1, 1, 12),
    coach: shell(COACH, 1.48, 4.12),
    engine: shell(ENGINE, 1.50, 4.55),
  };
  const materials = {};
  for (const [key, color] of Object.entries({
    silver: 0xb9c0c5, roof: 0x717b83, red: 0xc72d39, blue: 0x354b60,
    dark: 0x292f35, steel: 0x67727b, glass: 0x263e50, curtain: 0x9d846c,
    head: 0xffe6af, tail: 0xff3629,
  })) materials[key] = new THREE.MeshStandardMaterial({color, roughness: .65});
  materials.glass.roughness = .24;
  materials.glass.emissive.set(0xffcf88);
  materials.head.emissive.set(0xffda94);
  materials.tail.emissive.set(0xd62212);
  materials.head.emissiveIntensity = 1.2;
  materials.tail.emissiveIntensity = .8;
  const batches = new Map(), centres = [];
  const dummy = new THREE.Object3D();
  function add(car, shape, mat, pos, scale, rotation = [0,0,0]) {
    const key = shape + ':' + mat;
    if (!batches.has(key)) batches.set(key, {shape, mat, parts: []});
    dummy.position.set(...pos);
    dummy.rotation.set(...rotation);
    dummy.scale.set(...scale);
    dummy.updateMatrix();
    batches.get(key).parts.push({car, local: dummy.matrix.clone()});
  }
  const box = (c, mat, x, y, z, a, b, d) => add(c, 'box', mat, [x,y,z], [a,b,d]);
  // The locomotive is at the positive end. Coach spacing includes the gangway.
  for (let c = 0; c <= cars; c++) {
    const loco = c === 0;
    centres.push(loco ? length / 2 - ENGINE / 2 :
      length / 2 - ENGINE - GAP - COACH / 2 - (c - 1) * (COACH + GAP));
    add(c, loco ? 'engine' : 'coach', loco ? 'blue' : 'silver', [0,0,0], [1,1,1]);
    const end = loco ? ENGINE / 2 : COACH / 2;
    box(c, 'dark', 0, .88, 0, 2.15, .28, end * 2 - .7);
    for (const z of [-end + 3.2, end - 3.2]) {
      box(c, 'dark', 0, .66, z, 1.9, .34, 3.15);
      for (const dz of [-1, 1]) for (const side of [-1, 1]) {
        add(c, 'wheel', 'dark', [side * .82,.48,z + dz], [.48,.22,.48], [0,0,Math.PI / 2]);
        add(c, 'wheel', 'steel', [side * .95,.48,z + dz], [.20,.04,.20], [0,0,Math.PI / 2]);
      }
    }
    for (const side of [-1, 1]) {
      const x = side * (loco ? 1.50 : 1.48);
      box(c, 'red', x, 1.62, 0, .045, .32, end * 2 - .3);
      box(c, 'red', x, 1.91, 0, .04, .055, end * 2 - .3);
      if (loco) {
        box(c, 'silver', x, 3.02, 0, .04, .25, 13.2);
        for (const z of [-5,-3,-1,1,3,5]) {
          box(c, 'dark', x * 1.012, 3.57, z, .045, .66, 1.5);
          for (const dz of [-.48,0,.48]) box(c, 'steel', x * 1.03, 3.57, z + dz, .025,.57,.055);
        }
        for (const z of [-8.45,8.45]) {
          box(c, 'dark', x * 1.01, 3.55, z, .045,.79,1.35);
          box(c, 'glass', x * 1.03, 3.55, z, .035,.64,1.18);
          box(c, 'red', x * 1.02, 2.43, z, .045,.52,1.75);
        }
      } else {
        for (let k = 0; k < 10; k++) {
          const z = -8.55 + k * 1.9;
          box(c, 'dark', x * 1.009, 2.91, z, .045,1.07,1.55);
          box(c, 'glass', x * 1.025, 2.91, z, .035,.91,1.38);
          for (const edge of [-1,1]) box(c, 'curtain', x * 1.04, 2.91, z + edge * .56, .025,.84,.13);
        }
        for (const z of [-10.65,10.65]) {
          box(c, 'dark', x * 1.01, 2.27, z, .05,2.50,1.18);
          box(c, 'silver', x * 1.03, 2.27, z, .04,2.36,1.04);
          box(c, 'glass', x * 1.05, 2.92, z, .03,.70,.70);
          box(c, 'steel', x * 1.06, 2.18, z + .37, .04,.09,.19);
          box(c, 'steel', x * 1.04, 1.03, z, .22,.10,1.2);
        }
      }
    }
    for (const z of loco ? [-4,0,4] : [-6,0,6]) {
      const y = loco ? 4.55 : 4.12;
      box(c, 'roof', 0, y + .04, z, 1.45,.12,2.0);
      box(c, 'dark', 0, y + .11, z, 1.18,.05,1.65);
      for (const dz of [-.6,-.2,.2,.6]) box(c, 'steel', 0, y + .15, z + dz, 1.15,.035,.065);
    }
    box(c, 'dark', 0, 2.26, -end - .16, 1.5,2.55,.38);
    if (loco) {
      for (const sign of [-1,1]) {
        for (const x of [-.65,.65]) {
          box(c, 'dark', x, 3.59, sign * (end + .015), 1.05,.82,.055);
          box(c, 'glass', x, 3.59, sign * (end + .05), .91,.68,.035);
          box(c, 'dark', x, 2.24, sign * (end + .03), .48,.33,.10);
          box(c, sign > 0 ? 'head' : 'tail', x, 2.24, sign * (end + .09), .34,.20,.06);
        }
        box(c, 'red', 0, 1.68, sign * (end + .025), 2.55,.34,.06);
      }
      box(c, 'head', 0, 4.22, end + .04, .38,.19,.09);
      box(c, 'dark', 0, .91, end + .20, .52,.26,.45);
    }
    if (c === cars) for (const x of [-.95,.95]) {
      box(c, 'dark', x, 2.12, -end - .02, .38,.34,.09);
      box(c, 'tail', x, 2.12, -end - .08, .25,.21,.06);
    }
  }
  for (const [key, batch] of batches) {
    batch.mesh = new THREE.InstancedMesh(geometries[batch.shape], materials[batch.mat], batch.parts.length);
    batch.mesh.name = key;
    batch.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    batch.mesh.frustumCulled = false;
    group.add(batch.mesh);
  }
  const matrices = centres.map(() => new THREE.Matrix4());
  const forward = new THREE.Vector3(), right = new THREE.Vector3(), up = new THREE.Vector3();
  const matrix = new THREE.Matrix4();
  function update(pose, night = 0) {
    materials.glass.emissiveIntensity = .55 * Math.max(0, Math.min(1, night)) ** 2;
    for (let c = 0; c < centres.length; c++) {
      const s = centres[c], d = c === 0 ? 6.8 : 8.8;
      const back = pose(s - d), front = pose(s + d);
      forward.set(front.x - back.x, front.y - back.y, front.z - back.z);
      if (forward.lengthSq() < 1e-8) {
        const p = pose(s);
        forward.set(Math.sin(p.yaw), 0, Math.cos(p.yaw));
      }
      forward.normalize();
      right.set(forward.z, 0, -forward.x).normalize();
      up.crossVectors(forward, right).normalize();
      matrices[c].makeBasis(right, up, forward);
      matrices[c].setPosition((front.x + back.x) / 2, (front.y + back.y) / 2, (front.z + back.z) / 2);
    }
    for (const batch of batches.values()) {
      batch.parts.forEach(({car, local}, i) => {
        matrix.multiplyMatrices(matrices[car], local);
        batch.mesh.setMatrixAt(i, matrix);
      });
      batch.mesh.instanceMatrix.needsUpdate = true;
    }
  }
  function dispose() {
    scene.remove(group);
    for (const batch of batches.values()) batch.mesh.dispose();
    for (const geometry of Object.values(geometries)) geometry.dispose();
    for (const material of Object.values(materials)) material.dispose();
  }
  return {group, update, dispose, length};
}
