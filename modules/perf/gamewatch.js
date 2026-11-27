'use strict';

/**
 * Détection du lancement / de la fermeture de Fortnite par poll `tasklist`
 * (léger, même mécanisme que le mode jeu de hasu-panel).
 * Émet 'start' et 'stop'.
 */

const { execFile } = require('child_process');
const { EventEmitter } = require('events');
const { FORTNITE_EXE } = require('./presentmon');

class GameWatcher extends EventEmitter {
  constructor(exeName = FORTNITE_EXE, pollMs = 10_000) {
    super();
    this.exeName = exeName;
    this.pollMs = pollMs;
    this.running = false;
    this._timer = null;
  }

  start() {
    if (this._timer) return;
    const tick = () => this._check();
    this._timer = setInterval(tick, this.pollMs);
    this._timer.unref?.();
    tick();
  }

  stop() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
    // sans cette remise à zéro, un start() ultérieur avec le jeu toujours
    // ouvert n'émettait jamais 'start' (found && !running restait faux)
    this.running = false;
  }

  _check() {
    execFile(
      'tasklist',
      ['/FI', `IMAGENAME eq ${this.exeName}`, '/FO', 'CSV', '/NH'],
      { windowsHide: true, timeout: 5000, encoding: 'utf8' },
      (err, stdout) => {
        if (err) return; // poll suivant
        // parse ancré du CSV ("nom","pid",…) plutôt qu'un includes() global
        const prefix = `"${this.exeName.toLowerCase()}"`;
        const found = stdout.toLowerCase().split('\n').some((l) => l.trim().startsWith(prefix));
        if (found && !this.running) {
          this.running = true;
          this.emit('start');
        } else if (!found && this.running) {
          this.running = false;
          this.emit('stop');
        }
      }
    );
  }
}

module.exports = { GameWatcher };
