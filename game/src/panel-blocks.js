// SPDX-License-Identifier: GPL-3.0-or-later
import * as THREE from 'three';
import {compactApartmentHead, panelEntrances} from './panel-entrances.js';

export const panelBays = {
  'panel-balcony': 2.95, 'panel-loggia': 3.2, 'panel-relief': 3.1,
  'panel-tower': 3.2, 'panel-renovated': 3.15,
};
export const apartmentEntranceFamilies = new Set(['brick', 'plaster', 'rendered', 'panel']);

// The existing 384 x 128 layer holds one floor. Each opening fits inside one
// 128 px light cell, including the two narrower pieces in the last cell.
const windowBay = [2, 126], balcony = [130, 254], screen = [258, 329], landing = [333, 381];
const concrete = [5, 17], reversedWindow = [windowBay[1], windowBay[0]];
// Crop at a mullion to get wider panes without a second texture or light cell.
const widePanes = [134, 221], wideEarlyPanes = [134, 204];
// Two framed panes from the apartment cell. The windscreen and the window
// behind it share a light switch, including on survey cuts through the glass.
const halfWindow = [26, 102], halfEarly = [23, 79], halfTower = [21, 74];

function concreteJoints(rect, wall) {
  let noise = new THREE.Color(wall).getHex();
  // Fine aggregate, seam sealant and a slightly dirty drip edge.
  for (let i = 0; i < 980; i++) {
    noise = (Math.imul(noise, 1664525) + 1013904223) >>> 0;
    rect(noise % 384, (noise >>> 12) % 128, 1 + (noise >>> 31), 1, noise & 256 ? '#45342034' : '#fffbe938');
  }
  rect(0, 0, 384, 2, '#4e4c4678');
  rect(0, 2, 384, 1, '#fffde485');
  rect(0, 125, 384, 3, '#4c4a432d');
  for (const x of [2, 130, 258, 333]) {
    rect(x, 0, 1.7, 128, '#554f4689');
    rect(x + 2, 0, 1, 128, '#fff6db91');
  }
}

