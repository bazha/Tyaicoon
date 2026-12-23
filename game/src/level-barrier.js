// SPDX-License-Identifier: GPL-3.0-or-later
import * as THREE from 'three';
import {crossingRoad} from './level-traffic.js';

// Local x follows the road; local z is to the right of travel toward +x.
// A half barrier closes only the inbound half of each approach.
export function createLevelBarrier({ scene, model, site }) {
  const group = new THREE.Group();
  group.name = 'Level crossing ' + site.id;
  group.position.set(site.x, 0, site.z);
  group.rotation.y = Math.atan2(-site.dz, site.dx);
  scene.add(group);
  const yaw = group.rotation.y;
  const cos = Math.cos(yaw), sin = Math.sin(yaw);
  const ground = (x, z) => model.elevation(site.x + cos*x + sin*z, site.z - sin*x + cos*z);
  const materials = {
    concrete: new THREE.MeshStandardMaterial({ color: 0xaaa79c, roughness: 1 }),
    steel: new THREE.MeshStandardMaterial({ color: 0x777e80, metalness: 0.48, roughness: 0.65 }),
    dark: new THREE.MeshStandardMaterial({ color: 0x272d30, roughness: 0.8 }),
    white: new THREE.MeshStandardMaterial({ color: 0xf0ede2, roughness: 0.68 }),
    red: new THREE.MeshStandardMaterial({ color: 0xb83229, roughness: 0.66 }),
    yellow: new THREE.MeshStandardMaterial({ color: 0xe9a936, roughness: 0.72 }),
    lens0: new THREE.MeshStandardMaterial({ color: 0x661914, emissive: 0xff2411 }),
    lens1: new THREE.MeshStandardMaterial({ color: 0x661914, emissive: 0xff2411 }),
    panel: new THREE.MeshStandardMaterial({ color: 0x686966, roughness: 0.91 }),
    groove: new THREE.MeshStandardMaterial({ color: 0x303333, roughness: 0.95 }),
    rail: new THREE.MeshStandardMaterial({ color: 0xaab0af, metalness: 0.7, roughness: 0.28 }),
    paint: new THREE.MeshStandardMaterial({ color: 0xe7e2d4, roughness: 0.88 })
  };
  for (const kind of ['panel', 'groove', 'rail', 'paint']) materials[kind].defines.SNOW_CLEARED = 1;
  // Keep the crossing in the optional rail bundle. Each shape and finish
  // needs one draw per moving group, even for long striped arms.
  function batch(parent, make) {
    const parts = new Map();
    function add(kind, shape, x, y, z, a, b, c, rx, rz) {
      const key = kind + '/' + shape;
      if (!parts.has(key)) parts.set(key, {kind, shape, transforms:[]});
      parts.get(key).transforms.push(new THREE.Matrix4().compose(
        new THREE.Vector3(x, y, z),
        new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, 0, rz)),
        new THREE.Vector3(a, b, c)));
    }
    const box = (k, x, y, z, a, b, c, rx = 0) => add(k, 'box', x, y, z, a, b, c, rx, 0);
    const cylinder = (k, x, y, z, r, h, alongX = false) =>
      add(k, 'cylinder', x, y, z, r, h, r, 0, alongX ? Math.PI/2 : 0);
    make({ box, cylinder });
    for (const {kind,shape,transforms} of parts.values()) {
      const geometry = shape === 'box' ? new THREE.BoxGeometry() : new THREE.CylinderGeometry(1,1,1,12);
      const mesh = new THREE.InstancedMesh(geometry, materials[kind], transforms.length);
      transforms.forEach((transform, i) => mesh.setMatrixAt(i,transform));
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      parent.add(mesh);
    }
  }
  const arms = [];
  const half = site.barrier === 'half';
  const width = Math.max(2, site.width);
  const pivotX = Math.max(1, site.stop - 3.5);
  for (const side of [-1, 1]) {
    const x = side * pivotX, z = -side * (width/2 + 0.38);
    const y = ground(x, z);
    batch(group, ({ box, cylinder }) => {
      // Crossbuck on a galvanized post facing approaching traffic.
      const signZ = z - side * 1.6;
      box('concrete', x, y + 0.04, signZ, 0.48, 0.16, 0.48);
      cylinder('steel', x, y + 1.5, signZ, 0.065, 3.0);
      for (const angle of [-Math.PI/4, Math.PI/4]) {
        box('red', x + side*0.075, y + 2.85, signZ, 0.09, 0.19, 1.22, angle);
        box('white', x + side*0.13, y + 2.85, signZ, 0.04, 0.125, 1.11, angle);
      }
      if (!half) return;
      box('concrete', x, y + 0.05, z, 0.65, 0.22, 0.65);
      box('yellow', x, y + 0.63, z, 0.42, 1.05, 0.42);
      box('dark', x, y + 1.12, z, 0.45, 0.19, 0.46);
      box('dark', x, y + 2.03, signZ, 0.14, 0.25, 0.92);
      for (const [i, offset] of [-0.29, 0.29].entries()) {
        cylinder('dark', x + side*0.13, y + 2.12, signZ + offset, 0.19, 0.26, true);
        cylinder('lens' + i, x + side*0.27, y + 2.12, signZ + offset, 0.13, 0.025, true);
      }
    });
    if (half) {
      const arm = new THREE.Group();
      arm.position.set(x, y + 1.15, z);
      group.add(arm);
      const inward = side;
      const length = width/2 + 0.30;
      batch(arm, ({ box }) => {
        box('steel', 0, 0, -inward*0.24, 0.18, 0.19, 0.65);
        box('dark', 0, 0, -inward*0.48, 0.23, 0.24, 0.22);
        box('white', 0, 0, inward*length/2, 0.12, 0.15, length);
        for (let d = 0.18; d < length; d += 0.65) {
          const len = Math.min(0.30, length-d);
          box('red', 0, 0, inward*(d+len/2), 0.126, 0.156, len);
        }
      });
      arms.push({ arm, inward });
    }
  }
  // The mapped road is already drawn at ground + 0.62 m. Overlay the crossing
  // panels and rail heads just above it, following the terrain at every vertex.
  const surfaces = new Map();
  function strip(kind, a, b, point, lift, zMin = -width/2, zMax = width/2) {
    if (point(0, b) < point(0, a)) [a, b] = [b, a];
    if (!surfaces.has(kind)) surfaces.set(kind, { positions: [], indices: [] });
    const { positions, indices } = surfaces.get(kind);
    const count = Math.max(1, Math.ceil((zMax-zMin) / 0.7));
    const first = positions.length / 3;
    for (let i = 0; i <= count; i++) {
      const z = zMin + (zMax-zMin)*i/count;
      for (const offset of [a, b]) {
        const x = point(z, offset);
        positions.push(x, ground(x, z) + lift, z);
      }
      if (i) {
        const k = first + i*2;
        indices.push(k-2, k, k-1, k-1, k, k+1);
      }
    }
  }
  for (const rail of site.rails ?? []) {
    const tx = rail.dx*site.dx + rail.dz*site.dz;
    const tz = -rail.dx*site.dz + rail.dz*site.dx;
    // At very shallow angles the crossing has no useful finite road section.
    if (Math.abs(tz) < 0.15) continue;
    const point = (z, offset) => rail.along + (offset + tx*z)/tz;
    const gauge = (site.gaugeMm ?? 1520) / 1000;
    strip('panel', -gauge/2-0.42, gauge/2+0.42, point, 0.69);
    for (let z = -width/2 + 1.2; z < width/2-0.05; z += 1.2) {
      strip('groove', -gauge/2-0.42, gauge/2+0.42, point, 0.697, z, z+0.018);
    }
    for (const side of [-1, 1]) {
      const head = side*gauge/2;
      const groove = head - side*0.095;
      strip('groove', groove-0.055, groove+0.055, point, 0.704);
      strip('rail', head-0.038, head+0.038, point, 0.725);
    }
  }
  // Stop bars occupy the inbound lane only.
  for (const side of [-1, 1]) {
    const z0 = side < 0 ? 0 : -width/2;
    const z1 = side < 0 ? width/2 : 0;
    // Subdivide across the lane so the paint follows crossfall.
    const count = Math.max(1, Math.ceil((z1-z0)/0.7));
    if (!surfaces.has('paint')) surfaces.set('paint', { positions: [], indices: [] });
    const { positions, indices } = surfaces.get('paint');
    const first = positions.length/3;
    for (let i = 0; i <= count; i++) {
      const z = z0 + (z1-z0)*i/count;
      for (const x of [side*site.stop-0.15, side*site.stop+0.15]) {
        positions.push(x, ground(x,z)+0.655, z);
      }
      if (i) {
        const k = first+i*2;
        indices.push(k-2,k,k-1,k-1,k,k+1);
      }
    }
  }
  // Some coarse tiles omit the approach surface. Fill only a reviewed
  // stretch beneath the detailed road (0.62 m) and the rail panels.
  if (site.approachSurface) {
    const road = crossingRoad(site, p=>model.project(p));
    if (road) {
      materials.approach = new THREE.MeshStandardMaterial({color:0x34363e,roughness:.96});
      materials.approach.defines.SNOW_CLEARED = 1;
      const positions=[], indices=[];
      const points=[];
      for (let i=1; i<road.points.length; i++) {
        const a=road.points[i-1], b=road.points[i];
        const steps=Math.ceil(Math.hypot(b[0]-a[0],b[1]-a[1])/2);
        for (let j=0; j<steps; j++) points.push(a.map((v,k)=>v+(b[k]-v)*j/steps));
      }
      points.push(road.points.at(-1));
      points.forEach(([x,z],i)=>{
        const a=points[i-1]??points[i], b=points[i+1]??points[i];
        const dx=b[0]-a[0], dz=b[1]-a[1], length=Math.hypot(dx,dz)||1;
        for (const side of [-1,1]) {
          const offset=side*width/2/length;
          const px=x-dz*offset-site.x, pz=z+dx*offset-site.z;
          const u=px*site.dx+pz*site.dz, v=pz*site.dx-px*site.dz;
          positions.push(u,ground(u,v)+.58,v);
        }
        const k=i*2;
        if (i) indices.push(k-2,k-1,k,k-1,k+1,k);
      });
      surfaces.set('approach',{positions,indices});
    }
  }
  for (const [kind, { positions, indices }] of surfaces) {
    const geometry = new THREE.BufferGeometry();
    geometry.setIndex(indices);
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.computeVertexNormals();
    const mesh = new THREE.Mesh(geometry, materials[kind]);
    mesh.receiveShadow = true;
    group.add(mesh);
  }
  function update({ arm = 0, warning = false, time = 0 } = {}) {
    const closed = Math.max(0, Math.min(1, arm));
    for (const item of arms) {
      item.arm.rotation.x = -item.inward * (1-closed) * Math.PI/2;
    }
    const phase = ((Math.floor(time * 2) % 2) + 2) % 2;
    materials.lens0.emissiveIntensity = warning && phase === 0 ? 2.3 : 0;
    materials.lens1.emissiveIntensity = warning && phase === 1 ? 2.3 : 0;
  }
  update();
  return { group, update, dispose() {
    scene.remove(group);
    group.traverse(object => { if (object.isInstancedMesh) object.dispose(); if (object.isMesh) object.geometry.dispose(); });
    Object.values(materials).forEach(material => material.dispose());
  } };
}
