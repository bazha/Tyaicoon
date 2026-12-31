// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import {createSnowPack} from '../src/snow-pack.js';
import {weather, clearWeather, setManualWeather, setDefaultWeather, setWeather, liveWeather} from '../src/weather.js';

function setup(t, snow = 0) {
  setDefaultWeather({snow}, {replaceReport: true});
  const pack = createSnowPack();
  t.after(() => {
    pack.dispose();
    assert.equal(weather.simulatedSnow, null);
    setManualWeather(null);
    clearWeather();
  });
  const advance = seconds => { for (let i = 0; i < seconds; i++) pack.tick(1); };
  return {pack, advance};
}

test('accelerated previews share their cover, respect the bounds and leave water and reports alone', t => {
  const {pack, advance} = setup(t, 0.6);
  const ice = weather.ice;
  pack.refresh(null, 'settling', 1);
  advance(14);
  assert.equal(weather.surface, 0.5);
  pack.refresh(null, 'thaw', 0);
  advance(7);
  assert.equal(weather.surface, 0.25);
  advance(21);
  assert.equal(weather.surface, 0);
  assert.equal(pack.tick(1), false);
  assert.equal(weather.snow, 0.6);
  assert.equal(weather.ice, ice);
  pack.refresh(null, 'settling', 1);
  advance(35);
  assert.equal(weather.surface, 1);
  pack.refresh(null, '', 0);
  pack.tick(0);
  assert.equal(weather.surface, 0.6);
  assert.equal(weather.simulatedSnow, null);
});

test('fresh readings take priority, duplicates do not restart a change and zero clears immediately', t => {
  const {pack, advance} = setup(t, 0.7);
  function observe(cover) {
    setWeather({snow: cover}, {live: true, cover, time: 123, provider: 'fictional'});
    pack.refresh({...liveWeather(), temperature: {value: -5}}, '', 1);
    pack.tick(0);
  }
  observe(0.2);
  assert.equal(weather.surface, 0.2);
  observe(0.8);
  advance(9);
  assert.equal(weather.surface, 0.4);
  observe(0.8);
  advance(9);
  assert.equal(weather.surface, 0.6);
  assert.equal(liveWeather().snow.cover, 0.8);
  observe(0);
  advance(3600);
  assert.equal(weather.surface, 0);
  clearWeather();
  pack.refresh(null, '', 0);
  pack.tick(0);
  assert.equal(weather.surface, 0.7);
});

test('only cold snowfall builds a model without a ground reading, warmth melts it and expiry restores calendar', t => {
  const {pack, advance} = setup(t);
  const cold = {temperature: {value: -2}};
  pack.refresh(null, '', 1);
  advance(300);
  assert.equal(weather.simulatedSnow, null);
  pack.refresh(cold, '', 0);
  advance(300);
  assert.equal(weather.surface, 0);
  pack.refresh(cold, '', 1);
  pack.tick(3600);
  assert.equal(weather.surface, 0);
  advance(3599);
  assert.equal(weather.surface, 0.35);
  pack.refresh(cold, '', 0);
  advance(60);
  assert.equal(weather.surface, 0.35);
  pack.refresh({temperature: {value: 5}}, '', 0);
  advance(3600);
  assert.equal(weather.surface, 0.15);
  pack.refresh(null, '', 0);
  pack.tick(0);
  assert.equal(weather.surface, 0);
});

test('a pinned surface or host report blocks automatic accumulation', t => {
  const {pack, advance} = setup(t);
  for (const apply of [setWeather, setManualWeather]) {
    apply({snow: 0.3});
    pack.refresh({temperature: {value: -10}}, '', 1);
    advance(1800);
    assert.equal(weather.surface, 0.3);
    assert.equal(weather.simulatedSnow, null);
  }
});

test('moving the snow slider takes over an estimated surface before the next frame', t => {
  const {pack, advance} = setup(t);
  pack.refresh({temperature: {value: -5}}, '', 1);
  advance(360);
  assert.equal(weather.surface, 0.035);
  setManualWeather({snow: 0.55});
  assert.equal(weather.surface, 0.55);
  pack.refresh(null, '', 0);
  pack.tick(1);
  assert.equal(weather.surface, 0.55);
});

test('thaw builds contrast gradually, carries through a repeated poll and clears at the end', t => {
  const {pack, advance} = setup(t, 0.7);
  const warm = {temperature: {value: 5}};
  pack.refresh(warm, '', 0);
  pack.tick(0);
  assert.equal(weather.melt, 0);
  advance(900);
  assert.equal(weather.melt, 0.05);
  pack.refresh(warm, '', 0);
  advance(900);
  assert.equal(weather.melt, 0.1);
  assert.equal(weather.surface, 0.6);
  pack.refresh({temperature: {value: -5}}, '', 1);
  advance(1800);
  assert.equal(weather.melt, 0);
  assert.equal(weather.snow, 0.7);
  pack.refresh(null, 'thaw', 0);
  advance(12);
  assert.ok(weather.melt > 0);
  advance(16);
  assert.equal(weather.surface, 0);
  assert.equal(weather.melt, 0);
});

test('a changing reading limits thaw to the gap and a clear reading cancels all remaining contrast', t => {
  const {pack, advance} = setup(t);
  const observe = cover => {
    setWeather({snow: cover}, {live: true, cover, time: 23, provider: 'fictional'});
    pack.refresh(liveWeather(), '', 0);
    pack.tick(0);
  };
  observe(0.9);
  observe(0.5);
  advance(9);
  assert.equal(weather.melt, 0.2);
  assert.equal(weather.surface, 0.7);
  advance(10);
  assert.equal(weather.melt, 0);
  assert.equal(weather.surface, 0.5);
  observe(0.9);
  advance(5);
  assert.equal(weather.melt, 0);
  observe(0.2);
  advance(4);
  assert.ok(weather.melt > 0);
  observe(0);
  assert.equal(weather.melt, 0);
  assert.equal(weather.surface, 0);
});
