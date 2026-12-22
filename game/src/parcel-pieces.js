// SPDX-License-Identifier: GPL-3.0-or-later
// Ground parcels cut for their tiles (harness/tile_trim.py, area option `trim_tiles`). A tile has the vertices of a parcel
// that its own window needs; `kept` says per ring which those are: null for a whole ring, else [vertices of the whole ring,
// kept, left out, kept, ...] as run lengths, without the closing vertex. No three.js here.

// Indices of the vertices that are here, checked against their number.
function indicesOf([whole, ...runs], count) {
  let at = 0, kept = 0;
  runs.forEach((run, i) => {
    if (!(Number.isInteger(run) && run > 0 && (at += run) <= whole)) throw new Error('Bad runs of kept vertices');
    if (i % 2 === 0) kept += run;
  });
  if (kept !== count) throw new Error('Bad runs of kept vertices');  // before a list of that length is made
  const here = [];
  at = 0;
  runs.forEach((run, i) => {
    if (i % 2 === 0) for (let k = 0; k < run; k++) here.push(at + k);
    at += run;
  });
  return here;
}

function runsOf(whole, here) {
  const runs = [whole];
  for (let i = 0, start = 0; i < here.length; i++) {
    if (here[i + 1] === here[i] + 1) continue;
    runs.push(i + 1 - start);
    if (i + 1 < here.length) runs.push(here[i + 1] - here[i] - 1);
    start = i + 1;
  }
  return runs;
}

const polygonsOf = geometry => geometry.type === 'MultiPolygon' ? geometry.coordinates : [geometry.coordinates];

// Two pieces of one parcel as one: every vertex either of them has. Exact inside the window of both, which is what a
// parent tile needs of its leaves.
export function joinParcels(a, b) {
  if (!a.kept || !b.kept) return a.kept ? b : a;
  const kept = [], others = polygonsOf(b.geometry).flat();
  const polygons = polygonsOf(a.geometry).map(rings => rings.map(ringA => {
    const r = kept.length, ringB = others[r], runsA = a.kept[r], runsB = b.kept[r];
    if (!runsA || !runsB) { kept.push(null); return runsA ? ringB : ringA; }
    const hereA = indicesOf(runsA, ringA.length - 1), hereB = indicesOf(runsB, ringB.length - 1), here = [], ring = [];
    for (let i = 0, j = 0; i < hereA.length || j < hereB.length;) {
      const vi = hereA[i] ?? Infinity, vj = hereB[j] ?? Infinity;
      here.push(Math.min(vi, vj));
      ring.push(vi <= vj ? ringA[i] : ringB[j]);
      if (vi <= vj) i++;
      if (vj <= vi) j++;
    }
    ring.push(ring[0]);
    kept.push(here.length === runsA[0] ? null : runsOf(runsA[0], here));
    return ring;
  }));
  const {kept: _, ...parcel} = a;
  parcel.geometry = {...a.geometry, coordinates: a.geometry.type === 'MultiPolygon' ? polygons : polygons[0]};
  if (kept.some(Boolean)) parcel.kept = kept;
  return parcel;
}
