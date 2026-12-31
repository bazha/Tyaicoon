// SPDX-License-Identifier: GPL-3.0-or-later
import * as THREE from 'three';

// The bolt and a diffuse pool of light at its head share one transparent mesh.
// Build a branching ribbon only on a strike, reusing the same storage. The city
// depth buffer masks the lower end behind roofs. No new scene light or shadow.
function lightning(phone) {
  const steps = phone ? 24 : 36;
  const forks = phone ? 3 : 5;
  const vertices = 6 * (1 + steps + forks * 8);
  const position = new THREE.BufferAttribute(new Float32Array(vertices * 3), 3);
  const shape = new THREE.BufferAttribute(new Float32Array(vertices * 3), 3);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', position);
  geometry.setAttribute('shape', shape);
  const material = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, side: THREE.DoubleSide, forceSinglePass: true,
    blending: THREE.AdditiveBlending, uniforms: {opacity: {value: 0}},
    vertexShader: `
      attribute vec3 shape;
      varying vec3 vShape;
      void main() {
        vShape = shape;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: `
      varying vec3 vShape;
      uniform float opacity;
      void main() {
        float d = dot(vShape.xy, vShape.xy);
        float light = vShape.z < 0.0 ? 0.16 * exp(-4.5 * d)
          : vShape.z * (0.82 * exp(-75.0 * d) + 0.15 * exp(-4.0 * d));
        gl_FragColor = vec4(0.74, 0.83, 1.0, opacity * light);
      }`,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'Lightning';
  mesh.renderOrder = 99;
  mesh.frustumCulled = false;
  mesh.raycast = () => {};
  function strike(camera, depth, random) {
    // Freeze the strike in the world at the instant of discharge. Its centre
    // stays off the focus point even when looking straight down at the city.
    const projection = camera.projectionMatrix.elements;
    const halfHeight = depth / projection[5];
    const side = random() < 0.5 ? -1 : 1;
    mesh.quaternion.copy(camera.quaternion);
    mesh.position.set(side * (0.2 + random() * 0.26) * depth / projection[0], 0.94 * halfHeight, -depth)
      .applyQuaternion(camera.quaternion).add(camera.position);
    mesh.scale.setScalar(halfHeight);
    let at = 0;
    function quad(x, y, endX, endY, radius, gain) {
      for (const i of [0, 1, 2, 2, 1, 3]) {
        const sign = i % 2 ? 1 : -1;
        position.setXYZ(at, (i < 2 ? x : endX) + sign * radius, i < 2 ? y : endY, 0);
        shape.setXYZ(at++, sign, gain < 0 ? (i < 2 ? 1 : -1) : 0, gain);
      }
    }
    quad(0, 0.31, 0, -0.31, 0.45, -1);
    let x = 0, y = 0;
    for (let i = 0; i < steps; i++) {
      const next = x + (random() - 0.5) * 0.064 - x * 0.09;
      quad(x, y, next, y - 0.83 / steps, 0.021, 1 - 0.5 * i / steps);
      x = next;
      y -= 0.83 / steps;
      if (i % 7 === 3 && Math.floor(i / 7) < forks) {
        const slope = (random() < 0.5 ? -1 : 1) * (0.009 + 0.015 * random());
        let bx = x, by = y;
        for (let j = 0; j < 8; j++) {
          const tip = bx + slope + 0.032 * (random() - 0.5);
          quad(bx, by, tip, by - 0.026, 0.013, 0.54 * (1 - j / 8));
          bx = tip;
          by -= 0.026;
        }
      }
    }
    position.needsUpdate = shape.needsUpdate = true;
  }
  return {mesh, strike};
}

export function createThunderstorm({scene, phone, reducedMotion}) {
  let bolt, disposed = false;
  let wait = 1.5, age = Infinity, brightness = 0, seed = 167;
  const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
  function tick(dt, camera, distance, active) {
    if (disposed) return false;
    const visible = Boolean(bolt?.mesh.visible);
    if (!active || reducedMotion || distance >= 1700) {
      wait = 1.5;
      age = Infinity;
      if (visible) bolt.mesh.visible = false;
      return visible;
    }
    wait -= dt;
    age += dt;
    if (wait <= 0) {
      wait = 12 + 10 * random();
      // A low-angle view can see beyond the focus. From above, that same
      // depth would put the entire discharge underground.
      const down = -camera.getWorldDirection(new THREE.Vector3()).y;
      const steep = THREE.MathUtils.smoothstep(down, 0.45, 1);
      const depth = Math.min(camera.far * 0.85, Math.max(camera.near * 1.5, (1.13 - 0.48 * steep) * distance));
      const fog = scene.fog;
      const haze = !fog ? 0 : fog.near < 0 ? 0.6 * (1 - Math.exp(depth / fog.near))
        : THREE.MathUtils.smoothstep(depth, fog.near, fog.far);
      const daylight = THREE.MathUtils.smoothstep(scene.background?.g ?? 0, 0.05, 0.55);
      brightness = (0.42 + 0.5 * daylight) * (1 - haze) * (1 - THREE.MathUtils.smoothstep(distance, 900, 1700));
      if (brightness > 0) {
        if (!bolt) {
          bolt = lightning(phone);
          scene.add(bolt.mesh);
        }
        bolt.strike(camera, depth, random);
        age = 0;
      }
    }
    if (age >= 0.8) {
      if (visible) bolt.mesh.visible = false;
      return visible;
    }
    bolt.mesh.visible = true;
    const pulse = THREE.MathUtils.smoothstep(age, 0, 0.12) * (1 - THREE.MathUtils.smoothstep(age, 0.12, 0.8));
    bolt.mesh.material.uniforms.opacity.value = pulse * brightness;
    return true;
  }
  return {
    tick,
    dispose() {
      disposed = true;
      bolt?.mesh.removeFromParent();
      bolt?.mesh.geometry.dispose();
      bolt?.mesh.material.dispose();
      bolt = null;
    },
  };
}
