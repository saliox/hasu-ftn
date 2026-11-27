'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { computeStats, RollingWindow, StreamingStats } = require('../perf/framestats');

test('computeStats : cas simple uniforme', () => {
  const s = computeStats(Array(100).fill(10)); // 10 ms → 100 FPS constant
  assert.ok(Math.abs(s.fpsAvg - 100) < 0.01);
  assert.ok(Math.abs(s.fps1Low - 100) < 0.01);
  assert.strictEqual(s.p99FrametimeMs, 10);
});

test('computeStats : le 1 % low reflète les frames lentes, pas la moyenne', () => {
  // 99 frames à 10 ms + 1 frame à 100 ms
  const s = computeStats([...Array(99).fill(10), 100]);
  assert.ok(s.fpsAvg > 90, `fpsAvg=${s.fpsAvg}`);
  assert.ok(Math.abs(s.fps1Low - 10) < 0.01, `fps1Low=${s.fps1Low}`); // 1000/100
  assert.strictEqual(s.worstFrametimeMs, 100);
});

test('computeStats : vide → null', () => {
  assert.strictEqual(computeStats([]), null);
});

test('computeStats : p99 au rang le plus proche (plus jamais le max pour n=100)', () => {
  // Régression : floor(0.99·n) valait n−1 pour tout n ≤ 100 → p99 = max
  const s = computeStats([...Array(99).fill(10), 100]);
  assert.strictEqual(s.p99FrametimeMs, 10);
  assert.strictEqual(s.worstFrametimeMs, 100);
});

test('StreamingStats : cohérent avec computeStats, mémoire constante', () => {
  const frames = [];
  const ss = new StreamingStats();
  for (let i = 0; i < 10_000; i++) {
    const ft = 5 + (i % 100 === 0 ? 60 : 0); // un spike toutes les 100 frames
    frames.push(ft);
    ss.push(ft);
  }
  const ref = computeStats(frames);
  const got = ss.result();
  assert.strictEqual(got.frames, ref.frames);
  assert.ok(Math.abs(got.frametimeAvgMs - ref.frametimeAvgMs) < 0.01);
  assert.ok(Math.abs(got.fpsAvg - ref.fpsAvg) < 0.5);
  assert.ok(Math.abs(got.p99FrametimeMs - ref.p99FrametimeMs) <= 0.2, `p99 ${got.p99FrametimeMs} vs ${ref.p99FrametimeMs}`);
  assert.ok(Math.abs(got.fps1Low - ref.fps1Low) / ref.fps1Low < 0.05, `1%low ${got.fps1Low} vs ${ref.fps1Low}`);
  assert.strictEqual(got.worstFrametimeMs, ref.worstFrametimeMs);
  assert.strictEqual(new StreamingStats().result(), null);
});

test('RollingWindow : purge temporelle et minFrames', () => {
  const w = new RollingWindow(1000, 5);
  const t0 = 1_000_000;
  for (let i = 0; i < 4; i++) w.push(10, t0 + i);
  assert.strictEqual(w.snapshot(t0 + 10), null); // < minFrames

  for (let i = 4; i < 50; i++) w.push(10, t0 + i * 10);
  assert.ok(w.snapshot(t0 + 500) !== null);

  // 2 s plus tard, tout est hors fenêtre
  assert.strictEqual(w.snapshot(t0 + 3000), null);
});
