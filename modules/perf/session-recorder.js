'use strict';

/**
 * Orchestrateur : GameWatcher → PresentMon → stats 5 s → SessionStore,
 * avec StutterDetector + diagnostic branchés.
 *
 * Les dépendances sont injectées (testable, et l'app garde la main sur la
 * config). Usage typique dans le main process :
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
 *   });
 *   rec.start();
 */

const { RollingWindow, computeStats } = require('./framestats');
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
    this.sampleMs = opts.sampleMs || 5000;
    this.liveMs = opts.liveMs || 1000;

    this._session = null;
  }

  start() {
    this.watcher.on('start', () => this._begin().catch(() => {}));
    this.watcher.on('stop', () => this._end().catch(() => {}));
    this.watcher.start();
  }

  async _begin() {
    if (this._session) return;
    const startedAt = Date.now();
    const meta = { startedAt, ...(await this.metaProvider()) };
    const id = this.store.createSession(meta);

    const capture = this.createCapture();
    const rolling = new RollingWindow();
    const stutter = new StutterDetector();
    const s = (this._session = {
      id, startedAt, capture, rolling, stutter,
      bucket: [], allFrametimes: [], sensorsMax: {}, timers: [],
    });

    capture.on('frame', (ft, row) => {
      rolling.push(ft);
      stutter.push(ft, Date.now(), row);
      s.bucket.push(ft);
      s.allFrametimes.push(ft);
    });
    capture.on('exit', () => {}); // la fin de session est pilotée par le watcher

    stutter.on('episode', async (ep) => {
      const signals = await this.probeSignals(s);
      const diag = diagnose({ sessionAgeMin: (Date.now() - startedAt) / 60_000, gpuBoundRatio: ep.gpuBoundRatio, ...signals });
      const episode = { ...ep, diagnosis: diag };
      this.store.addEpisode(id, episode);
      this.onEpisode(episode, diag);
    });

    // stats temps réel pour l'UI (1×/s)
    s.timers.push(setInterval(() => {
      const snap = rolling.snapshot();
      if (snap) this.onLiveStats(snap);
    }, this.liveMs));

    // sample agrégé toutes les 5 s
    s.timers.push(setInterval(async () => {
      const stats = computeStats(s.bucket);
      s.bucket = [];
      const sensors = await this.sensorProvider().catch(() => ({}));
      for (const [k, v] of Object.entries(sensors)) {
        if (Number.isFinite(v)) s.sensorsMax[k] = Math.max(s.sensorsMax[k] ?? -Infinity, v);
      }
      if (stats) {
        this.store.addSample(id, {
          t: Date.now(),
          fpsAvg: stats.fpsAvg,
          fps1Low: stats.fps1Low,
          p99Ms: stats.p99FrametimeMs,
          ...sensors,
        });
      }
    }, this.sampleMs));

    capture.start();
  }

  async _end() {
    const s = this._session;
    if (!s) return;
    this._session = null;
    for (const t of s.timers) clearInterval(t);
    s.stutter.flush();
    s.capture.stop();

    const overall = computeStats(s.allFrametimes) || {};
    const summary = {
      fpsAvg: overall.fpsAvg ?? null,
      fps1Low: overall.fps1Low ?? null,
      p99Ms: overall.p99FrametimeMs ?? null,
      durationMs: Date.now() - s.startedAt,
      sensorsMax: s.sensorsMax,
    };
    this.store.endSession(s.id, summary);
    this.onSessionEnd(s.id, summary);
  }
}

module.exports = { SessionRecorder };
