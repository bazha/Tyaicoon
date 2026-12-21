import test from 'node:test';
import assert from 'node:assert/strict';
import {inHousing, noteHousing} from '../src/building-light.js';

// One building of unknown use at `lon`, `lat` and three homes `metres` east of it.
function block(id, lon, lat, metres) {
  const east = metres / (111320 * Math.cos(lat * Math.PI / 180));
  const building = (name, x, y, profile) => ({id: name, properties: {buildingLight: {profile}},
    geometry: {type: 'Polygon', coordinates: [[[x, y], [x, y], [x, y]]]}});
  const site = building(id, lon, lat, 'unknown');
  noteHousing([site, ...[0, 1, 2].map(i => building(id + '-home-' + i, lon + east, lat + i * 1e-6, 'residential'))]);
  return inHousing(site);
}

test('homes within 100 m count at any latitude, and homes beyond it do not', () => {
  for (const lat of [-34, 0, 38, 52, 60, 69]) {
    // From both edges of a grid cell (0.0015 degrees), so the search has to reach far enough either way.
    for (const lon of [3.00001, 3.00149]) for (const side of [-1, 1]) {
      const id = [lat, lon, side].join('/');
      assert.equal(block('near/' + id, lon, lat, side * 97), true, `97 m at latitude ${lat}`);
      assert.equal(block('far/' + id, lon, lat, side * 103), false, `103 m at latitude ${lat}`);
    }
  }
});
