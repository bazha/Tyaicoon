// SPDX-License-Identifier: GPL-3.0-or-later
// Where two carriageways of different finishes overlap on one level, one of them is drawn and the other is cut at its
// edge. Both lie at the same height, but each follows the ground through its own sample points, so uncut they cross each
// other by centimetres and show as torn triangles. Everything here works in plan (x, z) on [x, y, z, ...] corners; what
// follows the height (texture coordinates) is carried along.

// Streets of the same rank are told apart by the rules after it (strongerRoad).
const ranks = {motorway: 6, trunk: 5, primary: 4, secondary: 3, tertiary: 2, service: 0, pedestrian: 0};
export const roadRank = highway => ranks[highway?.replace(/_link$/, '')] ?? 1;

// Which of two overlapping roads goes on unbroken. In turn: the one that runs through where the other ends; the higher
// class; the better paved finish; the wider; the earlier in the scene. `ends(a, b)`: a stops within b's carriageway.
export function strongerRoad(a, b, ends) {
  const difference = ends(b, a) - ends(a, b) || a.rank - b.rank || a.finish - b.finish || a.width - b.width;
  return difference ? difference > 0 : a.order < b.order;
}

const tiny = 1e-6; // metres in plan: on the line
const speck = 1e-4; // square metres: too small to draw or to cut out
const levels = 1; // metres: a carriageway further above or below is on another level
const cross = (a, b, p) => (b[0] - a[0]) * (p[2] - a[2]) - (b[2] - a[2]) * (p[0] - a[0]);
const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
function area(ring) {
  let sum = 0;
  for (let i = 2; i < ring.length; i++) sum += cross(ring[0], ring[i - 1], ring[i]);
  return sum / 2;
}
export function planBox(points) {
  const box = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, , z] of points) {
    if (x < box[0]) box[0] = x;
    if (z < box[1]) box[1] = z;
    if (x > box[2]) box[2] = x;
    if (z > box[3]) box[3] = z;
  }
  return box;
}
export const boxesMeet = (a, b) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];

// A piece of a strip as convex rings: itself, or the two triangles it is drawn with where a tight bend folds it over.
function convexParts(ring) {
  const turn = Math.sign(area(ring));
  if (ring.every((p, i) => cross(p, ring[(i + 1) % ring.length], ring[(i + 2) % ring.length]) * turn > -tiny)) return [ring];
  const [a, b, c, d] = ring;
  return [[a, b, d], [b, c, d]];
}
// The area a piece of carriageway covers, for cutting others: convex rings turned one way round.
export function stencils(ring) {
  return convexParts(ring).filter(part => Math.abs(area(part)) > speck).map(part => {
    const ring = area(part) > 0 ? part : [...part].reverse();
    return {ring, box: planBox(ring)};
  });
}

// The height a stencil has at `p` on the line through its edge a-b, or null beyond the edge's ends.
function edgeHeight(a, b, p) {
  const dx = b[0] - a[0], dz = b[2] - a[2], squared = dx * dx + dz * dz;
  const t = ((p[0] - a[0]) * dx + (p[2] - a[2]) * dz) / squared, slack = tiny / Math.sqrt(squared);
  return t < -slack || t > 1 + slack ? null : a[1] + (b[1] - a[1]) * Math.min(1, Math.max(0, t));
}
// Splits a convex ring along the line a-b into [inside, outside]. Corners on the edge itself take its height, so the
// cut road meets the other one without a step.
function split(ring, a, b) {
  const long = Math.hypot(b[0] - a[0], b[2] - a[2]);
  const inside = [], outside = [];
  const onEdge = p => [p[0], edgeHeight(a, b, p) ?? p[1], ...p.slice(2)];
  const sides = ring.map(p => cross(a, b, p) / long);
  for (let i = 0; i < ring.length; i++) {
    const j = (i + 1) % ring.length, p = ring[i], d = sides[i], e = sides[j];
    if (Math.abs(d) <= tiny) {
      const q = onEdge(p);
      inside.push(q);
      outside.push(q);
      continue;
    }
    (d > 0 ? inside : outside).push(p);
    if (Math.abs(e) > tiny && d > 0 !== e > 0) {
      const q = onEdge(mix(p, ring[j], d / (d - e)));
      inside.push(q);
      outside.push(q);
    }
  }
  return [inside, outside];
}
const drawn = ring => ring.length > 2 && Math.abs(area(ring)) > speck;
const sameLevel = (a, b) => {
  const mean = ring => ring.reduce((sum, p) => sum + p[1], 0) / ring.length;
  return Math.abs(mean(a) - mean(b)) < levels;
};