export function paintPanels(ctx, rect, family, wall, accent, plastered = false) {
  const early = family === 'panel-balcony', relief = family === 'panel-relief';
  const tower = family === 'panel-tower', renovated = family === 'panel-renovated';
  const frame = early ? '#e2ded1' : renovated ? '#eef0ed' : '#e8e7de';
  if (!renovated && !plastered) concreteJoints(rect, wall);
  // Gradients write the night mask. Frames, parapets and grille shadows remain solid.
  function glass(x, y, w, h, panes, trim) {
    if (plastered && (x < 128 || x >= 332)) {
      // Narrow painted reveals on the matte field. Leave the strip sampled
      // by the blank gables untouched, even next to wide tower windows.
      const left = Math.max(18, x - 6);
      rect(left, y - 7, x + w + 6 - left, h + 15, '#fffdf53d');
      rect(left, y - 5, x + w + 4 - left, h + 10, '#55534e30');
      rect(x - 3, y + h + 6, w + 7, 2, '#4f4d4324');
    } else rect(x - 4, y - 5, w + 9, h + 13, '#37302a61');
    rect(x - 2, y - 3, w + 5, h + 7, '#494943');
    rect(x, y, w, h, trim);
    for (let i = 0; i < panes; i++) {
      const l = x + 3 + i * (w - 3) / panes, span = (w - 3) / panes - 3;
      const tint = ctx.createLinearGradient(0, y, 0, y + h);
      tint.addColorStop(0, '#41484f');
      tint.addColorStop(.24, ['#a7afb3', '#879195', '#99a2a9', '#959a9b'][i % 4]);
      tint.addColorStop(.64, i === 0 ? '#939c9e' : '#79868d');
      tint.addColorStop(.75, '#5e696e');
      tint.addColorStop(1, '#454c51');
      rect(l, y + 3, span, h - 6, tint);
      rect(l, y + 3, span, 5, '#141d253c');
      if (!i) {
        rect(l, y + 3, span * .28, h - 6, '#f2e7ca55');
        rect(l + span * .15, y + 3, 1, h - 6, '#ddd2b27a');
      }
    }
    rect(x - 3, y + h, w + 7, 2, '#e1ded2');
    rect(x - 4, y + h + 3, w + 8, 3, '#211e1a47');
  }
  if (renovated) {
    // Insulation covers the joints. Carry the stair colour down the balcony
    // spandrels, with a continuous aluminium frame across each storey.
    glass(26, 27, 76, 64, 2, frame);
    rect(128, 0, 128, 128, accent);
    glass(132, 4, 120, 77, 4, frame);
    for (let x = 132; x < 254; x += 30) rect(x, 81, 2, 47, '#c7cac8');
    rect(128, 124, 128, 4, '#697174');
    rect(256, 0, 75, 128, accent);
    glass(269, 2, 49, 122, 2, frame);
    for (const y of [41, 83]) rect(269, y, 49, 3, frame);
    rect(332, 0, 52, 128, accent);
    glass(338, 27, 40, 64, 2, frame);
    return;
  }
  if (tower) glass(21, 28, 102, 61, 4, frame);
  else glass(early ? 23 : 26, 27, early ? 83 : 76, 64, early ? 3 : 2, frame);
  if (early) rect(24, 45, 28, 2, frame);
  // A glazed upper half and a concrete breast. Open balconies reuse only the breast.
  rect(128, 0, 128, 83, '#32393b');
  glass(133, 5, 118, 73, early ? 5 : 4, early ? '#c1bdb5' : frame);
  rect(128, 0, 128, 10, '#211f2150');
  // Opening light in the end pane and a shaded reveal under the slab.
  rect(133, 22, early ? 25 : 31, 2, early ? '#c1bdb5' : frame);
  rect(133, 10, 118, 3, '#222a333b');
  // Keep the original parapet profile under a coat of paint.
  rect(128, 80, 128, 48, wall);
  rect(128, 80, 128, 48, '#24252412');
  rect(128, 80, 128, 4, '#545457');
  rect(128, 84, 128, 3, '#f8f6df90');
  rect(128, 87, 128, 5, '#302d2848');
  if (relief) {
    // Moulded concrete ribs taper to a point under the sill.
    for (let x = 132; x < 252; x += 15) {
      for (let j = 0; j < 6; j++) {
        const w = 7 - j;
        rect(x + 7 - w, 90 + j * 5, w, 5, '#ffffff63');
        rect(x + 7, 90 + j * 5, w, 5, '#25262355');
      }
    }
  } else if (plastered) {
    rect(128, 88, 128, 2, '#faf9f431');
    rect(128, 119, 128, 3, '#4a494724');
  } else {
    const pitch = early ? 5 : 8;
    for (let x = 130; x < 254; x += pitch) rect(x, 89, 1, 33, early ? '#635d552e' : '#fff7df35');
    if (!early) for (let y = 93; y < 123; y += 7) rect(130, y, 124, 1, '#5e564b2b');
  }
  rect(128, 122, 128, 4, '#e4dfd1');
  rect(128, 126, 128, 2, '#434744');
  if (tower) {
    // The escape landing is open in front of a glazed stairwell. Its rails
    // and floor edge must also occlude the light mask behind them.
    rect(256, 0, 75, 128, '#3e4343');
    glass(269, 12, 47, 98, 2, '#a9aaa4');
    rect(256, 63, 75, 5, '#434443');
    for (let x = 260; x < 330; x += 7) rect(x, 68, 2, 49, '#535655');
    rect(256, 117, 75, 11, wall);
    glass(339, 28, 38, 61, 2, frame);
    return;
  }
  // Stagger the slots of the precast stair screen. A painted recess avoids a
  // separate mesh for each hole in a nine-storey flight.
  rect(256, 0, 75, 128, wall);
  rect(256, 0, 75, 128, '#ffffff24');
  for (let row = 0; row < 7; row++) {
    for (let x = 260, col = 0; x < 326; col++) {
      const w = [4, 8, 4, 4, 10, 5][(row * 2 + col) % 6];
      if (x + w > 328) break;
      rect(x, 3 + row * 18, w, 13, '#636568');
      rect(x, 3 + row * 18, w, 4, '#343a3b');
      rect(x, 16 + row * 18, w, 1, '#f4f0e2');
      x += w + 3;
    }
  }
  rect(332, 0, 52, 128, plastered ? wall : relief ? '#eeeadd' : '#86857d');
  if (plastered) rect(332, 0, 52, 128, '#292d3024');
  glass(338, 42, 40, 35, 2, frame);
}

