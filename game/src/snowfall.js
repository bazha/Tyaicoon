// SPDX-License-Identifier: GPL-3.0-or-later
import * as THREE from 'three';

// One camera-local volume. Each point carries a fixed seed, not a position to
// upload every frame. Near and far ends fade before the flake wraps around.
function makeFlakes(count) {
  const seeds = new Float32Array(count * 3);
  let seed = 165;
  for (let i = 0; i < seeds.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    seeds[i] = seed / 4294967296;
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(seeds, 3));
  const material = new THREE.ShaderMaterial({
    name: 'Snowflakes', transparent: true, depthTest: true, depthWrite: false,
    uniforms: {phase: {value: new THREE.Vector3()}, flutter: {value: 0}, opacity: {value: 0}, depth: {value: 1}},
    vertexShader: `
      uniform vec3 phase;
      uniform float flutter, opacity, depth;
      varying float strength;
      void main() {
        vec3 box = vec3(32.0 / projectionMatrix[0][0], 32.0 / projectionMatrix[1][1], 13.0);
        vec3 offset = (fract(position + phase) - 0.5) * box;
        offset.z -= 11.0;
        float z = -offset.z;
        float size = fract(float(gl_VertexID) * 0.618034);
        // Integer harmonics keep the flutter continuous over a full turn.
        float angle = flutter * (2.0 + floor(3.0 * size)) + position.z * 31.0;
        offset.x += 0.20 * sin(angle) + 0.13 * sin(flutter + position.x * 17.0);
        offset.y += 0.08 * cos(angle + position.y * 19.0);
        float fade = smoothstep(4.5, 6.5, z) * (1.0 - smoothstep(14.0, 16.0, z));
        strength = opacity * fade * mix(0.55, 1.0, size);
        gl_PointSize = clamp((19.0 + 20.0 * size) / z, 1.5, 5.0);
        gl_Position = projectionMatrix * vec4(offset * depth, 1.0);
      }`,
    fragmentShader: `
      varying float strength;
      void main() {
        vec2 p = 2.0 * gl_PointCoord - 1.0;
        float soft = 1.0 - smoothstep(0.02, 1.0, dot(p, p));
        gl_FragColor = vec4(0.95, 0.98, 1.0, strength * soft);
      }`,
  });
  const flakes = new THREE.Points(geometry, material);
  flakes.name = 'Snowfall';
  flakes.frustumCulled = false;
  flakes.renderOrder = 101;
  return flakes;
}

export function createSnowfall({scene, phone, reducedMotion}) {
  let flakes;
  const capacity = phone ? 720 : 2100;
  const rotation = new THREE.Quaternion(), velocity = new THREE.Vector3();
  function tick(dt, camera, distance, intensity, wind) {
    const fade = 1 - THREE.MathUtils.smoothstep(distance, 550, 1700);
    const count = Math.round(capacity * intensity * fade);
    if (!count || reducedMotion) {
      const wasVisible = Boolean(flakes?.visible);
      if (flakes) flakes.visible = false;
      return wasVisible;
    }
    if (!flakes) {
      flakes = makeFlakes(capacity);
      scene.add(flakes);
    }
    flakes.visible = true;
    const {phase, flutter, opacity, depth} = flakes.material.uniforms;
    const projection = camera.projectionMatrix.elements;
    // Rotate only this frame's displacement. Neither a wind change nor a
    // camera turn should rotate the entire trajectory of every flake.
    velocity.copy(wind);
    velocity.y = -1.35;
    velocity.applyQuaternion(rotation.copy(camera.quaternion).invert());
    const step = Math.min(0.15, Math.max(0, dt));
    const p = phase.value;
    p.x = (p.x + step * velocity.x * projection[0] / 32) % 1;
    p.y = (p.y + step * velocity.y * projection[5] / 32) % 1;
    p.z = (p.z + step * velocity.z / 13) % 1;
    flutter.value = (flutter.value + step * 0.72) % (2 * Math.PI);
    opacity.value = fade * (0.65 + 0.25 * intensity);
    depth.value = Math.max(1, camera.near / 4);
    flakes.geometry.setDrawRange(0, count);
    return true;
  }
  return {
    tick,
    dispose() {
      flakes?.removeFromParent();
      flakes?.geometry.dispose();
      flakes?.material.dispose();
      flakes = null;
    },
  };
}
