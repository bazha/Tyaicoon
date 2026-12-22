// The plain way to build a landmark's geometry, one number at a time: the code of architecture.js and landmark-elements.js
// before it wrote into typed arrays. landmark-geometry.test.js compares the two bit for bit. Not a test (the runner takes
// *.test.js). A change of what a landmark looks like belongs in both.
import * as THREE from 'three';
import {fasciaLetters} from '../src/station-lettering.js';
import {surface} from '../src/terrain-palette.js';
import {LANDMARK_BASE_SHARE, LANDMARK_TIER_SIZES, tierOfSize} from '../src/landmark-tiers.js';
import {partElementSize, secondLargest} from '../src/landmark-elements.js';

function geometryForPart(part) {
  let geometry;
  switch (part.kind) {
    case 'fascia-letters':
      geometry = fasciaLetters(part.text, part.height);
      break;
    case 'mesh':
      geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(part.vertices.flat(), 3));
      geometry.setIndex(part.faces.flat());
      break;
    case 'beam': {
      const start = new THREE.Vector3(...part.start);
      const end = new THREE.Vector3(...part.end);
      const direction = end.clone().sub(start);
      const length = direction.length();
      if (!length) return null;
      geometry = new THREE.CylinderGeometry(part.radius, part.radius, length, part.sides);
      geometry.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(
        new THREE.Vector3(0, 1, 0), direction.divideScalar(length)));
      const midpoint = start.lerp(end, 0.5);
      geometry.translate(midpoint.x, midpoint.y, midpoint.z);
      break;
    }
    case 'box':
      geometry = new THREE.BoxGeometry(...part.size);
      break;
    case 'cylinder':
      geometry = new THREE.CylinderGeometry(part.top, part.bottom, part.height, part.sides);
      break;
    case 'sphere':
      geometry = new THREE.SphereGeometry(0.5, part.sides, Math.max(4, Math.ceil(part.sides / 2)));
      geometry.scale(...part.size);
      break;
    default:
      throw new Error(`Unsupported architectural part: ${part.kind}`);
  }
  if (part.yaw) geometry.rotateY(part.yaw);
  if (part.center) geometry.translate(...part.center);
  return geometry;
}

function principalAxes(m) {
  const a = [...m];
  const v = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  for (let sweep = 0; sweep < 32; sweep++) {
    const off = Math.abs(a[1]) + Math.abs(a[2]) + Math.abs(a[5]);
    if (off < 1e-18) break;
    for (const [p, q] of [[0, 1], [0, 2], [1, 2]]) {
      const apq = a[p * 3 + q];
      if (Math.abs(apq) < 1e-30) continue;
      const theta = (a[q * 3 + q] - a[p * 3 + p]) / (2 * apq);
      const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
      const c = 1 / Math.sqrt(t * t + 1), s = t * c;
      for (let k = 0; k < 3; k++) {
        const akp = a[k * 3 + p], akq = a[k * 3 + q];
        a[k * 3 + p] = c * akp - s * akq;
        a[k * 3 + q] = s * akp + c * akq;
      }
      for (let k = 0; k < 3; k++) {
        const apk = a[p * 3 + k], aqk = a[q * 3 + k];
        a[p * 3 + k] = c * apk - s * aqk;
        a[q * 3 + k] = s * apk + c * aqk;
      }
      for (let k = 0; k < 3; k++) {
        const vkp = v[k * 3 + p], vkq = v[k * 3 + q];
        v[k * 3 + p] = c * vkp - s * vkq;
        v[k * 3 + q] = s * vkp + c * vkq;
      }
    }
  }
  return [0, 1, 2].map(i => [v[i], v[3 + i], v[6 + i]]);
}

