import * as THREE from 'three';
import {surface} from './terrain-palette.js';
import {wetPaving} from './wet-surface.js';

// Compute part (worker-safe): fit one local paving plan to the plaza mesh. Sets the polygon's own UVs and
// returns what paintPlaza draws, with band lines already in plan metres. All spacing is in metres.
export function plazaLayout(geometry, finish, project) {
  geometry.computeBoundingBox();
  const {min, max} = geometry.boundingBox;
  const width = Math.max(0.1, max.x - min.x), depth = Math.max(0.1, max.z - min.z);
  const ox = min.x, oz = min.z;
  const bands = (finish?.bands ?? []).map(band => ({
    material: band.material, width_m: band.width_m,
    lines: band.lines.map(line => line.map(point => {
      const [x, z] = project(point);
      return [x - ox, z - oz];
    })),
  }));
  const pos = geometry.attributes.position;
  const uv = [];
  for (let i = 0; i < pos.count; i++) uv.push((pos.getX(i) - ox) / width, 1 - (pos.getZ(i) - oz) / depth);
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  return {width, depth, slab: finish?.slab_m ?? [1.2, 0.6], bands};
}

// Make part: paint the plan. The mesh clips it at the plaza boundary, including holes.
export function paintPlaza({width, depth, slab, bands}) {
  const scale = Math.min(20, 3072 / Math.max(width, depth));
  const tile = document.createElement('canvas');
  tile.width = Math.ceil(width * scale);
  tile.height = Math.ceil(depth * scale);
  const ctx = tile.getContext('2d');
  ctx.scale(tile.width / width, tile.height / depth);
  ctx.fillStyle = surface.plaza;
  ctx.fillRect(0, 0, width, depth);
  const shades = ['#c5c6c4', '#bfc1bf', '#c4c3bf', '#c2c3c4', '#c7c7c4'];
  let seed = 93;
  for (let row = 0; row * slab[1] < depth; row++) {
    for (let col = -1; col * slab[0] < width; col++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      ctx.fillStyle = shades[seed % shades.length];
      ctx.fillRect((col + 0.5 * (row % 2)) * slab[0], row * slab[1], slab[0] - 0.012, slab[1] - 0.012);
    }
  }
  ctx.lineJoin = 'round';
  for (const band of bands) {
    ctx.strokeStyle = band.material === 'rose-granite' ? surface.graniteInlay : surface.plazaBorder;
    ctx.lineWidth = band.width_m;
    ctx.beginPath();
    for (const line of band.lines) {
      line.forEach(([x, z], index) => {
        if (!index) ctx.moveTo(x, z);
        else ctx.lineTo(x, z);
      });
    }
    ctx.stroke();
  }
  const map = new THREE.CanvasTexture(tile);
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 8;
  const material = new THREE.MeshStandardMaterial({map, side: THREE.DoubleSide, roughness: 0.96});
  material.onBeforeCompile = wetPaving;
  return material;
}

export function plazaMaterial(geometry, finish, project) {
  return paintPlaza(plazaLayout(geometry, finish, project));
}
