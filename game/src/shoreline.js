// SPDX-License-Identifier: GPL-3.0-or-later
// The shore of a tile's ground (computeTile in geometry.js). The tile's terrain triangles, including coarse HLOD
// parents and refined relief, are cut exactly along the water surface polygons the tile carries (`shorelines`):
// the wet pieces are dropped and every cut edge on the dry side gets a wet-earth face from the visible ground edge
// down below the water. The parcel raster can have multi-metre texels, so it cannot locate the edge of a vector
// water surface; the vector cut keeps the bank in place at every land-cover resolution and HLOD level.
// The water's own faces close only below its surface (hydrography.js), so together they seal the bank whatever
// the height of the ground, and a tile loaded after the water was built brings its own bank.
import * as THREE from 'three';
import {toneAtNight} from './building-light.js';

export const WET_BANK_COLOR = '#5b5646';

export function bankMaterial() {
  const material = new THREE.MeshStandardMaterial({color: WET_BANK_COLOR, roughness: .92, side: THREE.DoubleSide});
  material.onBeforeCompile = shader => toneAtNight(shader);
  return material;
}

const EPS = 1e-6;
const ROW_M = 32;

// A water surface without a level of its own lies this far above the terrain under it (hydrography.js).
export const TERRAIN_WATER_LIFT = .22;
// How far the bank faces reach below the lowest drawn water along their piece of shore.
const BELOW_WATER_M = 1;

// What a tile needs to know about the drawn height of one water surface record (hydrography.js waterSteps `height`),
// kept by tileInfo: its lon/lat bounds and either its profile's lowest point, its plane, or neither (on the terrain).
export function waterSurface({geometry, properties: {level} = {}}) {
  let west = Infinity, south = Infinity, east = -Infinity, north = -Infinity;
  for (const rings of geometry.type === 'MultiPolygon' ? geometry.coordinates : [geometry.coordinates]) {
    for (const ring of rings) for (const [lon, lat] of ring) {
      west = Math.min(west, lon); south = Math.min(south, lat);
      east = Math.max(east, lon); north = Math.max(north, lat);
    }
  }
  const surface = {bbox: [west, south, east, north]};
  // As drawn: a profile with at least one segment, else a plane through `origin`, else the terrain itself.
  const profile = level?.profile ?? [];
  if (profile.some((p, i) => i && (p[0] !== profile[i - 1][0] || p[1] !== profile[i - 1][1]))) {
    surface.low = Math.min(...profile.map(p => p[2]));
  } else if (level?.origin) {
    Object.assign(surface, {origin: level.origin, elevation: level.elevation, east: level.east ?? 0, north: level.north ?? 0});
  }
  return surface;
}

// For each shoreline piece of a tile, a height below the water drawn along it (hydrography.js), for the lower end of
// its bank faces. A plane is lowest at a vertex of the piece's own outline, and a profile never dips below its
// lowest point. Water on the terrain follows heights sampled at its own vertices, so the tile takes the lowest
// terrain it has under and around the piece: the ground mesh and the outline. `surfaces`: waterSurface records;
// `elevation(x, z)` and `ground` (its mesh) in the tile frame, heights above `datum`.
export function shoreFloors(shorelines, surfaces = [], {project, datum = 0, elevation, ground}) {
  const position = ground?.attributes.position, index = ground?.index;
  function lowestTerrain(points, [x0, z0, x1, z1]) {
    let low = Infinity;
    for (const [x, z] of points) low = Math.min(low, elevation?.(x, z) ?? Infinity);
    const count = position ? index?.count ?? position.count : 0;
    for (let i = 0; i < count; i += 3) {
      const a = index ? index.getX(i) : i, b = index ? index.getX(i + 1) : i + 1, c = index ? index.getX(i + 2) : i + 2;
      const ax = position.getX(a), bx = position.getX(b), cx = position.getX(c);
      if (Math.max(ax, bx, cx) < x0 || Math.min(ax, bx, cx) > x1) continue;
      const az = position.getZ(a), bz = position.getZ(b), cz = position.getZ(c);
      if (Math.max(az, bz, cz) < z0 || Math.min(az, bz, cz) > z1) continue;
      low = Math.min(low, position.getY(a), position.getY(b), position.getY(c));
    }
    return low;
  }
  return (shorelines ?? []).map(shape => {
    const lonLat = (shape.type === 'MultiPolygon' ? shape.coordinates : [shape.coordinates]).flat(2);
    const lons = lonLat.map(p => p[0]), lats = lonLat.map(p => p[1]);
    const west = Math.min(...lons), east = Math.max(...lons), south = Math.min(...lats), north = Math.max(...lats);
    const points = lonLat.map(project);
    let low = Infinity, matched = false, onTerrain = false;
    for (const s of surfaces) {
      const [w, so, e, n] = s.bbox;
      if (w > east || e < west || so > north || n < south) continue;
      matched = true;
      if (s.low !== undefined) low = Math.min(low, s.low - datum);
      else if (s.origin) {
        const [ox, oz] = project(s.origin);
        for (const [x, z] of points) low = Math.min(low, s.elevation - datum + (x - ox) * s.east - (z - oz) * s.north);
      } else onTerrain = true;
    }
    // A piece no record covers is taken as water on the terrain, the renderer's default.
    if (onTerrain || !matched) {
      const xs = points.map(p => p[0]), zs = points.map(p => p[1]);
      low = Math.min(low, lowestTerrain(points, [Math.min(...xs), Math.min(...zs), Math.max(...xs), Math.max(...zs)]) + TERRAIN_WATER_LIFT);
    }
    return low - BELOW_WATER_M;
  });
}

