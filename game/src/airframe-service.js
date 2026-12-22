// SPDX-License-Identifier: GPL-3.0-or-later
// Service stations of a parked aircraft: the doors, hold doors, ground-power point and tow point that
// ground equipment drives to. Pure data and arithmetic, no three.js, no DOM.
//
// PROVENANCE. Everything here is ESTIMATED. The airframe length, fuselage diameter, span and nose-gear
// station come from airframes.js (itself sourced, with estimates flagged there). The door and hold-door
// stations, the sill heights, the ground-power point and the integral-stairs flags below are modelling
// estimates of a typical layout of each type, rounded, checked against nothing but plausibility
// (a door ahead of the wing, a hold door behind it). No source URL is claimed for them. The wing
// rectangle uses the same planform fractions as harness/airfield_stands.py (WING_FRACTIONS), so the
// keep-out the harness used to place home slots and the area these stations avoid agree.
//
// FRAME. A station is {f, l} in metres in the aircraft's own frame: `f` ahead of the nose-wheel stop
// (negative: behind it), `l` to the left of the heading (negative: right). This is the harness stand
// frame (Stand.to_world) and the frame flight-ground.js poses the parked aircraft in: the fuselage centre
// is noseOffset = (0.5 - noseGear) * length behind the stop, along the heading (see
// flight-ground.js mappedGround, `parked`). Hence the nose tip is at f = noseGear * length, the tail at
// f = noseGear * length - length, and a station given as a fraction `s` of the length from the nose is at
// f = (noseGear - s) * length. Headings are clockwise bearings from north (-Z), as everywhere in the game.
import {airframes} from './airframes.js';
import {aircraftAliases} from './aircraft-types.js';

// Planform of the wing as fractions of the length from the nose: root and tip leading and trailing edges
// (harness/airfield_stands.py WING_FRACTIONS = 0.35, 0.50, 0.58, 0.52). The envelope is the bounding box.
export const WING_ROOT_LEADING = 0.35;
export const WING_TIP_TRAILING = 0.58;
// Horizontal tailplane: the last fraction of the length and its half span as a fraction of the wingspan.
export const TAILPLANE_DEPTH = 0.13;
export const TAILPLANE_HALF_SPAN = 0.2;
// The ground-power receptacle sits this fraction of the way from the nose gear to the nose tip, right side.
export const GPU_NOSE_FRACTION = 0.5;
// Clearance used when a table entry must stay clear of the wing: a vehicle's along-fuselage half extent
// (a belt loader's width, 2.2 m) plus a margin.
export const WING_CLEAR_M = 2.1;

// Types that carry their own airstairs: they never get a stairs vehicle or a jet bridge (estimated).
const integral = new Set(['AT76', 'DH8D', 'CRJ9', 'C25C', 'C172', 'R44']);

// [door1, door2, holdFwd, holdAft, doorSill, holdSill]: left forward passenger door L1, rear left door,
// forward and aft hold doors (right side), as fractions of the length from the nose; sills in metres.
// The two passenger doors of the types the paint draws them on are where aircraft-paint.js draws the door outlines on the
// left side (nose fraction + 0.007, and 0.805 + 0.023, or 0.70 + 0.023 for a rear-engined type), so that stairs and jet
// bridges meet the door the player sees (tests/airframe-service.test.js checks the first against aircraft-geometry.js). The
// hold doors are not drawn and stay estimates.
// A null hold pair means no ramp-loaded hold (baggage is handed in by hand). Types with one door list it twice.
const table = {
  A319: [0.156, 0.828, 0.27, 0.665, 2.8, 1.3],
  A320: [0.142, 0.828, 0.28, 0.66, 2.9, 1.3],
  A321: [0.121, 0.828, 0.26, 0.70, 3.0, 1.4],
  A319S: [0.156, 0.828, 0.27, 0.665, 2.8, 1.3],
  A320S: [0.142, 0.828, 0.28, 0.66, 2.9, 1.3],
  A321S: [0.121, 0.828, 0.26, 0.70, 3.0, 1.4],
  B738: [0.157, 0.828, 0.27, 0.67, 2.6, 1.2],
  B38M: [0.157, 0.828, 0.27, 0.67, 2.6, 1.2],
  BCS3: [0.168, 0.828, 0.27, 0.66, 2.8, 1.3],
  E190: [0.133, 0.828, 0.26, 0.68, 2.3, 1.1],
  E195: [0.125, 0.828, 0.26, 0.68, 2.3, 1.1],
  AT76: [0.126, 0.828, 0.26, 0.70, 1.5, 1.0],
  DH8D: [0.16, 0.828, 0.27, 0.68, 1.6, 1.0],
  CRJ9: [0.13, 0.723, 0.27, 0.70, 1.9, 1.1],
  A333: [0.12, 0.828, 0.28, 0.64, 4.9, 2.4],
  C25C: [0.30, 0.30, null, null, 1.0, 0],
  C172: [0.30, 0.30, null, null, 0.9, 0],
  R44: [0.30, 0.30, null, null, 0.7, 0]
};

