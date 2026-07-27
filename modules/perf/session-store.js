'use strict';

/**
 * Historique des sessions — stockage JSON, zéro dépendance (pas de module
 * natif à recompiler pour Electron).
 *
 * Un fichier par session (`session-<id>.json` : méta + samples 5 s + épisodes
 * de stutter) + un index (`index.json` : résumés seulement) pour lister et
 * comparer sans tout charger. Volumes : ~720 samples/heure → négligeable.
 *
 * Les sessions entrent dans l'index dès createSession (summary: null tant
 * qu'elles ne sont pas terminées) : une session interrompue par un crash
 * reste visible et purgeable au lieu de devenir un fichier orphelin.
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

  _writeIndex() {
    this._writeJsonAtomic(this._indexPath, this._index);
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
    // indexée immédiatement (summary null = en cours / interrompue)
    this._index.sessions = this._index.sessions.filter((e) => e.id !== id);
    this._index.sessions.push({ id, meta, summary: null });
    this._index.sessions.sort((a, b) => Number(a.id) - Number(b.id));
    this._writeIndex();
    return id;
  }

  /** Sample agrégé (1 toutes les 5 s). Flush disque tous les 12 samples (~1 min). */
  addSample(id, sample) {
    const s = this._current(id);
    s.samples.push(sample);
    if (s.samples.length % 12 === 0) this._writeJsonAtomic(this._sessionPath(id), s);
  }

  /** Persisté immédiatement (les épisodes sont rares et précieux). */
  addEpisode(id, episode) {
    const s = this._current(id);
    s.episodes.push(episode);
    this._writeJsonAtomic(this._sessionPath(id), s);
  }

  /** Re-persiste un épisode mis à jour en place (diagnostic arrivé après coup). */
  updateEpisode(id, episode) {
    const s = this._current(id);
    const i = s.episodes.findIndex((e) => e.startedAt === episode.startedAt);
    if (i !== -1) s.episodes[i] = episode;
    this._writeJsonAtomic(this._sessionPath(id), s);
  }

  /** @param {object} summary sortie de computeStats + extras (stutterCount, tempMax…) */
  endSession(id, summary) {
    const s = this._current(id);
    s.summary = { ...summary, endedAt: Date.now(), stutterCount: s.episodes.length };
    this._writeJsonAtomic(this._sessionPath(id), s);
    const entry = this._index.sessions.find((e) => e.id === id);
    if (entry) entry.summary = s.summary;
    else this._index.sessions.push({ id, meta: s.meta, summary: s.summary });
    this._writeIndex();
    this._session = null;
  }

  _current(id) {
    if (this._session && this._session.id === id) return this._session;
    const s = this._readJson(this._sessionPath(id));
    if (!s) throw new Error(`session inconnue: ${id}`);
    this._session = s;
    return s;
  }

  /** Résumés (index), du plus récent au plus ancien. summary null = interrompue. */
  listSessions() {
    return [...this._index.sessions].reverse();
  }

  /** Session complète (samples + épisodes) pour l'écran après-partie. */
  getSession(id) {
    return this._readJson(this._sessionPath(id));
  }

  /**
   * Comparatif avant/après changement de config : moyenne des résumés des
   * sessions TERMINÉES portant l'ancien hash vs le nouveau (N dernières).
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
   * Purge : supprime les fichiers de sessions plus vieilles que `days` jours
   * (les résumés de l'index, minuscules, sont conservés), y compris les
   * fichiers orphelins qui ne figureraient pas dans l'index.
   */
  purge(days = 90) {
    const limit = Date.now() - days * 86_400_000;
    for (const name of fs.readdirSync(this.dir)) {
      const m = name.match(/^session-(\d+)\.json$/);
      if (!m || Number(m[1]) >= limit) continue;
      try { fs.rmSync(path.join(this.dir, name)); } catch { /* verrou ponctuel : retenté à la prochaine purge */ }
    }
  }
}

module.exports = { SessionStore };
