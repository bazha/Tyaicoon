// SPDX-License-Identifier: GPL-3.0-or-later
import {reflectedSky, streetWetness} from './rain.js';
import {clearedStreet, surfaceNoise} from './snow.js';

// Render shallow depressions in world metres. Receding water exposes their
// edges first. The same field spans adjacent tiles, bridges and fade partners.
const paving = `
  #define CITY_PAVING
  uniform float streetWetness;
  struct ReflectedSky { vec3 horizon; vec3 zenith; vec3 glow; };
  uniform ReflectedSky reflectedSky;
  ${surfaceNoise}
  float standingWater(vec2 metres, float up, float wetness) {
    vec2 pixel = fwidth(metres);
    float footprint = max(pixel.x, pixel.y);
    float detail = 1.0 - smoothstep(0.28, 0.94, footprint);
    float level = smoothstep(0.985, 0.999, up);
    if (wetness <= 0.08 || detail * level == 0.0) return 0.0;
    vec2 p = metres * 0.38;
    float basin = mix(snowNoise(p), snowNoise(vec2(p.x+p.y, p.x-p.y) * 2.45 + 5.3), 0.24);
    // A broken waterline up close, filtered out at street-map distances.
    if (footprint < 0.24) basin += (snowNoise(metres * 3.8) - 0.5) * 0.115
      * (1.0 - smoothstep(0.06, 0.24, footprint));
    float edge = 0.019 + 0.125 * footprint;
    float line = 0.06 + 0.29 * wetness;
    return level * detail * smoothstep(0.08, 0.38, wetness) * (1.0 - smoothstep(line-edge, line+edge, basin));
  }
`;

export function wetPaving(shader) {
  shader.uniforms.streetWetness = streetWetness;
  shader.uniforms.reflectedSky = reflectedSky;
  shader.fragmentShader = paving + shader.fragmentShader
    .replace('#include <lights_physical_fragment>', `
      float film = 0.0, puddle = 0.0, rippleDetail = 0.0;
      if (streetWetness > 0.0) {
        float up = dot(normal, viewMatrix[1].xyz);
        film = streetWetness * smoothstep(0.65, 0.95, up);
        vec2 metres = cameraPosition.xz - (vViewPosition * mat3(viewMatrix)).xz;
        puddle = standingWater(metres, up, streetWetness);
        rippleDetail = 1.0 - smoothstep(0.11, 0.29, length(fwidth(metres)));
        diffuseColor.rgb *= (1.0 - 0.48 * film) * (1.0 - 0.38 * puddle);
        roughnessFactor = mix(roughnessFactor, 0.42, film);
        roughnessFactor = mix(roughnessFactor, 0.19, puddle);
      }
      #include <lights_physical_fragment>`)
    .replace('#include <opaque_fragment>', `
      vec3 mirrorRay = vec3(0.0);
      if (streetWetness > 0.0) {
        float grazing = 1.0 - saturate(dot(normal, geometryViewDir));
        float wetSheen = film * grazing * grazing;
        #if NUM_HEMI_LIGHTS > 0
          outgoingLight += hemisphereLights[0].skyColor * (0.004 * film + 0.055 * wetSheen * grazing);
        #endif
        if (puddle > 0.0) {
          mirrorRay = reflect(-geometryViewDir, normal) * mat3(viewMatrix);
          // Break up the reflection in narrow ripples anchored to the paving.
          vec2 ripple = (cameraPosition.xz - (vViewPosition * mat3(viewMatrix)).xz) * vec2(2.2, 4.5);
          float wave = snowNoise(ripple) - 0.5;
          mirrorRay = normalize(mirrorRay + wave * rippleDetail * vec3(0.075, 0.13, -0.035));
          float angle = clamp(mirrorRay.y, 0.0, 1.0);
          vec3 sky = mix(reflectedSky.horizon, reflectedSky.zenith, pow(smoothstep(0.0, 0.85, angle), 0.6));
          sky += reflectedSky.glow * (1.0 - smoothstep(0.0, 0.22, angle));
          float reflection = 0.30 + 0.58 * grazing * grazing;
          #ifdef CITY_SUN_SHADOW
            reflection *= mix(0.56, 1.0, cascadeShadow);
          #endif
          outgoingLight = mix(outgoingLight, sky, puddle * reflection);
          outgoingLight *= 1.0 - 0.42 * puddle * (1.0 - puddle);
        }
        diffuseColor.rgb += vec3(0.075 * film + 0.23 * wetSheen);
      }
      #include <opaque_fragment>`);
}

// Project the view ray onto an approximate 6 m lamp plane. Reuse the light
// field of this deck, including its repaint blend, without rendering a mirror
// scene. Fade near field boundaries instead of stretching the last texel.
export function lampReflection(rect, blend = false) {
  return `
    #ifdef CITY_PAVING
      if (puddle > 0.0 && streetPower > 0.0) {
        vec4 field = ${rect};
        vec2 hit = streetXZ + mirrorRay.xz * (6.0 / max(0.32, mirrorRay.y));
        vec2 uv = (hit - field.xy) / field.zw;
        vec2 margin = min(uv, 1.0 - uv) * field.zw;
        float reach = smoothstep(0.0, 3.0, min(margin.x, margin.y));
        vec3 light = texture2D(streetIrradiance, uv).rgb;
        ${blend ? 'if (streetBlend != 0.0) light = mix(light, texture2D(streetIrradianceNext, uv).rgb, streetBlend);' : ''}
        // Preserve the warm edges of a pool even below overlapping lamps.
        outgoingLight += light * light * streetPower * reach * puddle * 0.68;
      }
    #endif
  `;
}

// Separate callback keeps Three's program cache distinct from snow-covered plazas.
export function wetStreet(shader) {
  clearedStreet(shader);
  wetPaving(shader);
}
