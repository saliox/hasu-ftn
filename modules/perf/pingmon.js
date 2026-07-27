'use strict';

/**
 * Ping des régions Fortnite (endpoints officiels Epic) + surveillance en
 * partie avec alertes pics/perte. Le serveur de match est en UDP (pas de
 * endpoint visible via netstat) → on mesure la latence vers le point
 * d'entrée régional, ce qui reflète bien la qualité du lien.
 */

const { execFile } = require('child_process');
const { EventEmitter } = require('events');

const REGIONS = {
  eu:   { label: 'Europe',      host: 'ping-eu.ds.on.epicgames.com' },
  nae:  { label: 'NA Est',      host: 'ping-nae.ds.on.epicgames.com' },
  naw:  { label: 'NA Ouest',    host: 'ping-naw.ds.on.epicgames.com' },
  oce:  { label: 'Océanie',     host: 'ping-oce.ds.on.epicgames.com' },
  br:   { label: 'Brésil',      host: 'ping-br.ds.on.epicgames.com' },
  asia: { label: 'Asie',        host: 'ping-asia.ds.on.epicgames.com' },
  me:   { label: 'Moyen-Orient', host: 'ping-me.ds.on.epicgames.com' },
};

/** Un ping ICMP. @returns {Promise<number|null>} latence ms, null = timeout/échec */
function pingOnce(host, timeoutMs = 1500) {
  return new Promise((resolve) => {
    execFile(
      'ping', ['-n', '1', '-w', String(timeoutMs), host],
      { windowsHide: true, timeout: timeoutMs + 2000, encoding: 'utf8' },
      (err, stdout) => {
        if (err || !stdout) return resolve(null);
        // ping.exe est localisé : « temps=23 ms » (fr), « time=23ms » (en),
        // « Zeit=23ms » (de)… → on matche le motif « =23ms » indépendamment
        // du mot, sinon chaque réponse valide comptait comme une perte
        const m = stdout.match(/[=<]\s*(\d+)\s*ms/i);
        resolve(m ? parseInt(m[1], 10) : null);
      }
    );
  });
}

/** Ping toutes les régions (3 pings, garde la médiane), trié du meilleur au pire. */
async function scanRegions() {
  const results = await Promise.all(
    Object.entries(REGIONS).map(async ([key, r]) => {
      const pings = (await Promise.all([0, 1, 2].map(() => pingOnce(r.host)))).filter((p) => p != null);
      const ms = pings.length ? pings.sort((a, b) => a - b)[Math.floor(pings.length / 2)] : null;
      return { region: key, label: r.label, ms };
    })
  );
  return results.sort((a, b) => (a.ms ?? Infinity) - (b.ms ?? Infinity));
}

/**
 * Surveillance en partie : 1 ping / 5 s vers la région choisie.
 * Émet 'sample' {ms|null}, 'alert' {type: 'ping-spike'|'packet-loss', ...}.
 */
class PingMonitor extends EventEmitter {
  constructor(region = 'eu', { intervalMs = 5000, spikeRatio = 2, spikeStreak = 3, lossPerMin = 2 } = {}) {
    super();
    this.host = (REGIONS[region] || REGIONS.eu).host;
    this.intervalMs = intervalMs;
    this.spikeRatio = spikeRatio;
    this.spikeStreak = spikeStreak;
    this.lossPerMin = lossPerMin;
    this._timer = null;
    this._history = [];
    this._spikes = 0;
    this._losses = []; // timestamps des timeouts
  }

  start() {
    if (this._timer) return;
    this._timer = setInterval(() => this._tick(), this.intervalMs);
    this._timer.unref?.();
  }

  stop() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
    this._history = [];
    this._spikes = 0;
    this._losses = [];
    this._gen = (this._gen || 0) + 1; // invalide les ticks en vol
  }

  async _tick() {
    const gen = (this._gen = this._gen || 0);
    const ms = await pingOnce(this.host);
    // un pingOnce peut durer 3,5 s : si stop() est passé entre-temps, ne pas
    // réémettre ni réensemencer l'état de la session suivante
    if (gen !== this._gen) return;
    this.emit('sample', { ms });
    const now = Date.now();

    if (ms == null) {
      this._losses.push(now);
      this._losses = this._losses.filter((t) => now - t < 60_000);
      if (this._losses.length >= this.lossPerMin) {
        this.emit('alert', { type: 'packet-loss', count: this._losses.length });
        this._losses = [];
      }
      return;
    }

    const median = this._median();
    if (median != null && this._history.length >= 12 && ms > median * this.spikeRatio) {
      if (++this._spikes >= this.spikeStreak) {
        this.emit('alert', { type: 'ping-spike', ms, medianMs: median });
        this._spikes = 0;
      }
    } else {
      this._spikes = 0;
    }
    this._history.push(ms);
    if (this._history.length > 120) this._history.shift(); // ~10 min
  }

  _median() {
    if (!this._history.length) return null;
    const s = [...this._history].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
  }
}

module.exports = { REGIONS, pingOnce, scanRegions, PingMonitor };
