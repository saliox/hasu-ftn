'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { gpuTier, recommendRenderer, recommendFpsCap, screenUnderused, recommendFromMeasurements } = require('../hw/recommend');
const { builtinProfiles } = require('../config/profiles');

test('gpuTier : familles connues', () => {
  assert.strictEqual(gpuTier('NVIDIA GeForce RTX 3060'), 'high');
  assert.strictEqual(gpuTier('NVIDIA GeForce RTX 4070 SUPER'), 'high');
  assert.strictEqual(gpuTier('NVIDIA GeForce GTX 1660 Ti'), 'mid');
  assert.strictEqual(gpuTier('NVIDIA GeForce GTX 1060 6GB'), 'mid');
  assert.strictEqual(gpuTier('NVIDIA GeForce GTX 750 Ti'), 'low');
  assert.strictEqual(gpuTier('AMD Radeon RX 6700 XT'), 'high');
  assert.strictEqual(gpuTier('AMD Radeon RX 580'), 'mid');
  assert.strictEqual(gpuTier('Intel(R) UHD Graphics 630'), 'low');
  assert.strictEqual(gpuTier('AMD Radeon(TM) Graphics'), 'low'); // iGPU Ryzen
});

test('gpuTier : inconnu → VRAM tranche', () => {
  assert.strictEqual(gpuTier('GPU Mystère', 12), 'high');
  assert.strictEqual(gpuTier('GPU Mystère', 4), 'mid');
  assert.strictEqual(gpuTier('GPU Mystère', 2), 'low');
  assert.strictEqual(gpuTier('GPU Mystère'), 'mid'); // sans VRAM : prudent
  assert.strictEqual(gpuTier('GPU Mystère', NaN), 'mid'); // NaN ≠ « low »
});

test('recommendRenderer', () => {
  assert.strictEqual(recommendRenderer('low'), 'Performance');
  assert.strictEqual(recommendRenderer('mid'), 'DirectX 11');
  assert.strictEqual(recommendRenderer('high'), 'DirectX 12');
});

test('recommendFpsCap : GPU limite → cap = Hz, une seule option', () => {
  const opts = recommendFpsCap({ hz: 144, fpsAvgMeasured: 90 });
  assert.strictEqual(opts.length, 1);
  assert.strictEqual(opts[0].cap, 144);
});

test('recommendFpsCap : GPU large → 3 options, 2×Hz par défaut', () => {
  const opts = recommendFpsCap({ hz: 144, fpsAvgMeasured: 300 });
  assert.strictEqual(opts.length, 3);
  assert.strictEqual(opts.find((o) => o.default).cap, 288);
});

test('screenUnderused', () => {
  const r = screenUnderused(60, 144);
  assert.ok(r && r.message.includes('144'));
  assert.strictEqual(screenUnderused(144, 144), null);
  // Windows rapporte souvent 59 pour un 60 Hz : pas de harcèlement
  assert.strictEqual(screenUnderused(59, 60), null);
});

test('recommendFpsCap : hz absent/zéro → repli sur 60, jamais de NaN', () => {
  for (const hz of [undefined, 0, NaN]) {
    const opts = recommendFpsCap({ hz, fpsAvgMeasured: 300 });
    for (const o of opts) {
      assert.ok(o.cap === 0 || Number.isFinite(o.cap), `cap invalide: ${o.cap}`);
      assert.ok(!/undefined|NaN/.test(o.label), `label invalide: ${o.label}`);
    }
    assert.strictEqual(opts.find((o) => o.default).cap, 120); // 2×60
  }
});

test('recommendFromMeasurements', () => {
  assert.strictEqual(recommendFromMeasurements({ gpuBoundRatio: 0.9 }).bottleneck, 'gpu');
  assert.strictEqual(recommendFromMeasurements({ gpuBoundRatio: 0.1 }).bottleneck, 'cpu');
  assert.strictEqual(recommendFromMeasurements({ gpuBoundRatio: 0.5 }).bottleneck, 'mixed');
  assert.strictEqual(recommendFromMeasurements({ gpuBoundRatio: null }), null);
});

test('builtinProfiles : ajustés au tier et au Hz', () => {
  const comp = builtinProfiles('high', 240).find((p) => p.name === 'Compétitif');
  assert.strictEqual(comp.settings.FrameRateLimit, '480.000000');
  const eq = builtinProfiles('low', 60).find((p) => p.name === 'Équilibré');
  assert.strictEqual(eq.settings.FrameRateLimit, '60.000000');
  assert.strictEqual(eq.settings['sg.ShadowQuality'], '0');
  // les 3 profils existent et n'ont que des valeurs string (format ini)
  for (const p of builtinProfiles()) {
    for (const v of Object.values(p.settings)) assert.strictEqual(typeof v, 'string');
  }
  // hz indisponible → repli 60, jamais « NaN.000000 » dans l'ini
  for (const p of builtinProfiles('mid', undefined)) {
    assert.ok(!/NaN|undefined/.test(p.settings.FrameRateLimit), p.settings.FrameRateLimit);
  }
});
