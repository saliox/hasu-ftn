'use strict';

/**
 * Gouverneur de CPU : l'utilisateur fixe une limite d'utilisation processeur
 * pour l'APP ELLE-MÊME (réglage « CPU max de Hasu ftn », en % d'un cœur) et
 * l'app adapte sa charge pour rester dessous — un moniteur de performances ne
 * doit jamais peser sur le jeu qu'il mesure.
 *
 * Mesure : process.cpuUsage() (user+system) en delta sur une fenêtre, aucune
 * dépendance. Trois niveaux de charge avec hystérésis (2 fenêtres au-dessus
 * pour monter, 2 nettement en dessous pour redescendre) :
 *   0 = normal      1 = allégé      2 = minimal
 *
 * Le gouverneur ne DÉCIDE rien côté app : il émet 'change' {level, cpuPct} et
 * fournit les facteurs recommandés — l'intégrateur les applique (voir README) :
 *   niveau 0 : tout à cadence normale
 *   niveau 1 : UI temps réel ralentie (×2), sondes capteurs espacées (×2)
 *   niveau 2 : UI ×4, capteurs ×4 — la capture PresentMon et les samples 5 s
 *              restent intacts (c'est la donnée : on ne la dégrade jamais,
 *              on dégrade seulement l'affichage et l'accessoire)
 */

const { EventEmitter } = require('events');

const INTERVAL_FACTORS = [1, 2, 4]; // multiplicateur de cadence par niveau

class CpuGovernor extends EventEmitter {
  /**
   * @param {object} opts
   *   maxCpuPct  {number} limite en % d'un cœur (réglage utilisateur, ex. 10)
   *   windowMs   {number} taille de la fenêtre de mesure (défaut 5 s)
   *   sampler    {function} () => {cpuUs, timeMs} — injectable pour les tests ;
   *              par défaut process.cpuUsage() + horloge
   */
  constructor({ maxCpuPct = 10, windowMs = 5000, sampler = null } = {}) {
    super();
    this.maxCpuPct = maxCpuPct;
    this.windowMs = windowMs;
    this._sampler = sampler || (() => {
      const u = process.cpuUsage();
      return { cpuUs: u.user + u.system, timeMs: Date.now() };
    });
    this.level = 0;
    this.lastCpuPct = 0;
    this._over = 0;
    this._under = 0;
    this._prev = null;
    this._timer = null;
  }

  /** Facteur à appliquer aux intervalles non critiques (UI, capteurs). */
  get intervalFactor() {
    return INTERVAL_FACTORS[this.level];
  }

  setMaxCpuPct(pct) {
    if (Number.isFinite(pct) && pct > 0) this.maxCpuPct = pct;
  }

  start() {
    if (this._timer) return;
    this._prev = this._sampler();
    this._timer = setInterval(() => this.tick(), this.windowMs);
    this._timer.unref?.();
  }

  stop() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
    this._prev = null;
    this._over = 0;
    this._under = 0;
  }

  /** Une fenêtre de mesure. Appelable directement dans les tests. */
  tick(sample = null) {
    const cur = sample || this._sampler();
    if (!this._prev) { this._prev = cur; return this.level; }
    const elapsedMs = cur.timeMs - this._prev.timeMs;
    if (elapsedMs <= 0) return this.level;
    // % d'un cœur : microsecondes CPU consommées / microsecondes écoulées
    const cpuPct = ((cur.cpuUs - this._prev.cpuUs) / 1000 / elapsedMs) * 100;
    this._prev = cur;
    if (!Number.isFinite(cpuPct) || cpuPct < 0) return this.level; // compteur reset
    this.lastCpuPct = cpuPct;

    if (cpuPct > this.maxCpuPct) { this._over++; this._under = 0; }
    else if (cpuPct < this.maxCpuPct * 0.6) { this._under++; this._over = 0; }
    else { this._over = 0; this._under = 0; } // zone neutre : on ne bouge pas

    let next = this.level;
    if (this._over >= 2 && this.level < 2) next = this.level + 1;
    else if (this._under >= 2 && this.level > 0) next = this.level - 1;
    if (next !== this.level) {
      this.level = next;
      this._over = 0;
      this._under = 0;
      this.emit('change', { level: next, cpuPct, intervalFactor: this.intervalFactor });
    }
    return this.level;
  }
}

module.exports = { CpuGovernor, INTERVAL_FACTORS };
