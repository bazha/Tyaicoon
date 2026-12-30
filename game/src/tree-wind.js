// SPDX-License-Identifier: GPL-3.0-or-later
import {MathUtils, Vector3} from 'three';

// Shared by all tiles, including newly streamed trees and their fade twins.
// xz is downwind tip displacement per metre of height, y is the gust clock.
const treeWind = {value: new Vector3()};

export function bendTree(shader) {
  shader.uniforms.treeWind = treeWind;
  shader.vertexShader = 'uniform vec3 treeWind;\n' + shader.vertexShader.replace(
    '#include <begin_vertex>',
    `#include <begin_vertex>
    #ifdef USE_INSTANCING
    if (treeWind.x != 0.0 || treeWind.z != 0.0) {
      vec3 root = (modelMatrix * instanceMatrix[3]).xyz;
      vec3 eye = root - cameraPosition;
      float reach = 1.0 - smoothstep(6400.0, 32400.0, dot(eye, eye));
      if (reach > 0.0) {
        // Sprays and scaffolds share a unit tree. Even the tallest trunk ends at 0.42.
        float bend = smoothstep(0.42, 1.0, position.y);
        float gust = 0.62 + 0.38 * sin(2.0 * treeWind.y - dot(root.xz, vec2(0.13, 0.09)));
        vec2 shift = treeWind.xz * (instanceMatrix[1].y * bend * reach * gust);
        // Tiles translate. Tree instances rotate about Y and scale X and Z independently.
        vec2 axisX = instanceMatrix[0].xz, axisZ = instanceMatrix[2].xz;
        transformed.xz += vec2(dot(shift, axisX), dot(shift, axisZ))
                        / max(vec2(dot(axisX, axisX), dot(axisZ, axisZ)), vec2(1e-6));
      }
    }
    #endif`,
  );
}

// The weather controller already smooths wind changes. Sample it at a bounded
// rate and request just one final frame when the trees return to rest.
export function createTreeWind({phone, reducedMotion} = {}) {
  const interval = 1 / (phone ? 15 : 30);
  const value = treeWind.value;
  let elapsed = 0, phase = 0, active = false;
  function reset() {
    const changed = active;
    active = false;
    elapsed = 0;
    value.set(0, 0, 0);
    return changed;
  }
  reset();
  function tick(dt, distance, wind) {
    if (reducedMotion || distance >= 240 || !wind || wind.x ** 2 + wind.z ** 2 < 0.01) return reset();
    elapsed += Math.min(dt, 0.15);
    if (active && elapsed < interval) return false;
    phase = (phase + elapsed) % (2 * Math.PI);
    elapsed = 0;
    active = true;
    const scale = 0.045 / 6 * (1 - MathUtils.smoothstep(distance, 120, 240));
    value.set(wind.x * scale, phase, wind.z * scale);
    return true;
  }
  return {tick, dispose: reset};
}