export const serviceTable = table;
export const integralStairsTypes = integral;

// The airframe of a type code, an alias (aircraft-types.js) or an airframe record. An unknown code is an
// A320, the same fallback as lookupAircraft in aircraft.js, which this module avoids importing (three.js).
export function resolveAirframe(type) {
  if (type && typeof type === 'object' && Number.isFinite(type.length)) return type;
  const key = typeof type === 'string' ? type.trim().toUpperCase() : '';
  const id = Object.hasOwn(airframes, key) ? key : Object.hasOwn(aircraftAliases, key) ? aircraftAliases[key] : 'A320';
  return airframes[id];
}

// The stations of an airframe, in metres in the aircraft frame. Fields:
//   type, length, fuselage (diameter), span, height, noseOffset (centre behind the stop, as flight-ground)
//   nose, tail: f of the nose tip and tail
//   integralStairs: carries its own airstairs
//   door1 {f, l, sill}: left forward passenger door; door2: rear left door
//   door1R {f, l, sill}: the forward right door opposite door1, where a catering truck docks (Estimated: the same fraction of the length)
//   holdFwd, holdAft {f, l, sill} | null: right hold doors
//   gpu {f, l} | null: ground-power receptacle, right of the nose; tow {f, l}: nose gear
//   wing {f0, f1, half}: wing bounding rectangle (f0 behind f1), tailplane likewise
export function airframeStations(typeOrAirframe) {
  const a = resolveAirframe(typeOrAirframe);
  const [d1, d2, hf, ha, sill, holdSill] = table[a.type] ?? table.A320;
  const length = a.length, half = a.diameter / 2;
  const nose = a.noseGear * length, tail = nose - length;
  const at = fraction => nose - fraction * length;
  const door = (fraction, l) => ({f: at(fraction), l, sill});
  const hold = fraction => fraction === null ? null : {f: at(fraction), l: -half, sill: holdSill};
  const small = a.type === 'C172' || a.type === 'R44';
  return {
    type: a.type, length, fuselage: a.diameter, span: a.span, height: a.height,
    noseGear: a.noseGear, noseOffset: (0.5 - a.noseGear) * length, nose, tail,
    integralStairs: integral.has(a.type),
    door1: door(d1, half), door2: door(d2, half), door1R: door(d1, -half),
    holdFwd: hold(hf), holdAft: hold(ha),
    gpu: small ? null : {f: nose * GPU_NOSE_FRACTION, l: -half},
    tow: {f: 0, l: 0},
    wing: {f0: at(WING_TIP_TRAILING), f1: at(WING_ROOT_LEADING), half: a.span / 2},
    tailplane: {f0: tail, f1: tail + TAILPLANE_DEPTH * length, half: TAILPLANE_HALF_SPAN * a.span},
    status: 'Estimated'
  };
}