// What is left of a convex ring outside one stencil: null when they do not overlap, else convex rings.
function outsideOf(ring, stencil) {
  if (!boxesMeet(planBox(ring), stencil.box) || !sameLevel(ring, stencil.ring)) return null;
  const left = [];
  let rest = ring;
  for (let i = 0; i < stencil.ring.length; i++) {
    const [inside, outside] = split(rest, stencil.ring[i], stencil.ring[(i + 1) % stencil.ring.length]);
    if (!drawn(inside)) return null;
    if (drawn(outside)) left.push(outside);
    rest = inside;
  }
  return left;
}

// Triangles of the strip pieces (corner triples, in the winding of each piece) outside every stencil; null for a piece
// that no stencil touches, so that its caller draws it as it always did.
export function cutPieces(pieces, stencils) {
  const parts = pieces.map(convexParts), cut = cutRings(parts.flat(), stencils);
  return parts.map(rings => {
    const own = cut.splice(0, rings.length);
    return own.some(Boolean) ? own.flatMap((triangles, i) => triangles ?? [rings[i]]) : null;
  });
}
function cutRings(rings, stencils) {
  const pieces = rings.map(ring => {
    let parts = [area(ring) < 0 ? [...ring].reverse() : ring], touched = false;
    for (const stencil of stencils) {
      parts = parts.flatMap(part => {
        const rest = outsideOf(part, stencil);
        if (rest) touched = true;
        return rest ?? [part];
      });
    }
    return touched ? parts : null;
  });
  // A corner of one piece on the edge of another becomes a corner of both: their heights then agree along the edge.
  const corners = pieces.flatMap(parts => parts?.flat() ?? []);
  return pieces.map((parts, i) => parts && parts.flatMap(part => {
    const box = planBox(part).map((v, k) => v + (k < 2 ? -tiny : tiny));
    const near = corners.filter(([x, , z]) => x >= box[0] && x <= box[2] && z >= box[1] && z <= box[3]);
    const ring = part.flatMap((a, k) => {
      const b = part[(k + 1) % part.length], long = Math.hypot(b[0] - a[0], b[2] - a[2]);
      if (long < tiny) return [];
      const along = near.map(p => [((p[0] - a[0]) * (b[0] - a[0]) + (p[2] - a[2]) * (b[2] - a[2])) / long, p])
        .filter(([t, p]) => t > 1e-4 && t < long - 1e-4 && Math.abs(cross(a, b, p)) / long < 1e-5)
        .sort((p, q) => p[0] - q[0]);
      return [a, ...along.filter(([t], j) => !j || t - along[j - 1][0] > 1e-4).map(([, p]) => p)];
    });
    if (area(rings[i]) < 0) ring.reverse();
    if (ring.length === 3) return [ring];
    if (ring.length === 4 && ring.length === part.length) return [[ring[0], ring[1], ring[2]], [ring[0], ring[2], ring[3]]];
    const middle = ring[0].map((_, k) => ring.reduce((sum, p) => sum + p[k], 0) / ring.length);
    return ring.map((p, k) => [middle, p, ring[(k + 1) % ring.length]]);
  }));
}