// A point block has one escape stair. On a stepped plan prefer an inset
// span so that mapped projections can keep their enclosed loggias.
function towerStair(sides, axis, projections, stepped, highTower) {
  let preferred = -1, longest = -1;
  sides.forEach((edge, i) => {
    const length = edge.length();
    if (length < 2.7) return;
    if (longest < 0 || length > sides[longest].length()) longest = i;
    const end = Math.abs(edge.dot(axis)) < .6 * length;
    if (stepped ? projections[i] : end !== highTower) return;
    if (preferred < 0 || length > sides[preferred].length()) preferred = i;
  });
  return preferred < 0 ? longest : preferred;
}

// Survey points can split a straight facade into several edges. Plan the bays
// across the full side but draw each edge on the original eave and plinth.
function straightFronts(ring) {
  const corners = [];
  for (let i = 0; i < ring.length; i++) {
    const a = ring[(i + ring.length - 1) % ring.length], b = ring[i], c = ring[(i + 1) % ring.length];
    const before = b.clone().sub(a), after = c.clone().sub(b);
    if (before.dot(after) <= 0 || Math.abs(before.cross(after)) > .02 * a.distanceTo(c)) corners.push(i);
  }
  if (corners.length < 3 || corners.length === ring.length) return null;
  const outline = [], spans = [];
  function addRun(first, last) {
    const delta = ring[last].clone().sub(ring[first]), length = delta.length();
    if (!length) return false;
    const along = delta.normalize();
    let start = 0;
    for (let i = first; i !== last; i = (i + 1) % ring.length) {
      const next = (i + 1) % ring.length;
      const offset = ring[next].clone().sub(ring[first]);
      const end = next === last ? length : offset.dot(along);
      // A sequence of small bends can still form a real curve.
      if (Math.abs(offset.cross(along)) > .02 || end <= start) return false;
      spans[i] = {side:outline.length, start, end, length};
      start = end;
    }
    outline.push(ring[first]);
    return true;
  }
  for (let side = 0; side < corners.length; side++) {
    const first = corners[side], last = corners[(side + 1) % corners.length];
    if ((first + 1) % ring.length !== last && addRun(first, last)) continue;
    // Keep genuine returns and curves without losing other straight runs.
    for (let i = first; i !== last; i = (i + 1) % ring.length) {
      const length = ring[i].distanceTo(ring[(i + 1) % ring.length]);
      spans[i] = {side:outline.length, start:0, end:length, length};
      outline.push(ring[i]);
    }
  }
  return outline.length === ring.length ? null : {outline, spans};
}

export function validPanelEntranceRows(rows) {
  if (!Array.isArray(rows) || !rows.length || rows.length > 16) return false;
  for (const point of rows) {
    if (!Array.isArray(point) || point.length !== 2 || !Number.isFinite(point[0]) || !Number.isFinite(point[1])) return false;
  }
  return true;
}

// Place a full stair bay around each centre. Divide only the intervening
// apartment fronts into regular bays, keeping narrow returns as solid panels.
function entranceBays(centres, length, bayWidth) {
  const bays = [];
  let start = 0;
  function apartments(end) {
    const gap = end - start;
    // Ordinary walls keep their original window grid and only need the stair spans.
    if (!bayWidth || gap <= 1e-8) return;
    const count = Math.max(1, Math.round(gap / bayWidth));
    for (let i = 0; i < count; i++) {
      bays.push({start: start + gap * i / count, end: start + gap * (i + 1) / count, solid: gap < 2.1});
    }
  }
  centres.sort((a, b) => a - b);
  centres.forEach((c, i) => {
    const half = Math.min(1.65, c, length - c, (c - (centres[i-1] ?? -Infinity)) / 2,
      ((centres[i+1] ?? Infinity) - c) / 2);
    apartments(c - half);
    bays.push({start: c - half, end: c + half, stair: true});
    start = c + half;
  });
  apartments(length);
  return bays;
}

// Only the exterior is eligible. A partial match must never suppress the
// automatic stairs on the other walls. Resolve every point before drawing.
function entranceLayout(rows, ring, outline, sides, bayWidth) {
  if (!validPanelEntranceRows(rows)) return null;
  const origin = new THREE.Box2().setFromPoints(ring).getCenter(new THREE.Vector2());
  const points = [], runs = new Map(), eps = 1e-8;
  for (const [east, north] of rows) {
    const point = new THREE.Vector2(origin.x + east, origin.y + north);
    let match;
    for (const [i, edge] of sides.entries()) {
      const length = edge.length();
      if (length < 2.1 - eps) continue;
      const delta = point.clone().sub(outline[i]), x = delta.dot(edge) / length;
      if (Math.abs(delta.cross(edge)) > (.25 + eps) * length || x < 1.05 - eps || length - x < 1.05 - eps) continue;
      if (match) return null;
      match = {i, x, centre: outline[i].clone().addScaledVector(edge, x / length)};
    }
    if (!match || points.some(other => other.distanceTo(match.centre) < 2.2 - eps)) return null;
    points.push(match.centre);
    if (!runs.has(match.i)) runs.set(match.i, []);
    runs.get(match.i).push(match.x);
  }
  for (const [i, centres] of runs) runs.set(i, entranceBays(centres, sides[i].length(), bayWidth));
  return runs;
}

