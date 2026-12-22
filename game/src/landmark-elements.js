// Elements of a landmark model and their sizes, for the detail tiers (landmark-tiers.js; docs/GEOMETRY-AUDIT.md).
//
// An element is a part of kind box, cylinder, beam, sphere or fascia-letters, or one connected component of a mesh part: a
// mesh part is often a collection of detached pieces (ribs, window frames), and each piece is judged on its own. The size of
// an element is its second-largest extent in its own oriented frame, so a long rail, rib or cornice strip counts as thin:
//   box, sphere        the second-largest of `size`
//   cylinder, cone     the diameter (2 x the larger radius): of (diameter, diameter, height) the second-largest is the diameter
//   beam               the diameter (2 x radius), whatever its length
//   mesh component     the extents of its vertices along their principal axes (3 x 3 covariance, Jacobi), second-largest;
//                      the axis-aligned box when the covariance is degenerate
//   fascia letters     as a mesh component, over the lettering's vertices
// Compute part (worker-safe); no THREE.

export const secondLargest = (a, b, c) => Math.max(Math.min(a, b), Math.min(Math.max(a, b), c));

// The size of a part of a kind whose size follows from its parameters, or null (mesh and fascia-letters need the vertices).
export function partElementSize(part) {
  switch (part.kind) {
    case 'box':
    case 'sphere':
      return secondLargest(Math.abs(part.size[0]), Math.abs(part.size[1]), Math.abs(part.size[2]));
    case 'cylinder':
      return 2 * Math.max(Math.abs(part.top), Math.abs(part.bottom));
    case 'beam':
      return 2 * Math.abs(part.radius);
    default:
      return null;
  }
}

// Eigenvectors of a symmetric 3 x 3 matrix (row-major, 9 numbers) by cyclic Jacobi rotations; returns the three axes as
// [x, y, z] triples.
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

// Second-largest extent of `count` points (x, y, z consecutive in `xyz`; `at`, an array of point numbers, picks and orders
// them, null: points 0..count-1) in the frame of their principal axes; the axis-aligned box if the covariance is degenerate.
export function orientedSecondExtent(xyz, count, at = null) {
  if (!count) return 0;
  let mx = 0, my = 0, mz = 0, x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  for (let k = 0; k < count; k++) {
    const j = (at ? at[k] : k) * 3, x = xyz[j], y = xyz[j + 1], z = xyz[j + 2];
    mx += x; my += y; mz += z;
    if (x < x0) x0 = x;
    if (y < y0) y0 = y;
    if (z < z0) z0 = z;
    if (x > x1) x1 = x;
    if (y > y1) y1 = y;
    if (z > z1) z1 = z;
  }
  const n = count, aabb = secondLargest(x1 - x0, y1 - y0, z1 - z0);
  if (n < 3) return aabb;
  mx /= n; my /= n; mz /= n;
  let xx = 0, xy = 0, xz = 0, yy = 0, yz = 0, zz = 0;
  for (let k = 0; k < count; k++) {
    const j = (at ? at[k] : k) * 3, x = xyz[j] - mx, y = xyz[j + 1] - my, z = xyz[j + 2] - mz;
    xx += x * x; xy += x * y; xz += x * z; yy += y * y; yz += y * z; zz += z * z;
  }
  const trace = xx + yy + zz;
  if (!(trace > 1e-12)) return aabb;
  const axes = principalAxes([xx / n, xy / n, xz / n, xy / n, yy / n, yz / n, xz / n, yz / n, zz / n]);
  const extent = [];
  for (const [ax, ay, az] of axes) {
    let min = Infinity, max = -Infinity;
    for (let k = 0; k < count; k++) {
      const j = (at ? at[k] : k) * 3, d = xyz[j] * ax + xyz[j + 1] * ay + xyz[j + 2] * az;
      if (d < min) min = d;
      if (d > max) max = d;
    }
    extent.push(max - min);
  }
  const size = secondLargest(...extent);
  return Number.isFinite(size) ? size : aabb;
}

// For each vertex, the first vertex at the same position within 1 mm.
function weldMillimetres(xyz, count) {
  const mm = new Float64Array(3 * count);
  for (let i = 0; i < mm.length; i++) mm[i] = Math.round(xyz[i] * 1000);
  let size = 16;
  while (size < 2 * count) size *= 2;
  const slots = new Int32Array(size).fill(-1), weld = new Int32Array(count);
  for (let i = 0; i < count; i++) {
    const x = mm[3 * i], y = mm[3 * i + 1], z = mm[3 * i + 2];
    let slot = Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791);
    slot = (slot ^ slot >>> 15) & size - 1;
    for (;;) {
      const other = slots[slot];
      if (other < 0) { slots[slot] = weld[i] = i; break; }
      if (mm[3 * other] === x && mm[3 * other + 1] === y && mm[3 * other + 2] === z) { weld[i] = other; break; }
      slot = slot + 1 & size - 1;
    }
  }
  return weld;
}

// The connected components of a mesh part: triangles that share a vertex position (equal within 1 mm) are one element.
// `xyz` holds x, y, z per vertex, `faces` three vertex numbers per triangle. Returns {count, triangleElement (Int32Array, the
// element of each triangle, -1 for a triangle with a missing vertex), sizes (Float64Array per element)}.
export function meshElements(xyz, faces) {
  const vertices = Math.floor(xyz.length / 3), triangles = Math.floor(faces.length / 3);
  const weld = weldMillimetres(xyz, vertices);
  const parent = new Int32Array(vertices);
  for (let i = 0; i < vertices; i++) parent[i] = i;
  const find = i => {
    while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; }
    return i;
  };
  const triangleElement = new Int32Array(triangles).fill(-1);
  const valid = t => {
    const a = faces[3 * t], b = faces[3 * t + 1], c = faces[3 * t + 2];
    return a >= 0 && a < vertices && b >= 0 && b < vertices && c >= 0 && c < vertices;
  };
  for (let t = 0; t < triangles; t++) {
    if (!valid(t)) continue;
    const a = weld[faces[3 * t]];
    for (let k = 1; k < 3; k++) {
      const ra = find(a), ro = find(weld[faces[3 * t + k]]);
      if (ro !== ra) parent[ro] = ra;
    }
  }
  // Elements in the order of their first triangle, the vertices of each in the order its triangles use them.
  const elementOf = new Int32Array(vertices).fill(-1), used = new Int32Array(vertices).fill(-1), order = new Int32Array(vertices);
  const sizeOf = [];
  let count = 0, listed = 0;
  for (let t = 0; t < triangles; t++) {
    if (!valid(t)) continue;
    const root = find(weld[faces[3 * t]]);
    if (elementOf[root] < 0) { elementOf[root] = count++; sizeOf.push(0); }
    const element = triangleElement[t] = elementOf[root];
    for (let k = 0; k < 3; k++) {
      const vertex = weld[faces[3 * t + k]];
      if (used[vertex] < 0) { used[vertex] = element; order[listed++] = vertex; sizeOf[element]++; }
    }
  }
  const starts = new Int32Array(count + 1);
  for (let e = 0; e < count; e++) starts[e + 1] = starts[e] + sizeOf[e];
  const members = new Int32Array(listed), next = starts.slice();
  for (let i = 0; i < listed; i++) members[next[used[order[i]]]++] = order[i];
  const sizes = new Float64Array(count);
  for (let e = 0; e < count; e++) sizes[e] = orientedSecondExtent(xyz, sizeOf[e], members.subarray(starts[e], starts[e + 1]));
  return {count, triangleElement, sizes};
}
