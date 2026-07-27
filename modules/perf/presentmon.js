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
 * 2.x (colonne FrameTime + GPUBusy, préférable pour le diagnostic).
 */

const { spawn } = require('child_process');
const { EventEmitter } = require('events');

const FORTNITE_EXE = 'FortniteClient-Win64-Shipping.exe';

// L'en-tête CSV doit contenir l'une de ces colonnes ; les lignes qui
// précèdent (bannière, avertissements) sont ignorées.
const FT_COLUMNS = ['FrameTime', 'msBetweenPresents'];

/**
 * Parser CSV incrémental (stdout de PresentMon arrive en morceaux).
 * Retourne une fonction feed(chunkString) ; onFrame(ftMs, row) est appelé
 * pour chaque frame complète, avec `row` réduit aux seuls champs consommés
 * ({FrameTime, GPUBusy} en 2.x) — plus d'objet complet par frame.
 * Exporté séparément pour les tests.
 */
function createCsvParser(onFrame) {
  let ftIdx = -1;
  let gpuBusyIdx = -1;
  let is2x = false;
  let buf = '';
  return function feed(chunk) {
    buf += chunk;
    const lines = buf.split(/\r?\n/);
    buf = lines.pop(); // dernière ligne potentiellement incomplète
    for (const line of lines) {
      if (!line.trim()) continue;
      const cols = line.split(',');
      if (ftIdx === -1) {
        // en-tête pas encore vu : ignorer bannières/avertissements jusqu'à
        // une ligne contenant une colonne de frametime connue
        const trimmed = cols.map((c) => c.trim());
        const i2x = trimmed.indexOf('FrameTime');
        const i1x = trimmed.indexOf('msBetweenPresents');
        if (i2x !== -1 || i1x !== -1) {
          is2x = i2x !== -1;
          ftIdx = is2x ? i2x : i1x;
          gpuBusyIdx = trimmed.indexOf('GPUBusy');
        }
        continue;
      }
      const ft = parseFloat(cols[ftIdx]);
      if (Number.isFinite(ft) && ft > 0) {
        const row = { FrameTime: is2x ? cols[ftIdx] : undefined, msBetweenPresents: is2x ? undefined : cols[ftIdx] };
        if (gpuBusyIdx !== -1) row.GPUBusy = cols[gpuBusyIdx];
        onFrame(ft, row);
      }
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
    const child = spawn(
      this.exePath,
      [
        '--process_name', this.processName,
        '--output_stdout',
        '--stop_existing_session',   // évite le conflit si une session ETW traîne
        '--terminate_on_proc_exit',  // PresentMon s'arrête quand le jeu ferme
      ],
      { windowsHide: true }
    );
    this.child = child;
    // Tous les handlers vérifient que `child` est toujours le child courant :
    // après un stop() suivi d'un start() rapide, l'exit tardif de l'ancien
    // process effaçait la référence du NOUVEAU child (capture orpheline).
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      if (this.child === child) feed(d);
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
    child.on('error', (err) => {
      if (this.child !== child) return;
      this.child = null;
      this.emit('error', err);
    });
    child.on('exit', (code) => {
      if (this.child !== child) return;
      this.child = null;
      // code ≠ 0 sans aucune frame = très probablement un souci de droits ETW
      this.emit('exit', code, stderr);
    });
  }

  stop() {
    if (!this.child) return;
    const child = this.child;
    this.child = null; // les handlers de ce child deviennent des no-op
    child.kill();
  }
}

module.exports = { PresentMonCapture, createCsvParser, FORTNITE_EXE };
