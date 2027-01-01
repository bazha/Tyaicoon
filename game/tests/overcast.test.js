import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {overcast, reflectedSky} from '../src/rain.js';
import {cloudLighting, createHemisphere} from '../src/sky-light.js';
import {createSkyDome} from '../src/sky-dome.js';
import {lightAt} from '../src/start-time.js';

test.afterEach(() => { overcast.value = 0; });

const noon = Date.UTC(2026, 5, 21, 12);
function view(light) {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(light.background);
  scene.fog = new THREE.Fog(light.background, 1, 200);
  const hemisphere = createHemisphere(light);
  const dome = createSkyDome();
  const sun = new THREE.Vector3().copy(light.sun.vector);
  let direct = light.sunLight.intensity;
  const update = cloudLighting(scene, hemisphere, {setLight: ({intensity}) => { direct = intensity; }});
  return cover => {
    overcast.value = cover;
    update(light);
    dome.update(scene.background, sun);
    const {horizon, zenith, sunGlow, sunDirection} = dome.mesh.material.uniforms;
    assert.ok(sunDirection.value.equals(sun));
    assert.ok(horizon.value.equals(scene.fog.color));
    assert.ok(reflectedSky.value.horizon.equals(horizon.value));
    assert.ok(reflectedSky.value.zenith.equals(zenith.value));
    assert.ok(reflectedSky.value.glow.equals(dome.mesh.material.uniforms.horizonGlow.value));
    return {direct, diffuse: hemisphere.intensity, sky: horizon.value.getHex(), zenith: zenith.value.getHex(), glow: sunGlow.value};
  };
}

test('cloud cover softens shadows, dims the sun and clears without accumulating changes', () => {
  const frame = view(lightAt(noon, 49, 0));
  const clear = frame(0), part = frame(0.5), cloudy = frame(1);
  assert.ok(clear.direct > part.direct && part.direct > cloudy.direct);
  assert.ok(clear.diffuse < part.diffuse && part.diffuse < cloudy.diffuse);
  assert.notEqual(clear.sky, cloudy.sky);
  assert.notEqual(clear.zenith, cloudy.zenith);
  assert.equal(cloudy.glow, 0);
  assert.deepEqual(frame(0.5), part);
  assert.deepEqual(frame(0), clear);
});

test('overcast leaves night alone and avoids double-counting clouds in radiation estimates', () => {
  const night = view(lightAt(noon - 43200000, 49, 0));
  assert.deepEqual(night(1), night(0));
  const day = view({...lightAt(noon, 49, 0, [180, 95, 110]), hasRadiation: true});
  const clear = day(0), cloudy = day(1);
  assert.equal(clear.direct, cloudy.direct);
  assert.equal(clear.diffuse, cloudy.diffuse);
  assert.notEqual(clear.sky, cloudy.sky);
});

test('constant cover follows the latest clock paint and clears to its baseline', () => {
  const first = lightAt(noon, 49, 0), second = lightAt(noon + 5 * 3600000, 49, 0);
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(first.background);
  const hemisphere = createHemisphere(first);
  let direct;
  const update = cloudLighting(scene, hemisphere, {setLight: ({intensity}) => { direct = intensity; }});
  overcast.value = 0.8;
  update(first);
  const initial = direct;
  update(second);
  assert.ok(direct < initial);
  overcast.value = 0;
  update(second);
  assert.equal(direct, second.sunLight.intensity);
  assert.equal(hemisphere.intensity, second.hemisphere.intensity);
});
