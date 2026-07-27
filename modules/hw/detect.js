'use strict';

/**
 * Détection matérielle (Windows, via PowerShell/CIM — zéro dépendance npm).
 * À lancer une fois au démarrage puis mettre en cache ; le Hz de l'écran
 * vient d'Electron (`screen.getPrimaryDisplay().displayFrequency`) et doit
 * être passé par l'appelant (ce module n'importe pas Electron pour rester
 * testable).
 *
 * Multi-GPU (laptops hybrides iGPU + carte dédiée) : on énumère TOUS les
 * contrôleurs et on choisit le plus pertinent — prendre « le premier » de
 * WMI renvoyait souvent l'iGPU, et la VRAM nvidia-smi se retrouvait greffée
 * dessus (RTX 4070 classée « low » → mode Performance recommandé à tort).
 */

const { run, runPs, parseJsonArray } = require('../perf/probes');

const DISCRETE_RE = /nvidia|geforce|rtx|gtx|quadro|radeon\s*rx|radeon\s*r9|arc\s*a?\d/i;
const BASIC_RE = /microsoft basic (display|render)/i;

/** Choisit le contrôleur le plus pertinent : dédié > VRAM la plus grosse. */
function pickController(list) {
  const usable = list.filter((c) => c && c.name && !BASIC_RE.test(c.name));
  if (usable.length === 0) return list[0] || null;
  const discrete = usable.filter((c) => DISCRETE_RE.test(c.name));
  const pool = discrete.length ? discrete : usable;
  return pool.sort((a, b) => (b.vram || 0) - (a.vram || 0))[0];
}

/**
 * @returns {Promise<{gpu: {name, vramGb, driverVersion, driverDate}|null,
 *                    cpu: {name, cores}|null, ramGb: number|null}>}
 */
async function detectHardware() {
  const out = await runPs(
    '@{' +
      'gpus=@(Get-CimInstance Win32_VideoController | ForEach-Object { @{ name=$_.Name; vram=$_.AdapterRAM; drvVer=$_.DriverVersion; ' +
      "drvDate=if ($_.DriverDate) { $_.DriverDate.ToString('yyyy-MM-dd') } else { $null } } });" +
      'cpuName=(Get-CimInstance Win32_Processor | Select-Object -First 1).Name;' +
      'cores=(Get-CimInstance Win32_Processor | Select-Object -First 1).NumberOfLogicalProcessors;' +
      'ram=(Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory' +
      '} | ConvertTo-Json -Depth 4',
    10_000
  );
  const empty = { gpu: null, cpu: null, ramGb: null };
  if (!out) return empty;
  try {
    const j = JSON.parse(out);
    const gpus = Array.isArray(j.gpus) ? j.gpus : j.gpus ? [j.gpus] : [];
    const best = pickController(gpus.map((g) => ({ name: g.name ? String(g.name) : null, vram: Number(g.vram) || 0, drvVer: g.drvVer, drvDate: g.drvDate })));
    return {
      gpu: best && best.name
        ? {
            name: best.name,
            // AdapterRAM est un uint32 → plafonne à 4 Go ; les vraies valeurs
            // hautes viennent de nvidia-smi si dispo (voir enrichVramNvidia)
            vramGb: best.vram ? Math.round((best.vram / 2 ** 30) * 10) / 10 : null,
            driverVersion: best.drvVer ? String(best.drvVer) : null,
            driverDate: best.drvDate ? String(best.drvDate) : null, // ISO yyyy-MM-dd
          }
        : null,
      cpu: j.cpuName ? { name: String(j.cpuName).trim(), cores: j.cores ?? null } : null,
      ramGb: Number.isFinite(j.ram) ? Math.round(j.ram / 2 ** 30) : null,
    };
  } catch {
    return empty;
  }
}

/**
 * VRAM précise via nvidia-smi (WMI plafonne à 4 Go). No-op si le GPU
 * détecté n'est pas NVIDIA — sans cette garde, la VRAM de la carte dédiée
 * était greffée sur l'iGPU Intel/AMD détecté en premier.
 */
async function enrichVramNvidia(hw) {
  if (!hw.gpu || !/nvidia|geforce|rtx|gtx|quadro/i.test(hw.gpu.name)) return hw;
  const out = await run('nvidia-smi', ['--query-gpu=memory.total', '--format=csv,noheader,nounits']);
  const mb = out ? parseInt(out.split(/\r?\n/)[0].trim(), 10) : NaN;
  if (Number.isFinite(mb)) hw.gpu.vramGb = Math.round((mb / 1024) * 10) / 10;
  return hw;
}

module.exports = { detectHardware, enrichVramNvidia, pickController };
