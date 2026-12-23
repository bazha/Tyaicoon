// SPDX-License-Identifier: GPL-3.0-or-later
import * as THREE from 'three';

export function createRailPlatform({ scene, profile, pose }) {
  const group = new THREE.Group();
  scene.add(group);
  const side = profile.side === -1 ? -1 : 1;
  const width = Math.max(1, profile.platformWidth ?? 3);
  const height = profile.platformHeight ?? 0.9;
  const positions = [], colors = [], indices = [];
  const palette = {
    concrete: new THREE.Color(0xb7b5ad),
    cap: new THREE.Color(0xd0cdc2),
    fascia: new THREE.Color(0x696b69),
    base: new THREE.Color(0x555957),
    seam: new THREE.Color(0x88877f),
    warning: new THREE.Color(0xc8ad6b),
    stud: new THREE.Color(0xd9bf80)
  };
  function point(z, distance, elevation) {
    const p = pose(z);
    return [p.x + Math.cos(p.yaw) * distance * side, p.y + elevation,
      p.z - Math.sin(p.yaw) * distance * side];
  }
  function quad(a, b, c, d, color) {
    const n = positions.length / 3;
    positions.push(...a, ...b, ...c, ...d);
    for (let i = 0; i < 4; i++) colors.push(color.r, color.g, color.b);
    indices.push(n, n + 1, n + 2, n, n + 2, n + 3);
  }
  function top(z0, z1, a, b, y, color) {
    quad(point(z0, a, y), point(z1, a, y), point(z1, b, y), point(z0, b, y), color);
  }
  function wall(z0, z1, d, y0, y1, color) {
    quad(point(z0, d, y0), point(z1, d, y0), point(z1, d, y1), point(z0, d, y1), color);
  }
  const inner = 1.65, outer = inner + width;
  const bottom = Math.min(-0.15, height - 0.3);
  // Short segments follow curved track and keep the edge continuous.
  for (let z = -44; z < 44; z += 1) {
    top(z, z + 1, inner, outer, height, palette.concrete);
    wall(z, z + 1, inner, bottom, height - 0.16, palette.fascia);
    wall(z, z + 1, outer, bottom, height - 0.16, palette.base);
    wall(z, z + 1, inner, height - 0.16, height, palette.cap);
    wall(z, z + 1, outer, height - 0.16, height, palette.cap);
    top(z, z + 1, inner, inner + 0.12, height + 0.012, palette.cap);
    top(z, z + 1, outer - 0.10, outer, height + 0.012, palette.cap);
  }
  for (const z of [-44, 44]) {
    quad(point(z, inner, bottom), point(z, outer, bottom),
      point(z, outer, height), point(z, inner, height), palette.fascia);
  }
  // Expansion joints sit just above the slab and stop at its caps.
  for (let z = -40; z < 44; z += 4) {
    top(z, z + 0.018, inner + 0.12, outer - 0.10, height + 0.009, palette.seam);
  }
  // Modular tactile paving, inset from the platform edge.
  const strip = Math.min(0.35, width * 0.30);
  const stripStart = inner + 0.16;
  for (let z = -43.8; z + 0.7 <= 44; z += 0.95) {
    top(z, z + 0.7, stripStart, stripStart + strip, height + 0.018, palette.warning);
    // Low raised rectangular studs read as tactile paving at gameplay scale.
    for (let row = 0; row < 2; row++) {
      for (let col = 0; col < 4; col++) {
        const d = stripStart + strip * (row + 0.5) / 2;
        const t = z + 0.09 + col * 0.17;
        top(t, t + 0.045, d - strip * 0.11, d + strip * 0.11,
          height + 0.026, palette.stud);
      }
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setIndex(indices);
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.computeVertexNormals();
  const material = new THREE.MeshStandardMaterial({
    vertexColors: true, roughness: 0.92, side: THREE.DoubleSide
  });
  // Treat the active boarding surface as a cleared path.
  material.defines.SNOW_CLEARED = 1;
  const mesh = new THREE.Mesh(geometry, material);
  mesh.receiveShadow = true;
  group.add(mesh);
  return { group, dispose() {
    scene.remove(group);
    geometry.dispose();
    material.dispose();
  } };
}
