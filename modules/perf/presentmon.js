'use strict';

/**
 * Capture des frametimes Fortnite via PresentMon (Intel, licence MIT).
 * 100 % externe au jeu (événements ETW « Present ») — rien d'injecté,
 * sans risque avec EasyAntiCheat.
 *
 * Prérequis Windows : une session ETW temps réel exige l'admin OU
 * l'appartenance au groupe « Performance Log Users » (voir README).
 *
 * Compatible PresentMon 1.x (colonne msBetweenPresents) et
 * 2.x (colonne FrameTime + CPUBusy/GPUBusy, préférable pour le diagnostic).
 */

const { spawn } = require('child_process');
const { EventEmitter } = require('events');

const FORTNITE_EXE = 'FortniteClient-Win64-Shipping.exe';

/**
 * Parser CSV incrémental (stdout de PresentMon arrive en morceaux).
 * Retourne une fonction feed(chunkString) ; onFrame(ftMs, row) est appelé
 * pour chaque frame complète. Exporté séparément pour les tests.
 */
function createCsvParser(onFrame) {
  let header = null;
  let buf = '';
  return function feed(chunk) {
    buf += chunk;
    const lines = buf.split(/\r?\n/);
    buf = lines.pop(); // dernière ligne potentiellement incomplète
    for (const line of lines) {
      if (!line.trim()) continue;
      const cols = line.split(',');
      if (!header) {
        header = cols.map((c) => c.trim());
        continue;
      }
      const row = {};
      for (let i = 0; i < header.length; i++) row[header[i]] = cols[i];
      const ft = parseFloat(row.FrameTime ?? row.msBetweenPresents);
      if (Number.isFinite(ft) && ft > 0) onFrame(ft, row);
    }
  };
}

class PresentMonCapture extends EventEmitter {
  /**
   * @param {string} exePath chemin de PresentMon-x64.exe (extraResources)
   * @param {string} processName exe à suivre
   */
  constructor(exePath, processName = FORTNITE_EXE) {
    super();
    this.exePath = exePath;
    this.processName = processName;
    this.child = null;
  }

  get running() {
    return this.child !== null;
  }

  start() {
    if (this.child) return;
    const feed = createCsvParser((ft, row) => this.emit('frame', ft, row));
    this.child = spawn(
      this.exePath,
      [
        '--process_name', this.processName,
        '--output_stdout',
        '--stop_existing_session',   // évite le conflit si une session ETW traîne
        '--terminate_on_proc_exit',  // PresentMon s'arrête quand le jeu ferme
      ],
      { windowsHide: true }
    );
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', feed);
    let stderr = '';
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
    this.child.on('error', (err) => {
      this.child = null;
      this.emit('error', err);
    });
    this.child.on('exit', (code) => {
      this.child = null;
      // code ≠ 0 sans aucune frame = très probablement un souci de droits ETW
      this.emit('exit', code, stderr);
    });
  }

  stop() {
    if (!this.child) return;
    this.child.kill();
    this.child = null;
  }
}

module.exports = { PresentMonCapture, createCsvParser, FORTNITE_EXE };
