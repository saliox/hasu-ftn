'use strict';

/**
 * Centre d'alertes : throttling GPU, driver ancien, relais des alertes ping.
 * Anti-spam : une alerte d'un type donné n'est émise qu'une fois par session.
 * Émet 'alert' { id, level: 'warn'|'info', message }.
 */

const { EventEmitter } = require('events');
const { readGpuSensors, probeVideoDriver } = require('./probes');

const DRIVER_MAX_AGE_DAYS = 180;

class AlertCenter extends EventEmitter {
  constructor({ throttlePollMs = 15_000 } = {}) {
    super();
    this.throttlePollMs = throttlePollMs;
    this._emitted = new Set();
    this._timer = null;
  }

  /** À appeler au début de partie ; les compteurs anti-spam sont remis à zéro. */
  sessionStart() {
    this._emitted.clear();
    if (this._timer) return;
    this._timer = setInterval(() => this._checkThrottle().catch(() => {}), this.throttlePollMs);
    this._timer.unref?.();
  }

  sessionEnd() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
  }

  _once(id, level, message, extra = {}) {
    if (this._emitted.has(id)) return null;
    this._emitted.add(id);
    const alert = { id, level, message, ...extra };
    this.emit('alert', alert);
    return alert;
  }

  async _checkThrottle() {
    // Multi-vendeurs : NVIDIA via nvidia-smi (température exacte + throttle),
    // AMD/Intel via la zone thermique ACPI (approximatif, seuil plus haut,
    // formulation prudente). Aucun capteur → pas d'alerte, assumé.
    const gpu = await readGpuSensors();
    if (!gpu) return;
    if (gpu.throttleActive) {
      this._once('gpu-throttle', 'warn',
        `Le GPU throttle (${Math.round(gpu.tempC)} °C) : les FPS vont chuter. Vérifie la ventilation et la poussière.`);
    } else if (gpu.source === 'nvidia-smi' && gpu.tempC >= 88) {
      this._once('gpu-hot', 'warn',
        `Température GPU élevée (${Math.round(gpu.tempC)} °C) — throttling probable si ça continue de monter.`);
    } else if (gpu.source === 'acpi' && gpu.tempC >= 95) {
      this._once('sys-hot', 'warn',
        `Température machine élevée (~${Math.round(gpu.tempC)} °C, capteur ACPI approximatif) — vérifie la ventilation.`);
    }
  }

  /**
   * Check driver (à lancer 1×/semaine max, jamais pendant une partie).
   * Règle volontairement simple : DriverDate > 6 mois → suggestion + lien
   * vendeur (pas de dépendance à une API distante « dernière version »).
   */
  async checkDriverAge() {
    const drv = await probeVideoDriver();
    if (!drv || !drv.driverDate) return null;
    const ageDays = (Date.now() - drv.driverDate.getTime()) / 86_400_000;
    if (ageDays <= DRIVER_MAX_AGE_DAYS) return null;
    const name = drv.name.toLowerCase();
    const url = name.includes('nvidia') ? 'https://www.nvidia.com/fr-fr/drivers/'
      : name.includes('amd') || name.includes('radeon') ? 'https://www.amd.com/fr/support'
      : 'https://www.intel.fr/content/www/fr/fr/download-center/home.html';
    // passe par _once : même dédup et même forme de payload que les autres
    // alertes (l'émission directe contournait l'anti-spam promis par la classe)
    return this._once(
      'driver-old',
      'info',
      `Ton driver GPU date de ${Math.round(ageDays / 30)} mois (${drv.driverVersion}). Une mise à jour peut améliorer les perfs Fortnite.`,
      { url }
    );
  }

  /** Brancher un PingMonitor : relaie ses alertes avec l'anti-spam commun. */
  attachPingMonitor(pingMon) {
    pingMon.on('alert', (a) => {
      if (a.type === 'ping-spike') {
        this._once('ping-spike', 'warn', `Pic de ping : ${a.ms} ms (médiane ${a.medianMs} ms). Vérifie ce qui télécharge sur le réseau.`);
      } else if (a.type === 'packet-loss') {
        this._once('packet-loss', 'warn', 'Perte de paquets détectée — connexion instable (Wi-Fi saturé, box, FAI).');
      }
    });
  }
}

module.exports = { AlertCenter, DRIVER_MAX_AGE_DAYS };
