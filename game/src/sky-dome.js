// Gradient sky for the game view (game/README.md). The horizon colour is the haze colour (scene.background,
// which city-clock.js sets from sun.js skyState), so distant ground melts into the sky at every hour; the zenith
// and the sun glow come from the same sun model. Drawn first, without depth, at the far plane: nothing can be
// hidden behind it and the far plane does not have to reach it. Survey mode keeps the flat background.
import * as THREE from 'three';
import {skyState} from './sun.js';
import {overcast, reflectedSky} from './rain.js';

const cloudZenith = new THREE.Color(0x919da9);
// Fade out before twilight so clouds never brighten the night sky.
export const cloudShade = elevation => overcast.value * THREE.MathUtils.smoothstep(elevation, -1, 7);

export function createSkyDome() {
  const uniforms = {
    horizon: {value: new THREE.Color()},
    zenith: {value: new THREE.Color()},
    sunDirection: {value: new THREE.Vector3(0, 1, 0)},
    sunColor: {value: new THREE.Color('#fff2d6')},
    sunGlow: {value: 0},
    // Warm city glow just above the horizon (?night=2 only; black otherwise, which adds nothing).
    horizonGlow: {value: new THREE.Color(0x000000)},
  };
  const material = new THREE.ShaderMaterial({
    name: 'sky dome',
    uniforms,
    vertexShader: /* glsl */`
      varying vec3 vDirection;
      void main() {
        vDirection = position;
        // Rotation only: the dome is centred on the camera wherever it is.
        vec4 clip = projectionMatrix * vec4(mat3(viewMatrix) * position, 1.0);
        gl_Position = clip.xyww;
      }`,
    fragmentShader: /* glsl */`
      uniform vec3 horizon;
      uniform vec3 zenith;
      uniform vec3 sunDirection;
      uniform vec3 sunColor;
      uniform float sunGlow;
      uniform vec3 horizonGlow;
      varying vec3 vDirection;
      void main() {
        vec3 d = normalize(vDirection);
        float up = clamp(d.y, 0.0, 1.0);
        // Most of the change happens in the lowest 30 degrees, as in a real sky.
        vec3 colour = mix(horizon, zenith, pow(smoothstep(0.0, 0.85, up), 0.6));
        colour += horizonGlow * smoothstep(-0.03, 0.0, d.y) * (1.0 - smoothstep(0.0, 0.22, up));
        float toward = max(dot(d, normalize(sunDirection)), 0.0);
        colour += sunColor * sunGlow * (0.35 * pow(toward, 8.0) + 0.6 * pow(toward, 256.0));
        gl_FragColor = vec4(colour, 1.0);
        #include <colorspace_fragment>
      }`,
    side: THREE.BackSide,
    depthTest: false,
    depthWrite: false,
    fog: false,
    toneMapped: false,
  });
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(1, 48, 24), material);
  mesh.name = 'Sky dome';
  mesh.frustumCulled = false;
  mesh.renderOrder = -1e6;
  mesh.matrixAutoUpdate = false;
  return {
    mesh,
    // background: the haze colour (scene.background); sun: the vector from the ground toward the sun.
    update(background, sun) {
      uniforms.horizon.value.copy(background);
      const elevation = Math.asin(THREE.MathUtils.clamp(sun.y / Math.max(1e-6, sun.length()), -1, 1)) * 180 / Math.PI;
      const state = skyState(elevation);
      const shade = cloudShade(elevation);
      uniforms.zenith.value.setHex(state.zenith).lerp(cloudZenith, shade);
      uniforms.horizonGlow.value.setHex(state.glow ?? 0x000000);
      reflectedSky.value.horizon.copy(uniforms.horizon.value);
      reflectedSky.value.zenith.copy(uniforms.zenith.value);
      reflectedSky.value.glow.copy(uniforms.horizonGlow.value);
      uniforms.sunDirection.value.copy(sun);
      uniforms.sunGlow.value = THREE.MathUtils.smoothstep(elevation, -4, 4) * (1 - shade);
    },
  };
}
