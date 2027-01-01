// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import {ShaderLib} from 'three';
import {createSharedResources} from '../src/tile-build.js';
import {irradianceMaterial} from '../src/street-lighting.js';
import {fadePartner} from '../src/hlod-fade.js';
import {reflectedSky, streetWetness} from '../src/rain.js';

function compile(material) {
  const shader = {...ShaderLib.standard, uniforms: {}};
  material.onBeforeCompile(shader);
  return shader;
}

test('road decks, tiled streets and plazas reuse the film uniform without wetting markings or rail', () => {
  const city = createSharedResources();
  const street = city.streetMaterials('main'), deck = city.streetMaterials('deck:1');
  const geo = kind => city.material('geo:' + kind, {color: '#607080'});
  const road = street('asphalt');
  for (const mat of [road, deck('asphalt'), street('pavement'), street('stone'), street('cyclePavers'),
    street('transit'), geo('road'), geo('bridge'), geo('path'), geo('plaza')]) {
    const shader = compile(mat);
    assert.equal(shader.uniforms.streetWetness, streetWetness);
    assert.equal(shader.uniforms.reflectedSky, reflectedSky);
    assert.match(shader.fragmentShader, /roughnessFactor = mix/);
    assert.match(shader.fragmentShader, /standingWater\(metres, up, streetWetness\)/);
    assert.match(shader.fragmentShader, /mirrorRay = reflect\(-geometryViewDir, normal\)/);
    assert.doesNotMatch(shader.fragmentShader, /gl_FragCoord|samplerCube/);
    assert.deepEqual(shader.fragmentShader.match(/texture2D|sampler2D/g), ShaderLib.standard.fragmentShader.match(/texture2D|sampler2D/g));
  }
  for (const mat of [street('marking'), street('gravel'), street('lawn'), geo('railHead')]) {
    assert.equal(compile(mat).uniforms.streetWetness, undefined);
    assert.notEqual(mat.customProgramCacheKey(), road.customProgramCacheKey());
  }
  assert.doesNotMatch(compile(geo('plaza')).fragmentShader, /SNOW_CLEARED/);
  assert.notEqual(geo('plaza').customProgramCacheKey(), road.customProgramCacheKey());
  city.dispose();
});

test('night light fields and tile fades retain the same wetness and draw order', () => {
  const city = createSharedResources();
  const street = city.streetMaterials('main')('asphalt');
  const lit = irradianceMaterial(street, {rect: [0, 0, 100, 100], texture: null}, {value: 1});
  const twin = fadePartner(lit);
  for (const mat of [lit, twin]) {
    const shader = compile(mat);
    assert.equal(shader.uniforms.streetWetness, streetWetness);
    assert.match(shader.fragmentShader, /#define SNOW_CLEARED/);
    assert.match(shader.fragmentShader, /if \(puddle > 0.0 && streetPower > 0.0\)/);
    assert.match(shader.fragmentShader, /vec2 hit = streetXZ \+ mirrorRay.xz/);
    assert.match(shader.fragmentShader, /float wetSheen[\s\S]+outgoingLight \+= diffuseColor.rgb \* texture2D\(streetIrradiance,/);
  }
  twin.dispose();
  lit.dispose();
  city.dispose();
});
