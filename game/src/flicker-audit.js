// Finds faces that flicker (docs/QUALITY.md, "Flickering faces"): two nearly parallel triangles of different colour that
// overlap in projection, lie closer together than the depth buffer can tell apart and are both in view. Works on plain
// arrays, so it runs in Node on what landmarkGeometry (architecture.js) returns, without a browser.
import * as THREE from 'three';
import {MeshBVH} from 'three-mesh-bvh';
import {landmarkGeometry} from './architecture.js';

export const FLICKER_GAP_M = 0.01;       // faces farther apart than this are told apart at ordinary viewing distances
const PARALLEL = Math.cos(Math.PI / 180);  // one degree
const CLEAR_M = 0.003;                   // the sight lines start this far above the upper face
const DEPTH_STEPS = 2 ** 24;             // a 24 bit depth buffer

// Two finishes, a colour '#rrggbb' or the name of a texture, that a viewer can tell apart.
export function finishesDiffer(a, b) {
  if (a === b) return false;
  if (![a, b].every(finish => /^#[0-9a-f]{6}$/i.test(finish))) return true;
  return [1, 3, 5].some(k => Math.abs(parseInt(a.slice(k, k + 2), 16) - parseInt(b.slice(k, k + 2), 16)) > 8);
}

// The gap that a 24 bit depth buffer stops telling apart at `distance`, and the reverse, for a near plane in metres.
// Two steps of the buffer: each face is rounded on its own.
export const gapLostAt = (distance, near) => 2 * distance * distance / (near * DEPTH_STEPS);
export const distanceLost = (gap, near) => Math.sqrt(gap * near * DEPTH_STEPS / 2);

// Sight lines, the usual angles of the game camera first: it stands above the ground, so nothing looks up from below the horizon.
const SIGHTS = [];
for (const [tilt, count] of [[25, 8], [55, 6], [5, 8], [90, 1]]) {
  for (let k = 0; k < count; k++) {
    const up = tilt * Math.PI / 180, turn = (k + tilt / 90) * 2 * Math.PI / count;
    SIGHTS.push(new THREE.Vector3(Math.cos(up) * Math.cos(turn), Math.sin(up), Math.cos(up) * Math.sin(turn)));
  }
}

// Clip a convex polygon of [u, v, gap] by the half-plane a*u + b*v + c*gap + d >= 0.
function clip(polygon, a, b, c, d) {
  const out = [];
  for (let i = 0; i < polygon.length; i++) {
    const p = polygon[i], q = polygon[(i + 1) % polygon.length];
    const sp = a * p[0] + b * p[1] + c * p[2] + d, sq = a * q[0] + b * q[1] + c * q[2] + d;
    if (sp >= 0) out.push(p);
    if (sp >= 0 !== sq >= 0) {
      const f = sp / (sp - sq);
      out.push([p[0] + f * (q[0] - p[0]), p[1] + f * (q[1] - p[1]), p[2] + f * (q[2] - p[2])]);
    }
  }
  return out;
}

function areaOf(polygon) {
  let twice = 0;
  for (let i = 0; i < polygon.length; i++) {
    const p = polygon[i], q = polygon[(i + 1) % polygon.length];
    twice += p[0] * q[1] - q[0] * p[1];
  }
  return Math.abs(twice) / 2;
}

function perimeterOf(polygon) {
  return polygon.reduce((sum, p, i) => {
    const q = polygon[(i + 1) % polygon.length];
    return sum + Math.hypot(q[0] - p[0], q[1] - p[1]);
  }, 0);
}

// positions: xyz per vertex, y up, metres; index: three vertices per triangle; paint(t): what triangle t looks like; differ(a, b):
// whether two paints can be told apart (two of one look never flicker against each other); group(t): what it belongs to, for
// the report. `ground`: faces below this level are taken to be buried. Returns one record per pair of groups and paints:
// {groups, paints, gap, area, width, pairs, at, normal, sight, triangles}: the smallest gap (m), the area (m2) and the widest overlap in
// view, with a spot on it, its normal and a direction to look at it from.
export function flickerPairs({positions, index, paint, differ = (a, b) => a !== b, group = () => 0, gap = FLICKER_GAP_M, ground = 0.02, minArea = 1e-4, minWidth = 0.02}) {
  const triangles = index.length / 3;
  if (triangles < 2) return [];
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions instanceof Float32Array ? positions : Float32Array.from(positions), 3));
  geometry.setIndex(new THREE.BufferAttribute(Uint32Array.from(index), 1));
  const bvh = new MeshBVH(geometry, {indirect: true, maxLeafTris: 4});
  const P = geometry.getAttribute('position').array;
  const corner = (t, k, target) => target.fromArray(P, 3 * index[3 * t + k]);
  const normals = new Float64Array(3 * triangles), sizes = new Float64Array(triangles);
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), n = new THREE.Vector3(), m = new THREE.Vector3();
  for (let t = 0; t < triangles; t++) {
    corner(t, 0, a); corner(t, 1, b).sub(a); corner(t, 2, c).sub(a);
    n.crossVectors(b, c);
    sizes[t] = n.length() / 2;
    if (sizes[t] > 0) n.divideScalar(2 * sizes[t]).toArray(normals, 3 * t);
  }
  const box = new THREE.Box3(), u = new THREE.Vector3(), v = new THREE.Vector3(), origin = new THREE.Vector3();
  const ray = new THREE.Ray(), found = new Map();

  // The direction in which a camera sees the spot from the side `out` with nothing standing before it, or null.
  function seen(spot, out) {
    for (const sight of SIGHTS) {
      if (sight.dot(out) < 0.35) continue;  // at a slant this flat it could only peep in under a trim
      ray.origin.copy(spot); ray.direction.copy(sight);
      if (!bvh.raycastFirst(ray, THREE.DoubleSide)) return sight;
    }
    return null;
  }

  for (let t = 0; t < triangles; t++) {
    if (sizes[t] < minArea / 4) continue;
    corner(t, 0, a); corner(t, 1, b); corner(t, 2, c);
    if (Math.max(a.y, b.y, c.y) < ground) continue;
    n.fromArray(normals, 3 * t);
    origin.copy(a);
    u.subVectors(b, a).normalize();
    v.crossVectors(n, u);
    const flat = p => [(p.x - origin.x) * u.x + (p.y - origin.y) * u.y + (p.z - origin.z) * u.z,
      (p.x - origin.x) * v.x + (p.y - origin.y) * v.y + (p.z - origin.z) * v.z,
      (p.x - origin.x) * n.x + (p.y - origin.y) * n.y + (p.z - origin.z) * n.z];
    const own = [flat(a), flat(b), flat(c)];
    box.makeEmpty().expandByPoint(a).expandByPoint(b).expandByPoint(c).expandByScalar(gap);
    const partners = [];
    bvh.shapecast({
      intersectsBounds: bounds => bounds.intersectsBox(box),
      intersectsTriangle: (_, other) => { if (other > t) partners.push(other); return false; },
    });
    const mine = paint(t);
    for (const other of partners) {
      if (sizes[other] < minArea / 4 || !differ(paint(other), mine)) continue;
      m.fromArray(normals, 3 * other);
      if (Math.abs(m.dot(n)) < PARALLEL) continue;
      let shared = [flat(corner(other, 0, new THREE.Vector3())), flat(corner(other, 1, new THREE.Vector3())), flat(corner(other, 2, new THREE.Vector3()))];
      for (let k = 0; k < 3 && shared.length > 2; k++) {
        const p = own[k], q = own[(k + 1) % 3];  // counter-clockwise in (u, v)
        const length = Math.hypot(q[0] - p[0], q[1] - p[1]);
        const nu = -(q[1] - p[1]) / length, nv = (q[0] - p[0]) / length;
        shared = clip(shared, nu, nv, 0, -(nu * p[0] + nv * p[1]));
      }
      if (shared.length > 2) shared = clip(shared, 0, 0, 1, gap);
      if (shared.length > 2) shared = clip(shared, 0, 0, -1, gap);
      if (shared.length < 3) continue;
      const area = areaOf(shared), width = 4 * area / perimeterOf(shared);
      if (!(area > minArea) || width < minWidth) continue;
      const centre = [0, 1, 2].map(k => shared.reduce((sum, p) => sum + p[k], 0) / shared.length);
      const least = shared.some(p => p[2] > 0) && shared.some(p => p[2] < 0) ? 0 : Math.min(...shared.map(p => Math.abs(p[2])));
      const spots = [centre, ...shared.slice(0, 4).map(p => p.map((x, k) => (3 * x + 7 * centre[k]) / 10))];
      let view = null;
      for (const spot of spots) {
        for (const side of [1, -1]) {
          const lift = Math.max(side * spot[2], 0) + CLEAR_M;
          const at = new THREE.Vector3().copy(origin).addScaledVector(u, spot[0]).addScaledVector(v, spot[1]);
          if (at.y < ground) continue;
          const out = new THREE.Vector3().copy(n).multiplyScalar(side);
          const sight = seen(at.clone().addScaledVector(out, lift), out);
          if (sight) { view = {at: at.toArray(), normal: out.toArray(), sight: sight.toArray(), upper: side * spot[2] > 0 ? other : t}; break; }
        }
        if (view) break;
      }
      if (!view) continue;
      const theirs = paint(other), swap = group(other) < group(t);
      const [g0, g1] = swap ? [group(other), group(t)] : [group(t), group(other)];
      const [p0, p1] = swap ? [theirs, mine] : [mine, theirs];
      const key = `${g0}|${g1}|${p0}|${p1}`;
      let record = found.get(key);
      if (!record) found.set(key, record = {groups: [g0, g1], paints: [p0, p1], gap: Infinity, area: 0, width: 0, pairs: 0, at: null, normal: null, triangles: null});
      record.area += area; record.pairs++;
      if (least < record.gap) record.gap = least;
      if (width > record.width) Object.assign(record, {width, triangles: [t, other], ...view});
    }
  }
  geometry.dispose();
  return [...found.values()];
}

// The flickering overlaps inside one landmark model (an `architecture` entry of a tile), groups being part numbers.
export function modelFlicker(spec, options = {}) {
  const positions = [], index = [], owner = [], paints = [];
  spec.parts.forEach((part, k) => {
    const {geometry} = landmarkGeometry({...spec, parts: [part]}, () => [0, 0], () => 0);
    const first = positions.length / 3, points = geometry.getAttribute('position').array, corners = geometry.getIndex().array;
    for (const value of points) positions.push(value);
    for (const corner of corners) index.push(corner + first);
    const paint = part.street_finish ?? part.color;
    for (let t = 0; t < corners.length / 3; t++) { owner.push(k); paints.push(paint); }
    geometry.dispose();
  });
  return flickerPairs({positions, index, paint: t => paints[t], differ: finishesDiffer, group: t => owner[t], ...options});
}
