'use strict';

/**
 * Détection de stutter + diagnostic.
 *
 * Un spike = frametime > max(25 ms, 2,5 × médiane courante). Le double seuil
 * évite les faux positifs à haut FPS (2,5 ms → 7 ms n'est pas perceptible).
 * Les spikes rapprochés (< 2 s) sont regroupés en « épisodes » pour ne pas
 * spammer le diagnostic.
 *
 * Les spikes entrent AUSSI dans l'historique de référence : la médiane est
 * robuste aux valeurs isolées, et une chute de FPS durable (endgame à 35 fps)
 * fait remonter la référence, donc les frames redeviennent normales — sans
 * ça, la médiane restait figée et chaque frame était un « spike » à vie.
 * Ceinture de sécurité : un épisode est de toute façon clos au bout de
 * maxEpisodeMs.
 */

const { EventEmitter } = require('events');

const MAX_EPISODE_ROWS = 200; // gpuBoundRatio n'a besoin que d'un ratio

class StutterDetector extends EventEmitter {
  constructor({
    historySize = 200, warmupFrames = 50, minSpikeMs = 25, ratio = 2.5,
    episodeGapMs = 2000, maxEpisodeMs = 30_000, medianEveryN = 16,
  } = {}) {
    super();
    this.historySize = historySize;
    this.warmupFrames = warmupFrames;
    this.minSpikeMs = minSpikeMs;
    this.ratio = ratio;
    this.episodeGapMs = episodeGapMs;
    this.maxEpisodeMs = maxEpisodeMs;
    this.medianEveryN = medianEveryN;
    this._history = [];
    this._cachedMedian = null;
    this._sinceMedian = 0;
    this._episode = null; // {startedAt, lastSpikeAt, spikes, worstMs, rows}
  }

  _median() {
    // recalculée tous les medianEveryN push (le tri complet à chaque frame
    // coûtait ~0,5 % d'un cœur à 144 fps pour une valeur quasi statique)
    if (this._cachedMedian === null || ++this._sinceMedian >= this.medianEveryN) {
      this._sinceMedian = 0;
      if (this._history.length === 0) return null;
      const s = Array.from(this._history).sort((a, b) => a - b);
      this._cachedMedian = s[Math.floor(s.length / 2)];
    }
    return this._cachedMedian;
  }

  /**
   * À appeler pour chaque frame. `row` (optionnel) = champs PresentMon
   * ({FrameTime, GPUBusy}) pour le signal GPU-bound du diagnostic (2.x).
   */
  push(ft, now = Date.now(), row = null) {
    const median = this._median();
    const warmedUp = this._history.length >= this.warmupFrames;
    const spike = warmedUp && ft > Math.max(this.minSpikeMs, median * this.ratio);

    if (spike) {
      const ep = this._episode;
      if (ep && now - ep.lastSpikeAt <= this.episodeGapMs && now - ep.startedAt < this.maxEpisodeMs) {
        ep.spikes++;
        ep.lastSpikeAt = now;
        ep.worstMs = Math.max(ep.worstMs, ft);
        if (row && ep.rows.length < MAX_EPISODE_ROWS) ep.rows.push(row);
      } else {
        this._closeEpisode(now);
        this._episode = { startedAt: now, lastSpikeAt: now, spikes: 1, worstMs: ft, rows: row ? [row] : [] };
        this.emit('episode-start', this._episode);
      }
    } else if (this._episode && now - this._episode.lastSpikeAt > this.episodeGapMs) {
      this._closeEpisode(now);
    }

    this._history.push(ft);
    if (this._history.length > this.historySize) this._history.shift();
  }

  /** À appeler en fin de session pour émettre un éventuel épisode en cours. */
  flush(now = Date.now()) {
    this._closeEpisode(now);
  }

  _closeEpisode(now) {
    if (!this._episode) return;
    const ep = this._episode;
    this._episode = null;
    this.emit('episode', {
      startedAt: ep.startedAt,
      endedAt: ep.lastSpikeAt,
      durationMs: ep.lastSpikeAt - ep.startedAt,
      spikes: ep.spikes,
      worstFrametimeMs: ep.worstMs,
      gpuBoundRatio: gpuBoundRatio(ep.rows),
    });
  }
}

/**
 * Part des frames lentes de l'épisode limitées par le GPU (PresentMon 2.x :
 * GPUBusy ≈ FrameTime → GPU-bound). null si l'info n'est pas disponible (1.x).
 */
function gpuBoundRatio(rows) {
  const usable = rows.filter((r) => Number.isFinite(parseFloat(r.GPUBusy)) && Number.isFinite(parseFloat(r.FrameTime)));
  if (usable.length === 0) return null;
  const gpuBound = usable.filter((r) => parseFloat(r.GPUBusy) >= parseFloat(r.FrameTime) * 0.8);
  return gpuBound.length / usable.length;
}

/**
 * Diagnostic : score chaque cause probable à partir des signaux mesurés par
 * les sondes (voir probes.js). Fonction pure → testable sans Windows.
 *
 * @param {object} s signaux :
 *   recentGamePatchHours  {number|null} heures depuis le dernier patch Fortnite
 *   driverChangedRecently {boolean}     driver GPU changé depuis la dernière session
 *   sessionAgeMin         {number}      minutes depuis le début de la partie
 *   topProcess            {{name, cpuPct}|null} process tiers le plus gourmand au moment du spike
 *   gpu                   {{tempC, throttleActive}|null}
 *   ramFreeMb             {number|null}
 *   gpuBoundRatio         {number|null} sortie de l'épisode (PresentMon 2.x)
 * @returns {Array<{cause, label, score}>} triées par score décroissant (score > 0 uniquement)
 */
function diagnose(s) {
  const causes = [];

  let shaderScore = 0;
  if (s.recentGamePatchHours != null && s.recentGamePatchHours < 48) shaderScore += 2;
  if (s.driverChangedRecently) shaderScore += 2;
  if (s.sessionAgeMin != null && s.sessionAgeMin < 15) shaderScore += 1;
  causes.push({
    cause: 'shaders',
    label: 'Compilation de shaders (normal après un patch du jeu ou du driver, se calme après quelques parties)',
    score: shaderScore,
  });

  causes.push({
    cause: 'background-process',
    label: s.topProcess
      ? `Process en arrière-plan : ${s.topProcess.name} (${Math.round(s.topProcess.cpuPct)} % CPU)`
      : 'Process en arrière-plan',
    score: s.topProcess && s.topProcess.cpuPct >= 15 ? 3 : 0,
  });

  let thermalScore = 0;
  if (s.gpu && s.gpu.throttleActive) thermalScore += 4;
  else if (s.gpu && s.gpu.tempC != null && s.gpu.tempC >= 88) thermalScore += 2;
  causes.push({
    cause: 'thermal',
    label: 'Throttling thermique (vérifie la ventilation / la poussière)',
    score: thermalScore,
  });

  causes.push({
    cause: 'ram',
    label: 'Mémoire vive saturée (ferme des applications, ou envisage plus de RAM)',
    score: s.ramFreeMb != null && s.ramFreeMb < 1024 ? 3 : 0,
  });

  causes.push({
    cause: 'gpu-bound',
    label: 'Limité par le GPU : baisse la qualité graphique ou la résolution',
    score: s.gpuBoundRatio != null && s.gpuBoundRatio >= 0.7 ? 2 : 0,
  });

  return causes.filter((c) => c.score > 0).sort((a, b) => b.score - a.score);
}

module.exports = { StutterDetector, diagnose, gpuBoundRatio };
