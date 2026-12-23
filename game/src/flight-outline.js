// SPDX-License-Identifier: GPL-3.0-or-later
// The ground a parked aircraft covers: fuselage, both wings and tailplane as convex shapes, at the pose of its stand. Two
// stands whose nose-wheel stops are far apart can still turn their aircraft towards each other, so a distance between
// stops alone does not say whether both can be used. Pure arithmetic; the planform fractions are estimates (airframe-service.js).
import {TAILPLANE_DEPTH, TAILPLANE_HALF_SPAN, WING_ROOT_LEADING, WING_TIP_TRAILING, resolveAirframe} from './airframe-service.js';

const WING_TIP_LEADING = .52, WING_ROOT_TRAILING = .5;   // the other two of WING_FRACTIONS in harness/airfield_stands.py
// Free ground between two parked aircraft. Small on purpose: neighbouring stands are mapped as close as 37 m for a 36 m span.
export const PARKED_CLEARANCE_M = 1;

const finite = Number.isFinite;
export const hasPose = stand => Array.isArray(stand?.stop) && stand.stop.every(finite) && finite(stand.heading_deg);

// Convex shapes [[x, z], ...] in scene metres. `span` may exceed that of the drawn airframe for a type that is drawn as another.
export function parkedOutline(type, stand, span = 0) {
  const a = resolveAirframe(type), nose = a.noseGear * a.length, half = Math.max(a.span, span) / 2, body = a.diameter / 2;
  const h = stand.heading_deg * Math.PI / 180, sin = Math.sin(h), cos = Math.cos(h), [x, z] = stand.stop;
  // `s` is the fraction of the length behind the nose, `l` metres to the left.
  const at = (s, l) => { const f = nose - s * a.length; return [x + f * sin - l * cos, z - f * cos - l * sin]; };
  const wing = side => [at(WING_ROOT_LEADING, 0), at(WING_TIP_LEADING, side * half), at(WING_TIP_TRAILING, side * half), at(WING_ROOT_TRAILING, 0)];
  const tail = TAILPLANE_HALF_SPAN * a.span;
  return [
    [at(0, body), at(0, -body), at(1, -body), at(1, body)], wing(1), wing(-1),
    [at(1 - TAILPLANE_DEPTH, tail), at(1 - TAILPLANE_DEPTH, -tail), at(1, -tail), at(1, tail)],
  ];
}

const cross = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
function toEdge(p, a, b) {
  const dx = b[0] - a[0], dz = b[1] - a[1], u = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dz) / (dx * dx + dz * dz || 1)));
  return Math.hypot(p[0] - a[0] - u * dx, p[1] - a[1] - u * dz);
}
function contains(shape, p) {
  let sign = 0;
  for (let i = 0; i < shape.length; i++) {
    const side = Math.sign(cross(shape[i], shape[(i + 1) % shape.length], p));
    if (side && sign && side !== sign) return false;
    sign ||= side;
  }
  return true;
}
function shapeGap(a, b) {
  if (contains(a, b[0]) || contains(b, a[0])) return 0;
  let gap = Infinity;
  for (let i = 0; i < a.length; i++) for (let j = 0; j < b.length; j++) {
    const p = a[i], q = a[(i + 1) % a.length], r = b[j], s = b[(j + 1) % b.length];
    if (cross(p, q, r) * cross(p, q, s) < 0 && cross(r, s, p) * cross(r, s, q) < 0) return 0;
    gap = Math.min(gap, toEdge(p, r, s), toEdge(r, p, q));
  }
  return gap;
}
// The free ground between two outlines in metres, 0 when they touch or overlap.
export function outlineGap(a, b) {
  let gap = Infinity;
  for (const p of a) for (const q of b) if (!(gap = Math.min(gap, shapeGap(p, q)))) return 0;
  return gap;
}