export function orientedSecondExtent(xyz, count, at = null) {
  const point = k => (at ? at[k] : k) * 3;
  let n = 0, mx = 0, my = 0, mz = 0;
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let k = 0; k < count; k++) {
    const j = point(k);
    mx += xyz[j]; my += xyz[j + 1]; mz += xyz[j + 2];
    for (let c = 0; c < 3; c++) { lo[c] = Math.min(lo[c], xyz[j + c]); hi[c] = Math.max(hi[c], xyz[j + c]); }
    n++;
  }
  if (!n) return 0;
  const aabb = secondLargest(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
  if (n < 3) return aabb;
  mx /= n; my /= n; mz /= n;
  let xx = 0, xy = 0, xz = 0, yy = 0, yz = 0, zz = 0;
  for (let k = 0; k < count; k++) {
    const j = point(k), x = xyz[j] - mx, y = xyz[j + 1] - my, z = xyz[j + 2] - mz;
    xx += x * x; xy += x * y; xz += x * z; yy += y * y; yz += y * z; zz += z * z;
  }
  const trace = xx + yy + zz;
  if (!(trace > 1e-12)) return aabb;
  const axes = principalAxes([xx / n, xy / n, xz / n, xy / n, yy / n, yz / n, xz / n, yz / n, zz / n]);
  const extent = [];
  for (const [ax, ay, az] of axes) {
    let min = Infinity, max = -Infinity;
    for (let k = 0; k < count; k++) {
      const j = point(k), d = xyz[j] * ax + xyz[j + 1] * ay + xyz[j + 2] * az;
      if (d < min) min = d;
      if (d > max) max = d;
    }
    extent.push(max - min);
  }
  const size = secondLargest(...extent);
  return Number.isFinite(size) ? size : aabb;
}

export function meshElements(vertices, faces) {
  const triangles = Math.floor(faces.length / 3);
  const weld = new Int32Array(vertices.length);
  const seen = new Map();
  for (let i = 0; i < vertices.length; i++) {
    const [x, y, z] = vertices[i];
    const key = `${Math.round(x * 1000)},${Math.round(y * 1000)},${Math.round(z * 1000)}`;
    const first = seen.get(key);
    if (first === undefined) { seen.set(key, i); weld[i] = i; } else weld[i] = first;
  }
  const parent = new Int32Array(vertices.length);
  for (let i = 0; i < parent.length; i++) parent[i] = i;
  const find = i => {
    while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; }
    return i;
  };
  const valid = new Uint8Array(triangles);
  for (let t = 0; t < triangles; t++) {
    const a = faces[3 * t], b = faces[3 * t + 1], c = faces[3 * t + 2];
    if (!(a >= 0 && a < vertices.length && b >= 0 && b < vertices.length && c >= 0 && c < vertices.length)) continue;
    valid[t] = 1;
    for (const other of [b, c]) {
      const ra = find(weld[a]), ro = find(weld[other]);
      if (ro !== ra) parent[ro] = ra;
    }
  }
  const triangleElement = new Int32Array(triangles).fill(-1);
  const elementOf = new Map(), members = [];
  const used = new Map();
  for (let t = 0; t < triangles; t++) {
    if (!valid[t]) continue;
    const root = find(weld[faces[3 * t]]);
    let element = elementOf.get(root);
    if (element === undefined) { element = members.length; elementOf.set(root, element); members.push([]); }
    triangleElement[t] = element;
    for (let k = 0; k < 3; k++) {
      const vertex = weld[faces[3 * t + k]];
      if (!used.has(vertex)) { used.set(vertex, element); members[element].push(vertex); }
    }
  }
  const sizes = new Float64Array(members.length);
  const xyz = new Float64Array(vertices.length * 3);
  vertices.forEach(([x, y, z], i) => { xyz[3 * i] = x; xyz[3 * i + 1] = y; xyz[3 * i + 2] = z; });
  members.forEach((list, element) => { sizes[element] = orientedSecondExtent(xyz, list.length, list); });
  return {count: members.length, triangleElement, sizes};
}

function partSizes(part, piece, triangles) {
  if (part.kind === 'mesh') {
    const {triangleElement, sizes} = meshElements(part.vertices, part.faces.flat());
    const out = new Float64Array(triangles).fill(Infinity);
    for (let t = 0; t < triangles; t++) if (triangleElement[t] >= 0) out[t] = sizes[triangleElement[t]];
    return out;
  }
  const points = piece.getAttribute('position');
  return (part.kind === 'fascia-letters' ? orientedSecondExtent(points.array, points.count) : partElementSize(part)) ?? Infinity;
}