// Index by north-south band. A horizontal ray only needs the edges in its band.
// Keep each polygon's parity separate, since adjacent leaves have overlapping halos.
function shoreIndex(shorelines, project, floor) {
  const rows = new Map();
  for (const [n, shape] of shorelines.entries()) {
    const low = Array.isArray(floor) ? floor[n] : floor;
    for (const rings of shape.type === 'MultiPolygon' ? shape.coordinates : [shape.coordinates]) {
      const bands = new Map();
      for (const ring of rings) {
        if (ring.length < 3) continue;
        let [x, z] = project(ring.at(-1));
        for (const point of ring) {
          const [u, v] = project(point);
          const length = Math.hypot(u - x, v - z);
          if (length > EPS) {
            const edge = {x, z, u, v, low, nx: (v - z) / length, nz: (x - u) / length,
              left: Math.min(x, u), right: Math.max(x, u), top: Math.min(z, v), bottom: Math.max(z, v)};
            for (let k = Math.floor(edge.top / ROW_M); k <= Math.floor(edge.bottom / ROW_M); k++) {
              if (!bands.has(k)) bands.set(k, []);
              bands.get(k).push(edge);
            }
          }
          x = u; z = v;
        }
      }
      for (const [k, edges] of bands) {
        if (!rows.has(k)) rows.set(k, []);
        rows.get(k).push(edges);
      }
    }
  }
  return rows;
}

function inside(edges, x, z) {
  let wet = false;
  for (const e of edges) {
    if ((e.z > z) !== (e.v > z) && x < (e.u - e.x) * (z - e.z) / (e.v - e.z) + e.x) wet = !wet;
  }
  return wet;
}

const distance = (e, p) => (p[0] - e.x) * e.nx + (p[2] - e.z) * e.nz;

// Each crossing splits a convex piece into two convex pieces. Interpolate the height,
// normal and texture coordinates on the original triangle, even on a tile boundary.
function split(piece, edge) {
  // A line through a short segment may cut many unrelated pieces in a coarse
  // triangle. Reject it if the finite segment lies outside a side of the piece.
  // Terrain triangles wind upwards, clockwise in X/Z, and splits retain winding.
  for (let i = 0; i < piece.length; i++) {
    const a = piece[i], b = piece[(i + 1) % piece.length];
    const side = (x, z) => (b[0] - a[0]) * (z - a[2]) - (b[2] - a[2]) * (x - a[0]);
    if (side(edge.x, edge.z) > EPS && side(edge.u, edge.v) > EPS) return null;
  }
  const d = piece.map(p => distance(edge, p));
  if (Math.min(...d) >= -EPS || Math.max(...d) <= EPS) return null;
  const left = [], right = [];
  for (let i = 0; i < piece.length; i++) {
    const j = (i + 1) % piece.length, p = piece[i], q = piece[j];
    if (d[i] <= EPS) left.push(p);
    if (d[i] >= -EPS) right.push(p);
    if (Math.min(d[i], d[j]) < -EPS && Math.max(d[i], d[j]) > EPS) {
      const t = d[i] / (d[i] - d[j]);
      const cut = p.map((value, k) => value + t * (q[k] - value));
      left.push(cut);
      right.push(cut);
    }
  }
  return [left, right];
}