// Two pieces of a split bay must sample the same window at the cut.
function clipCell(cell, start, end) {
  if (start === 0 && end === 1) return cell;
  const width = cell[1] - cell[0];
  return [cell[0] + width * start, cell[0] + width * end];
}

// On this five-storey plan the two stairs sit in the quarter-point recesses.
// The longest uninterrupted edge can be the blank end of the building.
function reliefEntrances(outline, axis) {
  const points = outline.map(p => new THREE.Vector2(axis.dot(p), axis.cross(p)));
  const box = new THREE.Box2().setFromPoints(points);
  if (box.max.y - box.min.y > box.max.x - box.min.x) {
    axis = new THREE.Vector2(-axis.y, axis.x);
    for (const p of points) p.set(p.y, -p.x);
    box.setFromPoints(points);
  }
  const {x: length, y: width} = box.getSize(new THREE.Vector2());
  const epsilon = 1e-8; // Rotation can move an exact boundary by a few floating-point units.
  if (length < 31 - epsilon || length > 35 + epsilon || width < 14.4 - epsilon || width > 16.7 + epsilon) return null;

  const near = [], far = [];
  for (const fraction of [.06, .25, .5, .75, .94]) {
    const x = box.min.x + fraction * length, cuts = [];
    for (let i = 0; i < points.length; i++) {
      const a = points[i], b = points[(i + 1) % points.length];
      if ((a.x > x) !== (b.x > x)) cuts.push({side:i, y:a.y + (b.y - a.y) * (x - a.x) / (b.x - a.x)});
    }
    if (cuts.length !== 2) return null;
    cuts.sort((a, b) => a.y - b.y);
    near.push(cuts[0]);
    far.push(cuts[1]);
  }
  function recessed(cuts, sign) {
    const [a,b,c,d,e] = cuts.map(p => p.y * sign);
    return Math.min(a - b, c - b, c - d, e - d) >= .55 - epsilon;
  }
  const low = recessed(near, -1), high = recessed(far, 1);
  if (low === high) return null;
  const face = high ? far : near;
  const stairs = [face[1].side, face[3].side];
  // A cut on a short return cannot carry the door between two apartment bays.
  if (stairs[0] === stairs[1] ||
      stairs.some(i => Math.abs(points[(i + 1) % points.length].x - points[i].x) < 3 * 1.57)) return null;
  const normal = new THREE.Vector2(-axis.y, axis.x).multiplyScalar(high ? 1 : -1);
  const entrances = stairs.map(i => outline[i].clone().lerp(outline[(i + 1) % outline.length], .5));
  return {normal, entrances, length, width, stairs};
}

function panelPlan(ring, family, levels) {
  const fronts = ring.length > 3 ? straightFronts(ring) : null;
  const outline = fronts?.outline ?? ring;
  const sides = outline.map((a, i) => outline[(i + 1) % outline.length].clone().sub(a));
  const axis = sides.reduce((u, v) => v.lengthSq() > u.lengthSq() ? v : u).clone().normalize();
  const profile = family === 'panel-relief' && levels === 5 ? reliefEntrances(outline, axis) : null;
  return {fronts, outline, sides, axis, profile};
}

// Expose the same decision to offline footprint and camera reviews.
export function panelReliefProfile(ring, family, levels) {
  if (ring.length < 3) return null;
  return panelPlan(ring, family, levels).profile;
}

