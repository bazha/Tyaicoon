// SPDX-License-Identifier: GPL-3.0-or-later
import {streetWetness} from './rain.js';
import {clearedStreet} from './snow.js';

// The water film darkens the substrate and sharpens direct highlights. Approximate
// reflected sky with the scene's hemisphere and lamps with the existing light field.
// No extra texture reads, per-tile state or reflection pass.
export function wetPaving(shader) {
  shader.uniforms.streetWetness = streetWetness;
  shader.fragmentShader = 'uniform float streetWetness;\n' + shader.fragmentShader
    .replace('#include <lights_physical_fragment>', `
      float film = 0.0;
      if (streetWetness > 0.0) {
        film = streetWetness * smoothstep(0.65, 0.95, dot(normal, viewMatrix[1].xyz));
        diffuseColor.rgb *= 1.0 - 0.48 * film;
        roughnessFactor = mix(roughnessFactor, 0.42, film);
      }
      #include <lights_physical_fragment>`)
    .replace('#include <opaque_fragment>', `
      if (streetWetness > 0.0) {
        float grazing = 1.0 - saturate(dot(normal, geometryViewDir));
        float wetSheen = film * grazing * grazing;
        #if NUM_HEMI_LIGHTS > 0
          outgoingLight += hemisphereLights[0].skyColor * (0.004 * film + 0.055 * wetSheen * grazing);
        #endif
        // The street lighting hooks insert their lamp contribution at opaque_fragment,
        // after built-in lighting has already consumed the darker pavement colour.
        diffuseColor.rgb += vec3(0.075 * film + 0.23 * wetSheen);
      }
      #include <opaque_fragment>`);
}

// Separate callback keeps Three's program cache distinct from snow-covered plazas.
export function wetStreet(shader) {
  clearedStreet(shader);
  wetPaving(shader);
}
