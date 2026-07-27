'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { StutterDetector, diagnose, gpuBoundRatio } = require('../perf/stutter');

function feedFrames(det, count, ft, startT, stepMs = 5) {
  let t = startT;
  for (let i = 0; i < count; i++) {
    det.push(ft, t);
    t += stepMs;
  }
  return t;
}

test('StutterDetector : pas de spike pendant le warmup ni en régime stable', () => {
  const det = new StutterDetector();
  const episodes = [];
  det.on('episode', (e) => episodes.push(e));
  const t = feedFrames(det, 300, 5, 1_000_000);
  det.flush(t);
  assert.strictEqual(episodes.length, 0);
});

test('StutterDetector : spikes rapprochés regroupés en un épisode', () => {
  const det = new StutterDetector();
  const episodes = [];
  det.on('episode', (e) => episodes.push(e));
  let t = feedFrames(det, 200, 5, 1_000_000); // médiane 5 ms
  // 3 spikes à 60 ms espacés de 500 ms → même épisode
  det.push(60, t); det.push(60, t + 500); det.push(60, t + 1000);
  det.flush(t + 10_000);
  assert.strictEqual(episodes.length, 1);
  assert.strictEqual(episodes[0].spikes, 3);
  assert.strictEqual(episodes[0].worstFrametimeMs, 60);
});

test('StutterDetector : spikes éloignés → épisodes distincts', () => {
  const det = new StutterDetector();
  const episodes = [];
  det.on('episode', (e) => episodes.push(e));
  let t = feedFrames(det, 200, 5, 1_000_000);
  det.push(60, t);
  t = feedFrames(det, 50, 5, t + 5); // 250 ms de calme… pas assez pour fermer
  det.push(60, t + 5000);            // 5 s après le 1er spike → nouvel épisode
  det.flush(t + 20_000);
  assert.strictEqual(episodes.length, 2);
});

test('StutterDetector : à haut FPS, un petit à-coup n’est pas un spike (seuil 25 ms)', () => {
  const det = new StutterDetector();
  const episodes = [];
  det.on('episode', (e) => episodes.push(e));
  let t = feedFrames(det, 200, 2.5, 1_000_000); // 400 FPS
  det.push(8, t); // 2.5→8 ms = 3.2× la médiane, mais < 25 ms → pas un spike perceptible
  det.flush(t + 10_000);
  assert.strictEqual(episodes.length, 0);
});

test('diagnose : throttle GPU domine quand actif', () => {
  const d = diagnose({
    recentGamePatchHours: 100, driverChangedRecently: false, sessionAgeMin: 30,
    topProcess: { name: 'chrome', cpuPct: 5 },
    gpu: { tempC: 91, throttleActive: true },
    ramFreeMb: 8000, gpuBoundRatio: 0.2,
  });
  assert.strictEqual(d[0].cause, 'thermal');
});

test('diagnose : patch récent + début de session → shaders', () => {
  const d = diagnose({ recentGamePatchHours: 2, driverChangedRecently: false, sessionAgeMin: 4 });
  assert.strictEqual(d[0].cause, 'shaders');
});

test('diagnose : aucun signal → aucune cause affirmée', () => {
  const d = diagnose({ sessionAgeMin: 60 });
  assert.strictEqual(d.length, 0);
});

test('StutterDetector : une chute de FPS durable ne fige plus la médiane', () => {
  // Régression : les spikes exclus de l'historique figeaient la médiane à
  // 5 ms → chaque frame d'un endgame à 35 fps restait un « spike » à vie.
  const det = new StutterDetector();
  const episodes = [];
  det.on('episode', (e) => episodes.push(e));
  let t = feedFrames(det, 200, 5, 1_000_000); // régime 200 fps
  for (let i = 0; i < 300; i++) { det.push(28.6, t); t += 30; } // chute stable à 35 fps
  det.flush(t + 10_000);
  const totalSpikes = episodes.reduce((s, e) => s + e.spikes, 0);
  assert.ok(episodes.length >= 1, 'la transition doit produire au moins un épisode');
  assert.ok(totalSpikes < 150, `la médiane doit s'adapter (spikes=${totalSpikes}, attendu < 150)`);
  // une fois adaptée, les frames à 28,6 ms ne sont plus des spikes
  const after = [];
  det.on('episode', (e) => after.push(e));
  for (let i = 0; i < 100; i++) { det.push(28.6, t); t += 30; }
  det.flush(t + 10_000);
  assert.strictEqual(after.length, 0);
});

test('gpuBoundRatio : PresentMon 2.x', () => {
  const rows = [
    { FrameTime: '20', GPUBusy: '19' },  // GPU-bound
    { FrameTime: '20', GPUBusy: '18' },  // GPU-bound (≥ 80 %)
    { FrameTime: '20', GPUBusy: '5' },   // CPU-bound
  ];
  assert.ok(Math.abs(gpuBoundRatio(rows) - 2 / 3) < 0.01);
  assert.strictEqual(gpuBoundRatio([{ msBetweenPresents: '20' }]), null); // 1.x : pas d'info
});