// geometry: the tile's ground (position, normal, uv; indexed or not), consumed. shorelines: GeoJSON Polygon or
// MultiPolygon water surfaces, projected with `project`. floor: a height below the water drawn along them, for the
// hidden lower end of the bank faces: one for all, or one per shoreline (shoreFloors). Returns {ground, bank}: the
// dry ground, unindexed, and the bank faces (absent when the tile has no shore).
export function cutShorelines(geometry, shorelines, project, floor) {
  if (!shorelines?.length) return {ground: geometry};
  const rows = shoreIndex(shorelines, project, floor);
  const {position, normal, uv} = geometry.attributes;
  const read = i => [position.getX(i), position.getY(i), position.getZ(i),
    normal.getX(i), normal.getY(i), normal.getZ(i), uv.getX(i), uv.getY(i)];
  const positions = [], normals = [], uvs = [], walls = [];
  // Splitting on every crossing leaves each convex piece entirely wet or
  // entirely dry. Its vertex average is an interior point for the parity test.
  function emit(piece, edges) {
    const x = piece.reduce((sum, p) => sum + p[0], 0) / piece.length;
    const z = piece.reduce((sum, p) => sum + p[2], 0) / piece.length;
    if (rows.get(Math.floor(z / ROW_M))?.some(group => inside(group, x, z))) return;
    for (let i = 2; i < piece.length; i++) for (const p of [piece[0], piece[i - 1], piece[i]]) {
      positions.push(p[0], p[1], p[2]);
      normals.push(p[3], p[4], p[5]);
      uvs.push(p[6], p[7]);
    }
    // Only the dry side owns a wall. It starts exactly on the visible edge and
    // runs down below the water, never up to a separately sampled ground height.
    if (!edges.length) return;
    for (let i = 0; i < piece.length; i++) {
      const a = piece[i], b = piece[(i + 1) % piece.length];
      // A triangle clipped at a tile corner can have two identical vertices.
      if (Math.hypot(Math.fround(a[0]) - Math.fround(b[0]), Math.fround(a[2]) - Math.fround(b[2])) < EPS) continue;
      const mx = (a[0] + b[0]) / 2, mz = (a[2] + b[2]) / 2;
      const shore = edges.find(e => mx >= e.left - EPS && mx <= e.right + EPS && mz >= e.top - EPS && mz <= e.bottom + EPS &&
        Math.abs(distance(e, a)) < EPS && Math.abs(distance(e, b)) < EPS);
      if (!shore) continue;
      const bottom = Math.min(Number.isFinite(shore.low) ? shore.low : Infinity, a[1] - BELOW_WATER_M, b[1] - BELOW_WATER_M);
      walls.push(a[0],a[1],a[2], a[0],bottom,a[2], b[0],b[1],b[2],
        b[0],b[1],b[2], a[0],bottom,a[2], b[0],bottom,b[2]);
    }
  }
  const index = geometry.index;
  for (let i = 0; i < (index?.count ?? position.count); i += 3) {
    const tri = [0, 1, 2].map(j => read(index ? index.getX(i + j) : i + j));
    const [a, b, c] = tri;
    if ((b[0] - a[0]) * (c[2] - a[2]) === (c[0] - a[0]) * (b[2] - a[2])) continue;
    const x0 = Math.min(a[0], b[0], c[0]), x1 = Math.max(a[0], b[0], c[0]);
    const z0 = Math.min(a[2], b[2], c[2]), z1 = Math.max(a[2], b[2], c[2]);
    const edges = [];
    for (let k = Math.floor(z0 / ROW_M); k <= Math.floor(z1 / ROW_M); k++) {
      for (const group of rows.get(k) ?? []) for (const e of group) {
        if (e.right < x0 || e.left > x1 || e.bottom < z0 || e.top > z1) continue;
        // A long edge can be in several bands. Visit it in the first shared one.
        if (k !== Math.floor(Math.max(z0, e.top) / ROW_M)) continue;
        edges.push(e);
      }
    }
    const parts = [tri];
    for (const edge of edges) {
      const count = parts.length;
      for (let j = 0; j < count; j++) {
        const pair = split(parts[j], edge);
        if (!pair) continue;
        parts[j] = pair[0];
        parts.push(pair[1]);
      }
    }
    for (const part of parts) emit(part, edges);
  }
  geometry.dispose();
  const ground = new THREE.BufferGeometry();
  ground.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  ground.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  ground.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  if (!walls.length) return {ground};
  const bank = new THREE.BufferGeometry();
  bank.setAttribute('position', new THREE.Float32BufferAttribute(walls, 3));
  bank.computeVertexNormals();
  return {ground, bank};
}
