'use strict';

/**
 * Historique des sessions — stockage JSON, zéro dépendance (pas de module
 * natif à recompiler pour Electron).
 *
 * Un fichier par session (`session-<id>.json` : méta + samples 5 s + épisodes
 * de stutter) + un index (`index.json` : résumés seulement) pour lister et
 * comparer sans tout charger. Volumes : ~720 samples/heure → négligeable.
 */

const fs = require('fs');
const path = require('path');

class SessionStore {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
    this._indexPath = path.join(dir, 'index.json');
    this._index = this._readJson(this._indexPath) || { sessions: [] };
  }

  _readJson(p) {
    try {
      return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch {
      return null;
    }
  }

  _writeJsonAtomic(p, obj) {
    const tmp = p + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(obj));
    fs.renameSync(tmp, p);
  }

  _sessionPath(id) {
    return path.join(this.dir, `session-${id}.json`);
  }

  /**
   * @param {object} meta { startedAt, configHash, configLabel, driverVersion, ... }
   * @returns {string} id de session
   */
  createSession(meta) {
    const id = String(meta.startedAt ?? Date.now());
    const session = { id, meta, samples: [], episodes: [], summary: null };
    this._writeJsonAtomic(this._sessionPath(id), session);
    this._session = session; // session courante gardée en mémoire
    return id;
  }

  /** Sample agrégé (1 toutes les 5 s). Flush disque tous les 12 samples (~1 min). */
  addSample(id, sample) {
    const s = this._current(id);
    s.samples.push(sample);
    if (s.samples.length % 12 === 0) this._writeJsonAtomic(this._sessionPath(id), s);
  }

  addEpisode(id, episode) {
    const s = this._current(id);
    s.episodes.push(episode);
  }

  /** @param {object} summary sortie de computeStats + extras (stutterCount, tempMax…) */
  endSession(id, summary) {
    const s = this._current(id);
    s.summary = { ...summary, endedAt: Date.now(), stutterCount: s.episodes.length };
    this._writeJsonAtomic(this._sessionPath(id), s);
    this._index.sessions = this._index.sessions.filter((e) => e.id !== id);
    this._index.sessions.push({ id, meta: s.meta, summary: s.summary });
    this._index.sessions.sort((a, b) => Number(a.id) - Number(b.id));
    this._writeJsonAtomic(this._indexPath, this._index);
    this._session = null;
  }

  _current(id) {
    if (this._session && this._session.id === id) return this._session;
    const s = this._readJson(this._sessionPath(id));
    if (!s) throw new Error(`session inconnue: ${id}`);
    this._session = s;
    return s;
  }

  /** Résumés (index), du plus récent au plus ancien. */
  listSessions() {
    return [...this._index.sessions].reverse();
  }

  /** Session complète (samples + épisodes) pour l'écran après-partie. */
  getSession(id) {
    return this._readJson(this._sessionPath(id));
  }

  /**
   * Comparatif avant/après changement de config : moyenne des résumés des
   * sessions portant l'ancien hash vs le nouveau (les N dernières de chaque).
   */
  compareConfigs(hashBefore, hashAfter, lastN = 5) {
    const pick = (hash) =>
      this._index.sessions
        .filter((s) => s.meta.configHash === hash && s.summary)
        .slice(-lastN)
        .map((s) => s.summary);
    const avg = (list, key) => {
      const vals = list.map((s) => s[key]).filter(Number.isFinite);
      return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
    };
    const mk = (list) => ({
      sessions: list.length,
      fpsAvg: avg(list, 'fpsAvg'),
      fps1Low: avg(list, 'fps1Low'),
      stuttersPerSession: avg(list, 'stutterCount'),
    });
    return { before: mk(pick(hashBefore)), after: mk(pick(hashAfter)) };
  }

  /**
   * Purge : supprime les samples/épisodes des sessions plus vieilles que
   * `days` jours (les résumés de l'index, minuscules, sont conservés).
   */
  purge(days = 90) {
    const limit = Date.now() - days * 86_400_000;
    for (const entry of this._index.sessions) {
      if (Number(entry.id) >= limit) continue;
      const p = this._sessionPath(entry.id);
      if (fs.existsSync(p)) fs.rmSync(p);
    }
  }
}

module.exports = { SessionStore };