// On an ordinary apartment block only the ground-floor openings change. Resolve
// the doors once per straight front, even when a survey vertex splits a porch.
export function apartmentEntrances(ring, family, levels, sill, top, seed, tint, drop, vertex, rows, elevation) {
  const storey = (top - sill) / levels;
  if (!apartmentEntranceFamilies.has(family) || levels <= 1 || storey <= 0) return null;
  const {fronts, outline, sides} = panelPlan(ring, family, levels);
  const layout = entranceLayout(rows, ring, outline, sides);
  if (!layout) return null;
  const sign = THREE.ShapeUtils.isClockWise(ring) ? -1 : 1;
  // A steep roof can compress the estimated storey grid. Check the actual
  // pavement at every door before cutting any windows. The frame needs 12 cm
  // above the two-metre opening, even at the uphill end of a block.
  const headLimit = storey <= 2.1 ? compactApartmentHead(family, sill, storey) : undefined;
  const doors = [];
  for (const [index, stairs] of layout) {
    const along = sides[index].clone().normalize();
    const out = new THREE.Vector2(along.y * sign, -along.x * sign);
    const at = x => outline[index].clone().addScaledVector(along, x);
    for (const {start, end} of stairs) {
      if (headLimit !== undefined) {
        const centre = at((start + end) / 2);
        if (headLimit < elevation(centre.x, -centre.y) + 2.12) return null;
      }
      doors.push([at(start), at(end), out, index]);
    }
  }
  function wall(a, b, length, edge, bays, quad) {
    const span = fronts?.spans[edge];
    const stairs = layout.get(span?.side ?? edge);
    if (!stairs || drop >= 1) return false;
    const from = span?.start ?? 0, to = span?.end ?? length;
    const scale = bays / (to - from);
    // Keep the upper windows and the original light cells. Omit whole ground
    // windows only. Even the widest frame in paintRendered has a 14/128 margin.
    const at = i => i === 0 ? a : i === bays ? b : a.clone().lerp(b, i / bays);
    const floor = sill + storey;
    let cursor = 0;
    function strip(i, j, blank) {
      if (j <= i) return;
      const u = blank ? 10 / 384 : i / 3, v = blank ? u : j / 3;
      quad(at(i), at(j), sill, sill, floor, floor, tint, v, 1, 0, u);
    }
    for (const {start, end} of stairs) {
      const i = Math.max(cursor, Math.floor((start - from) * scale + .1));
      const j = Math.min(bays, Math.ceil((end - from) * scale - .1));
      if (j <= i) continue;
      strip(cursor, i, false);
      strip(i, j, true);
      cursor = j;
    }
    if (!cursor) return false;
    strip(cursor, bays, false);
    quad(a, b, floor, floor, top, top, tint, bays / 3, levels, 1);
    return true;
  }
  function fittings(walkEndAt) {
    if (drop < 1) panelEntrances(doors, {family, levels, seed, detailed: drop < .5, vertex, elevation,
      sign, sill, storey, top, outline, sides, headLimit, walkEndAt, ordinary: true});
  }
  return {wall, fittings};
}

