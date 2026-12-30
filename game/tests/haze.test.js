// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {hazeFor, PROFILES} from '../src/device-profile.js';
import {createHaze} from '../src/haze.js';
import {HAZE2, haze2Length} from '../src/haze2.js';

function viewer({distance = 100, angle = 60, profile = PROFILES.low, surveyMode = false, haze2 = false,
  search = '', introRun} = {}) {
  const scene = {background: new THREE.Color(0xdce5e9)};
  const camera = {position: new THREE.Vector3(0, distance, 0)};
  const controls = {target: new THREE.Vector3(), getPolarAngle: () => THREE.MathUtils.degToRad(angle)};
  const haze = createHaze({scene, params: new URLSearchParams(search), surveyMode, haze2,
    haze2Cap: profile.massing.hazeCap, hazeRange: d => hazeFor(profile, d),
    view: () => ({camera, controls, experience: {strategicDistance: 6000}, introRun})});
  const sharedFog = scene.fog;
  return {...haze, band(fog) {
    haze.updateHaze(fog);
    assert.equal(scene.fog, sharedFog);
    return {near: scene.fog.near, far: scene.fog.far};
  }};
}

test('fog leaves the street and focus readable, stays inside profile limits and clears exactly', () => {
  for (const profile of Object.values(PROFILES)) {
    for (const distance of [6, 40, 100, 250, 500, 600, 900, 1500, 3000]) {
      const {band} = viewer({profile, distance});
      const clear = band(), half = band(0.5), dense = band(1);
      assert.deepEqual(clear, hazeFor(profile, distance));
      assert.ok(dense.near >= 40 && dense.near < dense.far);
      assert.ok(dense.near <= half.near && half.near <= clear.near);
      assert.ok(dense.far <= half.far && half.far <= clear.far);
      // Minimal already has 11.8% haze at the focus at 500–600 m.
      assert.ok(THREE.MathUtils.smoothstep(distance, dense.near, dense.far) < 0.12);
      assert.ok(THREE.MathUtils.smoothstep(Math.max(320, 1.75 * distance), dense.near, dense.far) > 0.6);
      assert.deepEqual(band(0), clear);
    }
  }
});

test('top-down, strategic, disabled and survey views retain their existing fog bands', () => {
  for (const haze2 of [false, true]) {
    for (const opts of [{angle: 10}, {distance: 6200}, {search: 'haze=0'}]) {
      const {band} = viewer({...opts, haze2});
      assert.deepEqual(band(1), band());
    }
  }
  const survey = viewer({surveyMode: true});
  survey.setFog(true, 180, 820);
  assert.deepEqual(survey.band(1), {near: 180, far: 820});
  survey.setFog(false);
  assert.deepEqual(survey.band(1), {near: 1e9, far: 2e9});
});

test('aerial perspective thickens within the existing cap and keeps the traffic cutoff', () => {
  const {band} = viewer({haze2: true});
  const clear = band(), dense = band(1);
  assert.equal(clear.near, -haze2Length(100));
  assert.ok(clear.near < dense.near && dense.near < 0);
  assert.equal(clear.far, dense.far);
  const focus = HAZE2.cap * (1 - Math.exp(100 / dense.near));
  assert.ok(focus > HAZE2.target && focus < 0.3);
  assert.deepEqual(band(0), clear);
});

test('the opening uses the landing view for weather too', () => {
  const introRun = {active: () => true, streamView: () => ({distance: 900, polar: Math.PI / 3})};
  assert.deepEqual(viewer({distance: 20, introRun}).band(1), viewer({distance: 900}).band(1));
});