export function landmarkGeometry(spec, project, baseAt, uvOrigin = [0, 0], {dropBelow = 0, tiers = false} = {}) {
  const [originX, originZ] = project(spec.origin);
  const positions = [], colors = [], byFinish = new Map();
  const textured = spec.parts.some(p => p.street_finish);
  const uvs = [];
  const illumination = spec.parts.some(p => p.illumination) ? [] : null;
  const roles = {'window':1,'cool wash':2,'warm wash':3,'warm aperture':4};
  const tierSizes = tiers && !textured ? (Array.isArray(tiers) ? tiers : LANDMARK_TIER_SIZES) : null;
  const tierBy = tierSizes ? new Map() : null;
  for (const part of spec.parts) {
    const piece = geometryForPart(part);
    if (!piece) continue;
    if (dropBelow) {
      piece.computeBoundingBox();
      const size = piece.boundingBox.getSize(new THREE.Vector3());
      if (Math.max(size.x, size.y, size.z) < dropBelow) {
        piece.dispose();
        continue;
      }
    }
    const offset = positions.length / 3;
    const finish = part.street_finish;
    if (!byFinish.has(finish)) byFinish.set(finish, []);
    const indices = byFinish.get(finish);
    const color = new THREE.Color(surface[finish] ?? part.color);
    const points = piece.getAttribute('position');
    for (let i = 0; i < points.count; i++) {
      const x = points.getX(i) + originX, z = points.getZ(i) + originZ;
      positions.push(x, points.getY(i) + baseAt(x, z), z);
      colors.push(color.r, color.g, color.b);
      if (illumination) {
        const sample = part.center || [points.getX(i),points.getY(i),points.getZ(i)];
        illumination.push(roles[part.illumination] || 0,...sample);
      }
      if (textured) uvs.push((x + uvOrigin[0]) / 1.5, (z + uvOrigin[1]) / 1.5);
    }
    const index = piece.getIndex();
    for (let i = 0; i < (index?.count ?? points.count); i++) {
      indices.push(offset + (index ? index.getX(i) : i));
    }
    if (tierBy) {
      if (!tierBy.has(finish)) tierBy.set(finish, []);
      const list = tierBy.get(finish), triangles = (index?.count ?? points.count) / 3;
      const size = partSizes(part, piece, triangles);
      for (let t = 0; t < triangles; t++) list.push(typeof size === 'number' ? size : size[t]);
    }
    piece.dispose();
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  if (illumination) geometry.setAttribute('nightSurface',new THREE.Float32BufferAttribute(illumination,4));
  if (textured) geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  let offset = 0;
  const finishes = [];
  for (const [name, indices] of byFinish) {
    if (textured) geometry.addGroup(offset, indices.length, finishes.length);
    offset += indices.length;
    finishes.push(name ?? null);
  }
  const order = [...byFinish.values()].flat();
  geometry.setIndex(order);
  geometry.computeVertexNormals();
  if (!tierSizes) return {geometry, finishes: textured ? finishes : null};
  // The normals are summed in the original triangle order above, so they do not depend on the tiers; only the index changes.
  // A model keeps its own largest elements whatever their absolute size: everything at least LANDMARK_BASE_SHARE of the
  // model's largest element is base, so a small memorial made only of small pieces never loses its body far away.
  const sizeOf = [...tierBy.values()].flat();
  let largest = 0;
  for (const size of sizeOf) if (Number.isFinite(size) && size > largest) largest = size;
  const tierOf = sizeOf.map(size => (size >= largest * LANDMARK_BASE_SHARE ? 0 : tierOfSize(size, tierSizes)));
  const counts = new Array(tierSizes.length + 1).fill(0);
  for (const tier of tierOf) counts[tier]++;
  if (counts[0] === tierOf.length || tierOf.length * 3 !== order.length) return {geometry, finishes: null, tiers: null};
  const starts = [], sorted = new Array(order.length);
  let run = 0;
  for (const count of counts) { starts.push(run); run += count * 3; }
  for (let t = 0; t < tierOf.length; t++) {
    const at = starts[tierOf[t]];
    starts[tierOf[t]] += 3;
    sorted[at] = order[3 * t]; sorted[at + 1] = order[3 * t + 1]; sorted[at + 2] = order[3 * t + 2];
  }
  geometry.setIndex(sorted);
  return {geometry, finishes: null, tiers: {counts, sizes: tierSizes}};
}