// Compute in footprint space while the tile is built. Only the walls use texture
// coordinates. Horizontal surfaces and entrance canopies share the roof batch.
export function panelBlock(ring, family, levels, sill, top, seed, tint, drop, vertex,
                           {gableTint = tint, balconyTint, entranceColor, entrances} = {}) {
  const early = family === 'panel-balcony', loggia = family === 'panel-loggia';
  const tower = family === 'panel-tower', renovated = family === 'panel-renovated';
  const highTower = tower && levels === 12;
  const storey = (top - sill) / levels, sign = THREE.ShapeUtils.isClockWise(ring) ? -1 : 1;
  const detailed = drop < .5 && storey > 2.1 && levels > 1;
  const {fronts, outline, sides, axis, profile} = panelPlan(ring, family, levels);
  const layout = levels > 1 && storey > 2.1 && entranceLayout(entrances, ring, outline, sides, panelBays[family]);
  const stepped = family === 'panel-relief' || (tower || renovated) && outline.length > 4;
  const projections = sides.map((edge, i) => {
    if (early || edge.length() < 2.7 || edge.length() > 7.6) return false;
    const out = new THREE.Vector2(edge.y, -edge.x).normalize().multiplyScalar(sign);
    return sides[(i + sides.length - 1) % sides.length].dot(out) > .65
      && sides[(i + 1) % sides.length].dot(out) < -.65;
  });
  const stairSide = tower ? towerStair(sides, axis, projections, stepped, highTower) : -1;
  const projects = early || highTower && !stepped;
  const recess = early ? .9 : projects ? .36 : renovated ? -.24 : loggia ? -1.12 : -.78;
  const cores = projections.map((raised, i) => raised && (loggia || renovated) && levels >= 8 && sides[i].length() >= 4.5);
  const mappedCores = cores.some(Boolean);
  const caps = [], doors = [];
  const shade = tint.clone().multiplyScalar(.62);
  const deep = detailed ? tint.clone().multiplyScalar(.38) : shade;
  const lip = detailed ? tint.clone().multiplyScalar(.92) : shade;
  function face(a, b, low, high, cell, offset, color = tint, v0 = low, v1 = high, right = color) {
    const u = offset + cell[0] / 384, v = offset + cell[1] / 384;
    const y = sill + low * storey, z = sill + high * storey;
    vertex(a, y, u, v0, color); vertex(b, y, v, v0, right); vertex(b, z, v, v1, right);
    vertex(a, y, u, v0, color); vertex(b, z, v, v1, right); vertex(a, z, u, v1, color);
  }
  function windscreen(a, b, start, end, floor, key, atRight) {
    // Clip first in coordinates of the entire bay, then in this wall segment.
    const from = atRight ? .54 : 0, to = from + .46;
    const x = Math.max(start, from), y = Math.min(end, to);
    if (y - x < 1e-8) return;
    const left = x === start ? a : a.clone().lerp(b, (x-start)/(end-start));
    const right = y === end ? b : a.clone().lerp(b, (y-start)/(end-start));
    const cell = clipCell(early ? halfEarly : tower ? halfTower : halfWindow, (x-from)/.46, (y-from)/.46);
    face(left, right, floor + .365, floor + 1, cell, key, tint, floor + .28, floor + .79);
  }
  // Two landings per storey above the door. Crop the existing stair window so
  // its proportions and night mask survive the half-storey spacing.
  function stairWindows(a, b, cell, key, entrance) {
    const head = entrance ? 1 : .81, count = 2 * levels - 1, step = (levels - head) / count;
    if (!entrance) face(a, b, 0, head, cell, key, tint, .83, .96);
    for (let j = 0; j < count; j++) {
      const floor = Math.floor((j + 1) / 2);
      face(a, b, head + j * step, head + (j + 1) * step, cell, key, tint, floor + .26, floor + .81);
    }
  }
  // Only a separately painted parapet needs a cut between the glass and the
  // opaque part of each storey. Keep ordinary runs of glazing in one quad.
  function glazed(a, b, low, high, cell, key) {
    if (!balconyTint) return face(a, b, low, high, cell, key);
    for (let floor = low; floor < high; floor++) {
      face(a, b, floor, floor + .365, cell, key, balconyTint);
      face(a, b, floor + .365, floor + 1, cell, key);
    }
  }
  function wall(a, b, spanLength, edge, exterior) {
    const span = exterior ? fronts?.spans[edge] : null;
    const index = span?.side ?? edge, length = span?.length ?? spanLength;
    const along = (span ? sides[index].clone() : b.clone().sub(a)).normalize();
    const out = new THREE.Vector2(along.y * sign, -along.x * sign);
    const alignment = along.dot(axis);
    const front = exterior && profile ? out.dot(profile.normal) : 0;
    const n = Math.max(1, Math.round(length / (front > .72 ? 3.9 : panelBays[family])));
    const gable = profile && exterior ? Math.abs(front) < .6 && length >= 2.7 : !stepped && Math.abs(alignment) < .6;
    const raised = exterior && projections[index];
    const bays = exterior && layout && layout.get(index);
    const core = exterior && !layout && cores[index];
    const entrySide = exterior && (layout ? !!bays : profile ? profile.stairs.includes(index) : tower ? index === stairSide :
      core || !mappedCores && alignment > .72 && length >= (stepped ? 6 : 12));
    const sections = tower ? 1 : Math.max(1, Math.round(length / (early ? 14.4 : levels >= 8 ? 23 : 18)));
    // Keep an odd number of bays on the stair face to centre the opening.
    const centreStair = tower && !stepped && entrySide && n % 2 === 0;
    const columns = bays ? bays.length : profile && entrySide ? 3 : core ? 1 : centreStair ? n + 1 : n;
    // Measured bays have variable widths. Clip in metres on these runs and
    // in the original uniform column coordinates everywhere else.
    const from = bays ? span?.start ?? 0 : span ? span.start / length * columns : 0;
    const to = bays ? span?.end ?? length : span ? span.end / length * columns : columns;
    const solid = gable || length < (stepped ? 2.7 : 2.15);
    function hasDeck(i, distance) {
      if (!exterior || solid || levels <= 1 || storey <= 2.1) return false;
      if (profile) return front < -.72 && (raised || columns >= 3 && (i === 0 || i === columns - 1));
      if (stepped) return raised || columns >= 3 && (i === 0 || columns >= 5 && i === columns - 1);
      if (tower) {
        const atEnd = Math.min(i, columns - 1 - i);
        return columns >= 4 && atEnd < (highTower && columns >= 7 ? 2 : 1);
      }
      if (length <= 8) return false;
      if (early) return distance === 1;
      return distance === 2 || distance === 1 && levels < 8 && !(renovated && entrySide);
    }
    let previousDeck = false;
    for (let i = bays ? 0 : Math.max(0, Math.floor(from) - 1); i < columns; i++) {
      const u = bays ? bays[i].start : i, v = bays ? bays[i].end : i + 1;
      if (u >= to) break;
      const k = Math.floor((i + .5) * sections / columns);
      const center = Math.floor((k + .5) * columns / sections);
      const stair = bays ? bays[i].stair : entrySide && (profile || tower ? i === center : !gable && (core || i === center && !raised));
      const distance = Math.abs(i - center);
      const flank = highTower && gable && distance === 1;
      const blank = bays && bays[i].solid;
      const deck = !stair && !blank && hasDeck(i, distance);
      if (v <= from) { previousDeck = deck; continue; }
      const p = u <= from ? a : a.clone().lerp(b, (u - from) / (to - from));
      const q = v >= to ? b : a.clone().lerp(b, (v - from) / (to - from));
      const start = Math.max(0, (from - u) / (v - u)), end = Math.min(1, (to - u) / (v - u));
      // Only a real bay boundary gets a jamb or a door.
      const left = start === 0, right = end === 1;
      const key = index * 64 + i;
      const hash = Math.imul((seed ^ Math.imul(key + 1, 0x9e3779b1)) >>> 0, 0x45d9f3b) >>> 0;
      if (stair) {
        const cell = clipCell(tower || renovated || loggia && levels >= 8 ? screen : landing, start, end);
        // The door covers only part of its bay. Reserve the entire first
        // storey on every survey fragment, including behind a recessed stair.
        const entrance = storey > 2.1 && levels > 1 && drop < 1;
        const bottom = entrance ? 1 : 0;
        if (entrance) face(p, q, 0, 1, clipCell(concrete, start, end), key);
        if (profile || bays && !tower && !renovated && !(loggia && levels >= 8)) {
          stairWindows(p, q, cell, key, entrance);
        } else if (tower && detailed) {
          const l = p.clone().addScaledVector(out, -.48), r = q.clone().addScaledVector(out, -.48);
          if (left) face(p, l, bottom, levels, concrete, key, shade);
          face(l, r, bottom, levels, cell, key);
          if (right) face(r, q, bottom, levels, concrete, key, shade);
          caps.push([p, q, r, l, bottom]);
        } else face(p, q, bottom, levels, cell, key);
        if (left && entrance) {
          if (bays) {
            const at = x => outline[index].clone().addScaledVector(along, x);
            doors.push([at(u), at(v), out, index]);
          } else doors.push([p, right ? q : p.clone().addScaledVector(along, length / columns), out, index]);
        }
      } else if (!deck) {
        const accent = renovated && !solid && distance === 1 && entrySide;
        const cell = blank ? concrete : flank || accent ? landing : solid ? concrete : hash & 256 ? reversedWindow : windowBay;
        const color = exterior && gable && cell === concrete ? gableTint : tint;
        face(p, q, 0, levels, clipCell(cell, start, end), key, color);
      } else {
        const wide = early ? wideEarlyPanes : widePanes;
        const glazing = clipCell(!renovated && (hash & 128) ? wide : balcony, start, end);
        if (!detailed && !projects) {
          glazed(p, q, 0, levels, glazing, key);
          previousDeck = true;
          continue;
        }
        // Later blocks already have their projecting sections in the outline.
        // Keep their panels inside it, including on shared end walls.
        const delta = out.clone().multiplyScalar(recess);
        const l = p.clone().add(delta), r = q.clone().add(delta);
        const bottom = projects ? 1 : 0;
        const opening = clipCell(windowBay, start, end);
        if (bottom) face(p, q, 0, bottom, opening, key);
        // The reveal is brightest at the lip, whether it projects or recedes.
        if (!previousDeck && left) face(p, l, bottom, levels, concrete, key, projects ? deep : lip,
          bottom, levels, projects ? lip : deep);
        if (right) face(r, q, bottom, levels, concrete, key, projects ? lip : deep,
          bottom, levels, projects ? deep : lip);
        // Keep the projecting silhouette and ground-floor windows at L1.
        // Individual openings are only visible at close range.
        if (!detailed || renovated) {
          glazed(l, r, bottom, levels, glazing, key);
          caps.push([p, q, r, l, bottom]);
          if (projects) caps.push([p, q, r, l, levels]);
          previousDeck = true;
          continue;
        }
        // Some stacks are fully glazed. Others have one or two open floors.
        // Derive both choices from the complete bay, including across survey cuts.
        const count = levels - bottom;
        const pattern = hash >>> 29;
        const first = bottom + (hash >>> 12) % count;
        const second = count > 1 && pattern === 7 ? bottom + (first - bottom + Math.ceil(count / 2)) % count : -1;
        const frontL = projects ? l : p.clone().addScaledVector(out, -.2);
        const frontR = projects ? r : q.clone().addScaledVector(out, -.2);
        const backL = projects ? p : l, backR = projects ? q : r;
        let closed = bottom;
        const sealed = pattern < 3;
        for (let floor = bottom; !sealed && floor < levels; floor++) {
          if (floor !== first && floor !== second) continue;
          if (floor > closed) glazed(frontL, frontR, closed, floor, glazing, key);
          face(frontL, frontR, floor, floor + .365, glazing, key, balconyTint ?? tint);
          face(backL, backR, floor, floor + 1, opening, key, deep);
          if (floor === first && (hash & 2)) windscreen(frontL, frontR, start, end, floor, key, hash & 4);
          // Projecting balconies expose the narrow top edge of the parapet.
          if (projects) {
            const innerL = frontL.clone().addScaledVector(out, -.12), innerR = frontR.clone().addScaledVector(out, -.12);
            caps.push(sign > 0 ? [frontL, frontR, innerR, innerL, floor + .365]
              : [frontR, frontL, innerL, innerR, floor + .365]);
          }
          if (floor === bottom || floor !== closed) caps.push([frontL, frontR, backR, backL, floor]);
          if (floor + 1 < levels) caps.push([frontL, frontR, backR, backL, floor + 1]);
          closed = floor + 1;
        }
        if (closed < levels) glazed(frontL, frontR, closed, levels, glazing, key);
        if (projects && (sealed || first !== bottom && second !== bottom)) caps.push([p, q, r, l, bottom]);
        if (projects) caps.push([p, q, r, l, levels]);
        else caps.push([p, q, frontR, frontL, bottom]);
      }
      previousDeck = deck;
    }
  }
  function fittings(quad, elevation, spans, walkEndAt) {
    const slab = new THREE.Color('#aeaca2'), basement = new THREE.Color('#404b50');
    function flat(a, b, c, d, y, color) {
      for (const p of [a, b, c, a, c, d]) vertex(p, y, 0, 0, color);
    }
    for (const [a, b, c, d, floor] of caps) flat(a, b, c, d, sill + storey * floor, slab);
    // Both ends of a basement light must clear the terrain and doorway.
    if (detailed) for (const [a, b, length, exterior] of spans) {
      if (!exterior || length < 5) continue;
      const dir = b.clone().sub(a).normalize();
      const normal = new THREE.Vector2(dir.y, -dir.x).multiplyScalar(sign * .04);
      for (let x = 2.5; x < length - 1; x += 5.2) {
        const p = a.clone().addScaledVector(dir, x).add(normal);
        if (sill - elevation(p.x, -p.y) < 1.25) continue;
        const q = p.clone().addScaledVector(dir, .96);
        if (sill - elevation(q.x, -q.y) < 1.25) continue;
        const centre = p.clone().lerp(q, .5);
        // Keep the full 96 cm frame clear of the porch, even on wide bays.
        if (doors.some(([l, r]) => Math.hypot(centre.x - (l.x+r.x)/2, centre.y - (l.y+r.y)/2)
            < Math.min(1.65, l.distanceTo(r) / 2) + .48 + .08)) continue;
        quad(p, q, sill - .84, sill - .84, sill - .42, sill - .42, slab);
        const l = p.clone().addScaledVector(dir, .07).addScaledVector(normal, .5);
        const r = q.clone().addScaledVector(dir, -.07).addScaledVector(normal, .5);
        quad(l, r, sill - .77, sill - .77, sill - .48, sill - .48, basement);
      }
    }
    panelEntrances(doors, {family, levels, seed, entranceColor, detailed, vertex, elevation,
      sign, sill, storey, top, outline, sides, walkEndAt: layout ? walkEndAt : undefined});
  }
  return {wall, fittings, runLength: edge => fronts?.spans[edge].length};
}
