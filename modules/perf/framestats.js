'use strict';

/**
 * Statistiques de frametimes : moyenne, p99, 1 % low.
 * Pur calcul, aucune dépendance — testable partout.
 */

/**
 * @param {number[]} frametimes durées de frame en ms
 * @returns {null | {frames, frametimeAvgMs, p99FrametimeMs, fpsAvg, fps1Low, worstFrametimeMs}}
 */
function computeStats(frametimes) {
  const n = frametimes.length;
  if (n === 0) return null;
  const sorted = Array.from(frametimes).sort((a, b) => a - b);
  let sum = 0;
  for (const x of sorted) sum += x;
  const avg = sum / n;
  const p99 = sorted[Math.min(n - 1, Math.floor(n * 0.99))];
  // « 1 % low » au sens presse hardware : moyenne des 1 % de frames les plus lentes
  const worst = sorted.slice(Math.floor(n * 0.99));
  let worstSum = 0;
  for (const x of worst) worstSum += x;
  const low1 = worstSum / worst.length;
  return {
    frames: n,
    frametimeAvgMs: avg,
    p99FrametimeMs: p99,
    fpsAvg: 1000 / avg,
    fps1Low: 1000 / low1,
    worstFrametimeMs: sorted[n - 1],
  };
}

/**
 * Fenêtre glissante temporelle (défaut 60 s) pour l'affichage temps réel.
 * push() à chaque frame, snapshot() 1×/s côté UI.
 */
class RollingWindow {
  constructor(windowMs = 60_000, minFrames = 30) {
    this.windowMs = windowMs;
    this.minFrames = minFrames;
    this._frames = []; // {t, ft}
  }

  push(ft, now = Date.now()) {
    this._frames.push({ t: now, ft });
    this._prune(now);
  }

  _prune(now) {
    const limit = now - this.windowMs;
    let drop = 0;
    while (drop < this._frames.length && this._frames[drop].t < limit) drop++;
    if (drop > 0) this._frames.splice(0, drop);
  }

  snapshot(now = Date.now()) {
    this._prune(now);
    if (this._frames.length < this.minFrames) return null;
    return computeStats(this._frames.map((f) => f.ft));
  }
}

module.exports = { computeStats, RollingWindow };
