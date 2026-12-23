// SPDX-License-Identifier: GPL-3.0-or-later
// When and on which terrain the viewer builds its water and the fountains (loadViewer in main.js; hydrography.js
// and fountains.js build them).
//
// Water banks and fountains take their heights from the terrain loaded when they are built: they wait for every
// tile of the opening view (streaming.openingBuilt), which the game view no longer waits for before it opens
// (docs/MUNICIPAL.md R8). Built at once when those tiles are already there (Survey mode).
// Deferred, the water is built in slices (no long task after playable) on a snapshot of the terrain loaded when
// the opening tiles are in, so tiles arriving meanwhile do not change it. Fountains follow the live terrain
// (their tick re-grounds them). Above the water, each tile's ground brings its own bank (shoreline.js).
import * as THREE from 'three';
import {installFountains, remeasureOnBase} from './fountains.js';
import {installWater, installWaterSliced} from './hydrography.js';
import {flags as perfFlags, mark} from './perf.js';
import {pauseFrame} from './tile-build.js';
import {warmObjects} from './warmup.js';

// The hydrography with only the features whose bounds touch one of `squares` ([x0, z0, x1, z1], scene metres).
export function nearWaters(hydro, project, squares) {
  const outline = ({type, coordinates}) => type === 'Point' ? [coordinates] : type === 'Polygon' ? coordinates[0] : coordinates;
  return {...hydro, features: hydro.features.filter(({geometry}) => {
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (const point of outline(geometry)) {
      const [x, z] = project(point);
      x0 = Math.min(x0, x); z0 = Math.min(z0, z);
      x1 = Math.max(x1, x); z1 = Math.max(z1, z);
    }
    return squares.some(s => x0 <= s[2] && x1 >= s[0] && z0 <= s[3] && z1 >= s[1]);
  })};
}

/**
 * Starts the water and fountains of a scene. The returned object's `water` and `fountains` are the installed ones
 * once built (null before). The caller awaits `provisional` when it is set, then calls `installFinal`, whose promise
 * (also `installed`) resolves when the final water is in; when it returns null the caller runs `installNow` after
 * the base heights it needs.
 *
 * context: {data, model, scene, streaming, base, render, summer, summerDate, seasonButton, gates}, `gates` of the city
 * calendar (calendar-gates.js) or null
 */
export function setupWater({data, model, scene, streaming, base, render, summer, summerDate, seasonButton, gates = null}) {
  const hydro = data.hydrography;
  const datum = data.terrain?.datum_m ?? data.terrain?.elevations?.find(Number.isFinite) ?? 0;
  const state = {water: null, fountains: null, provisional: null, installed: null, installFinal, installNow};
  function placeFountains() {
    state.fountains = installFountains(data.fountains, model, scene, {summer, gates, fixedFrame: perfFlags.shots, waterElevation: state.water?.heightAt});
    if (state.fountains && summerDate) {
      seasonButton('fountain-season', 'Preview summer fountains', data.fountain_views?.[0]?.id);
      document.getElementById('fountain-panel').hidden = false;
    }
  }
  gates?.watch(() => { state.water?.follow?.(); state.fountains?.follow(); });
  // Fountains measure their ground again only when it can have changed: a tile or the base layer arriving or leaving.
  streaming.onChange?.(() => state.fountains?.terrainChanged?.());
  if (base) remeasureOnBase(() => state.fountains, base.ready);
  const openingTiles = streaming.openingBuilt?.();
  // Meanwhile a provisional water on the terrain loaded so far (the near tiles, the base layer elsewhere), so the
  // rivers in the playable frame are not holes; replaced at once by the final water when that is built.
  // In slices of a few milliseconds (no long task before the first frame) on a snapshot of the terrain loaded now,
  // so tiles arriving meanwhile do not change it. `provisional` is that build (null without one): the caller awaits
  // it before the first frame, then calls `installFinal`.
  // Without a base layer the viewer opens on a few tiles, and the frame does not wait for water: only the waters that
  // reach into the opening view are built, beside the tiles, and drawn as soon as they are ready.
  let provisionalWater = null, early = null;
  if (openingTiles && hydro) {
    provisionalWater = new THREE.Group();
    provisionalWater.name = 'Provisional water';
    scene.add(provisionalWater);
    const started = performance.now(), staged = new THREE.Group();
    const layer = base ? hydro : nearWaters(hydro, model.project, streaming.manager.wanted().map(record => record.square));
    early = installWaterSliced(layer,model,staged,datum,summer,perfFlags.shots,
      {ground:model.elevationSnapshot?.() ?? model.elevation, pause:pauseFrame, gates}).then(built => {
      state.water = built;
      for (const child of [...staged.children]) provisionalWater.add(child);
      performance.measure?.('provisional water', {start: started, end: performance.now()});
      if (base) return;
      warmObjects(provisionalWater);
      render();
    });
    if (base) state.provisional = early;
  }
  // Until the base is ready, elevation outside the opening tiles comes from the nearest
  // loaded edge, possibly kilometres away. Never freeze that estimate into permanent river banks.
  // Returns the promise of the final water, or null when there are no deferred opening tiles (then `installNow`).
  function installFinal() {
    state.installed = openingTiles ? Promise.all([openingTiles, base?.ready.catch(() => false),
      early?.catch(error => console.warn('Opening water unavailable:', error))]).then(async () => {
      const started = performance.now();
      const ground = model.elevationSnapshot?.() ?? model.elevation;
      const staged = new THREE.Group();
      const built = await installWaterSliced(hydro,model,staged,datum,summer,perfFlags.shots,{ground, gates});
      if (provisionalWater) {
        provisionalWater.removeFromParent();
        provisionalWater.traverse(object => object.geometry?.dispose());
      }
      for (const child of [...staged.children]) scene.add(child);
      state.water = built;
      placeFountains();
      performance.measure?.('water and fountains', {start: started, end: performance.now()});
      mark('water-built');
      warmObjects(scene);
      render();
    }) : null;
    return state.installed;
  }
  // Without deferred opening tiles: built at once, after the caller awaited the base's readiness (the opening set
  // can already be complete while the base worker is still loading).
  function installNow() {
    state.water = installWater(hydro,model,scene,datum,summer,perfFlags.shots,gates);
    placeFountains();
    mark('water-built');
  }
  return state;
}
