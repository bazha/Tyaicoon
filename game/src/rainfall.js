// SPDX-License-Identifier: GPL-3.0-or-later
import * as THREE from 'three';
import {weatherNow} from './weather-report.js';
import {liveWeather, manualWeather, onWeatherState} from './weather.js';
import {streetWetness, overcast} from './rain.js';

const liquid = type => ['rain', 'drizzle', 'freezing-rain', 'freezing-drizzle'].includes(type);
const drySeconds = 1200;
const previews = {
  dry: {cloud: 0, drops: 0, wet: 0},
  cloudy: {cloud: 1, drops: 0, wet: 0},
  light: {cloud: 0.9, drops: 0.4, wet: 0.7},
  heavy: {cloud: 1, drops: 1, wet: 1},
  drying: {cloud: 0.32, drops: 0, wet: 0.85},
};
export const rainChoices = Object.keys(previews);

// The interval gives a possible film of water, never another dose on each poll.
// An untyped total after snow is ambiguous. Only seed from known liquid precipitation.
export function rainTarget(report, now) {
  const conditions = weatherNow(report);
  const raining = conditions?.falling && liquid(conditions.type);
  const drops = !raining ? 0 : conditions.type.includes('drizzle') ? 0.23
    : conditions.intensity === 'heavy' ? 1 : conditions.intensity === 'light' ? 0.4 : 0.68;
  const cloud = report?.cloud?.cover ?? (conditions?.word === 'cloudy' ? 1 :
    conditions?.word === 'partly-cloudy' ? 0.45 : raining ? 0.85 : 0);
  const p = report?.precipitation;
  const recent = p?.rate > 0 && liquid(p.type)
    ? Math.max(0, Math.min(1, 0.4 + p.rate * 0.2) - Math.max(0, now - p.time) / drySeconds) : 0;
  return {drops, cloud, wet: Math.max(recent, raining ? 0.5 + drops * 0.5 : 0)};
}

// A bounded set of camera-local streaks. Rotate gravity into view space, wrap the
// volume around the camera, and depth-test against the city. Both endpoints of
// each segment share the same seed. No CPU particle updates or screen pass.
function makeDrops(phone) {
  const count = phone ? 720 : 2100;
  const positions = new Float32Array(count * 6);
  let seed = 163;
  for (let i = 0; i < positions.length; i += 6) {
    for (let j = 0; j < 3; j++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      positions[i + j] = positions[i + j + 3] = seed / 4294967296;
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  const uniforms = {phase: {value: new THREE.Vector3()}, fall: {value: new THREE.Vector3()}, opacity: {value: 0}, depth: {value: 0}};
  const material = new THREE.ShaderMaterial({
    name: 'Rain streaks', transparent: true, depthWrite: false, uniforms,
    vertexShader: `
      uniform vec3 phase, fall;
      uniform float depth;
      varying float strength;
      void main() {
        vec3 box = vec3(26.0 / projectionMatrix[0][0], 26.0 / projectionMatrix[1][1], 13.0);
        vec3 offset = (fract(position + phase) - 0.5) * box;
        offset.z -= 11.0;
        float head = float(gl_VertexID % 2);
        float distanceFade = smoothstep(4.5, 6.0, -offset.z) * (1.0 - smoothstep(14.0, 17.5, -offset.z));
        strength = distanceFade * mix(0.13, 1.0, head);
        offset += head * fall * (0.014 + 0.014 * position.x);
        gl_Position = projectionMatrix * vec4(offset * depth, 1.0);
      }`,
    fragmentShader: `
      uniform float opacity;
      varying float strength;
      void main() {
        gl_FragColor = vec4(0.83, 0.9, 0.97, strength * opacity);
      }`,
  });
  const lines = new THREE.LineSegments(geometry, material);
  lines.name = 'Rain';
  lines.frustumCulled = false;
  lines.renderOrder = 100;
  return lines;
}

export function createRain({scene, phone, reducedMotion, preview, now = () => Date.now() / 1000}) {
  let choice = rainChoices.includes(preview) ? preview : '';
  let lines, last, target, wet, cloud, intensity;
  const rotation = new THREE.Quaternion();
  function refresh() {
    const report = manualWeather() ? null : liveWeather();
    target = previews[choice] ?? rainTarget(report, now());
    // Each manual example starts with its stated surface. Clearing it restores the current report.
    if (last == null || choice || !report) wet = target.wet;
    else wet = Math.max(wet, target.wet);
    if (last == null) cloud = target.cloud;
    intensity = target.drops;
  }
  refresh();
  const unsubscribe = onWeatherState(() => { if (!choice) refresh(); });
  function tick(time, camera, distance) {
    const dt = last == null ? 0 : Math.max(0, time - last) / 1000;
    last = time;
    const change = Math.min(1, dt / 2);
    cloud += Math.min(change, Math.max(-change, target.cloud - cloud));
    if (!intensity) wet = Math.max(0, wet - dt / (choice === 'drying' ? 30 : drySeconds));
    // During drying only request a new frame at a visible change of shade.
    const film = Math.round(wet * 255) / 255;
    const previous = lines?.visible;
    const changed = overcast.value !== cloud || streetWetness.value !== film;
    overcast.value = cloud;
    streetWetness.value = film;
    const fade = 1 - THREE.MathUtils.smoothstep(distance, 550, 1700);
    if (!intensity || !fade || reducedMotion) {
      if (lines) lines.visible = false;
      return changed || Boolean(previous);
    }
    if (!lines) {
      lines = makeDrops(phone);
      scene.add(lines);
    }
    lines.visible = true;
    const uniforms = lines.material.uniforms;
    // Integrate small increments in view space. Rotating the camera must not
    // rotate all elapsed motion and fling drops across the screen.
    const fall = uniforms.fall.value.set(0.55, -8, 0.25).applyQuaternion(rotation.copy(camera.quaternion).invert());
    const phase = uniforms.phase.value, projection = camera.projectionMatrix.elements;
    const step = Math.min(dt, 0.15);
    phase.x = (phase.x + step * fall.x * projection[0] / 26) % 1;
    phase.y = (phase.y + step * fall.y * projection[5] / 26) % 1;
    phase.z = (phase.z + step * fall.z / 13) % 1;
    uniforms.opacity.value = fade * (0.35 + 0.23 * intensity);
    uniforms.depth.value = Math.max(1, camera.near / 4);
    lines.geometry.setDrawRange(0, 2 * Math.round(lines.geometry.attributes.position.count * 0.5 * intensity * fade));
    return true;
  }
  return {
    tick,
    get choice() { return choice; },
    choose(value) {
      choice = rainChoices.includes(value) ? value : '';
      refresh();
      wet = target.wet;
    },
    dispose() {
      unsubscribe();
      lines?.removeFromParent();
      lines?.geometry.dispose();
      lines?.material.dispose();
      overcast.value = streetWetness.value = 0;
    },
  };
}
