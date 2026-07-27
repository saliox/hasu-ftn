'use strict';

/**
 * Statistiques de frametimes : moyenne, p99 (rang le plus proche), 1 % low.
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
  // percentile au rang le plus proche : idx = ceil(q·n) − 1
  // (floor(q·n) valait n−1 pour tout n ≤ 100 → p99 = max, faux)
  const p99 = sorted[Math.max(0, Math.ceil(n * 0.99) - 1)];
  // « 1 % low » : moyenne des k pires frames, k = 1 % de n (au moins 1 —
  // pour n < 200 la métrique reste par nature proche du max)
  const k = Math.max(1, Math.floor(n * 0.01));
  const worst = sorted.slice(n - k);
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
 * minFrames par défaut à 100 : en dessous, p99/1 % low n'ont pas de sens.
 */
class RollingWindow {
  constructor(windowMs = 60_000, minFrames = 100) {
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

/**
 * Agrégateur en flux pour la session entière : histogramme à pas fixe,
 * mémoire constante (~40 Ko), pas de tableau de frametimes à trier à la fin
 * (l'ancien tableau non borné gelait le main process ~2 s après 3 h de jeu).
 * Précision p99 / 1 % low : ±binMs (0,1 ms par défaut).
 */
class StreamingStats {
  constructor(binMs = 0.1, maxMs = 1000) {
    this.binMs = binMs;
    this._bins = new Uint32Array(Math.ceil(maxMs / binMs) + 1); // dernier = débordement
    this.count = 0;
    this._sum = 0;
    this._max = 0;
  }

  push(ft) {
    this.count++;
    this._sum += ft;
    if (ft > this._max) this._max = ft;
    const i = Math.min(this._bins.length - 1, Math.floor(ft / this.binMs));
    this._bins[i]++;
  }

  result() {
    const n = this.count;
    if (n === 0) return null;
    const avg = this._sum / n;

    // p99 (rang le plus proche) par cumul depuis le bas
    const rank = Math.max(1, Math.ceil(n * 0.99));
    let cum = 0;
    let p99 = this._max;
    for (let i = 0; i < this._bins.length; i++) {
      cum += this._bins[i];
      if (cum >= rank) { p99 = Math.min((i + 1) * this.binMs, this._max); break; }
    }

    // 1 % low : moyenne des k pires frames, par cumul depuis le haut
    // (milieu de bin comme approximation, le max exact pour le bin extrême)
    const k = Math.max(1, Math.floor(n * 0.01));
    let remaining = k;
    let worstSum = 0;
    for (let i = this._bins.length - 1; i >= 0 && remaining > 0; i--) {
      const take = Math.min(this._bins[i], remaining);
      if (take > 0) {
        const mid = i === this._bins.length - 1 ? this._max : (i + 0.5) * this.binMs;
        worstSum += take * Math.min(mid, this._max);
        remaining -= take;
      }
    }
    const low1 = worstSum / k;

    return {
      frames: n,
      frametimeAvgMs: avg,
      p99FrametimeMs: p99,
      fpsAvg: 1000 / avg,
      fps1Low: 1000 / low1,
      worstFrametimeMs: this._max,
    };
  }
}

module.exports = { computeStats, RollingWindow, StreamingStats };
