'use strict';

/**
 * Orchestrateur : GameWatcher → PresentMon → stats 5 s → SessionStore,
 * avec StutterDetector + diagnostic branchés.
 *
 * Robustesse : aucun callback fourni par l'app (onLiveStats, sensorProvider,
 * probeSignals…) ne peut tuer le process — tout est enveloppé ; une exception
 * dans un timer ou une sonde est avalée (l'app peut brancher onError pour
 * les logguer). Un 'stop' arrivant pendant le démarrage asynchrone annule
 * proprement le démarrage (ni capture ni session fantôme).
 *
 * Usage typique dans le main process :
 *
 *   const rec = new SessionRecorder({
 *     store: new SessionStore(path.join(app.getPath('userData'), 'sessions')),
 *     watcher: new GameWatcher(),
 *     createCapture: () => new PresentMonCapture(PM_EXE),
 *     metaProvider: async () => ({ configHash: hashFile(INI_PATH), driverVersion: ... }),
 *     sensorProvider: async () => ({ gpuTemp, gpuUtil, ramFreeMb, pingMs }), // optionnel
 *     onLiveStats: (stats) => win.webContents.send('perf:live', stats),
 *     onEpisode: (ep, diag) => win.webContents.send('perf:stutter', { ep, diag }),
 *     onSessionEnd: (id, summary) => win.webContents.send('perf:session-end', { id, summary }),
 *     onError: (err) => log(err), // optionnel
 *   });
 *   rec.start();
 */

const { RollingWindow, StreamingStats, computeStats } = require('./framestats');
const { StutterDetector, diagnose } = require('./stutter');

class SessionRecorder {
  constructor(opts) {
    this.store = opts.store;
    this.watcher = opts.watcher;
    this.createCapture = opts.createCapture;
    this.metaProvider = opts.metaProvider || (async () => ({}));
    this.sensorProvider = opts.sensorProvider || (async () => ({}));
    this.probeSignals = opts.probeSignals || (async () => ({})); // sondes de diagnostic (probes.js)
    this.onLiveStats = opts.onLiveStats || (() => {});
    this.onEpisode = opts.onEpisode || (() => {});
    this.onSessionEnd = opts.onSessionEnd || (() => {});
    this.onError = opts.onError || (() => {});
    this.sampleMs = opts.sampleMs || 5000;
    this.liveMs = opts.liveMs || 1000;

    this._session = null;
  }

  start() {
    // idempotent : un second start() dupliquait les listeners → _begin() lancé
    // plusieurs fois par lancement de jeu
    if (this._started) return;
    this._started = true;
    this.watcher.on('start', () => this._begin().catch((e) => this._safeError(e)));
    this.watcher.on('stop', () => this._end().catch((e) => this._safeError(e)));
    this.watcher.start();
  }

  _safeError(err) {
    try { this.onError(err); } catch { /* jamais fatal */ }
  }

  async _begin() {
    if (this._session) return;
    const startedAt = Date.now();
    // réservation synchrone AVANT tout await : un 'stop' pendant metaProvider
    // marque la session annulée au lieu d'être perdu (capture/timers zombies)
    const s = (this._session = {
      id: null, startedAt, aborted: false,
      capture: null, rolling: null, stutter: null,
      bucket: [], allStats: new StreamingStats(), sensorsMax: {}, timers: [],
      pendingEpisodes: [],
    });

    let meta;
    try {
      meta = { startedAt, ...(await this.metaProvider()) };
    } catch (e) {
      this._safeError(e);
      meta = { startedAt };
    }
    if (s.aborted || this._session !== s) return; // stop arrivé pendant l'await

    s.id = this.store.createSession(meta);
    const capture = (s.capture = this.createCapture());
    const rolling = (s.rolling = new RollingWindow());
    const stutter = (s.stutter = new StutterDetector());

    capture.on('frame', (ft, row) => {
      rolling.push(ft);
      stutter.push(ft, Date.now(), row);
      s.bucket.push(ft);
      s.allStats.push(ft);
    });
    capture.on('error', (e) => this._safeError(e));
    capture.on('exit', () => {}); // la fin de session est pilotée par le watcher

    stutter.on('episode', (ep) => {
      // persistance SYNCHRONE de l'épisode (le flush de fin de session
      // arrivait après endSession et perdait le dernier épisode), puis
      // diagnostic asynchrone suivi par _end via pendingEpisodes
      const episode = { ...ep, diagnosis: [] };
      try { this.store.addEpisode(s.id, episode); } catch (e) { this._safeError(e); }
      const p = (async () => {
        const signals = await this.probeSignals(s);
        episode.diagnosis = diagnose({
          sessionAgeMin: (Date.now() - startedAt) / 60_000,
          gpuBoundRatio: ep.gpuBoundRatio,
          ...signals,
        });
        try { this.store.updateEpisode(s.id, episode); } catch (e) { this._safeError(e); }
        this.onEpisode(episode, episode.diagnosis);
      })().catch((e) => this._safeError(e));
      s.pendingEpisodes.push(p);
    });

    // stats temps réel pour l'UI (1×/s)
    s.timers.push(setInterval(() => {
      try {
        const snap = rolling.snapshot();
        if (snap) this.onLiveStats(snap);
      } catch (e) { this._safeError(e); }
    }, this.liveMs));

    // sample agrégé toutes les 5 s
    s.timers.push(setInterval(() => {
      (async () => {
        const stats = computeStats(s.bucket);
        s.bucket = [];
        let sensors = {};
        try { sensors = (await this.sensorProvider()) || {}; } catch { /* capteurs optionnels */ }
        // clearInterval n'annule pas un tick déjà en vol : après _end(), ne pas
        // écrire un sample dans une session déjà finalisée
        if (this._session !== s) return;
        for (const [k, v] of Object.entries(sensors)) {
          if (Number.isFinite(v)) s.sensorsMax[k] = Math.max(s.sensorsMax[k] ?? -Infinity, v);
        }
        if (stats) {
          this.store.addSample(s.id, {
            t: Date.now(),
            fpsAvg: stats.fpsAvg,
            fps1Low: stats.fps1Low,
            p99Ms: stats.p99FrametimeMs,
            ...sensors,
          });
        }
      })().catch((e) => this._safeError(e));
    }, this.sampleMs));

    capture.start();
  }

  async _end() {
    const s = this._session;
    if (!s) return;
    this._session = null;
    if (s.id === null) {
      // _begin encore dans son await : marquer annulé, il n'ouvrira rien
      s.aborted = true;
      return;
    }
    for (const t of s.timers) clearInterval(t);
    s.stutter.flush(); // épisodes persistés synchronement par le listener
    s.capture.stop();
    // attendre les diagnostics en cours pour que l'UI reçoive les épisodes
    // AVANT la fin de session et que leur diagnostic soit persisté
    await Promise.allSettled(s.pendingEpisodes);

    const overall = s.allStats.result() || {};
    const summary = {
      fpsAvg: overall.fpsAvg ?? null,
      fps1Low: overall.fps1Low ?? null,
      p99Ms: overall.p99FrametimeMs ?? null,
      durationMs: Date.now() - s.startedAt,
      sensorsMax: s.sensorsMax,
    };
    try { this.store.endSession(s.id, summary); } catch (e) { this._safeError(e); }
    try { this.onSessionEnd(s.id, summary); } catch (e) { this._safeError(e); }
  }
}

module.exports = { SessionRecorder };
