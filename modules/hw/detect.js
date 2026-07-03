'use strict';

/**
 * Détection matérielle (Windows, via PowerShell/CIM — zéro dépendance npm).
 * À lancer une fois au démarrage puis mettre en cache ; le Hz de l'écran
 * vient d'Electron (`screen.getPrimaryDisplay().displayFrequency`) et doit
 * être passé par l'appelant (ce module n'importe pas Electron pour rester
 * testable).
 */

const { execFile } = require('child_process');

function runPs(script, timeout = 10_000) {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout, windowsHide: true, encoding: 'utf8' },
      (err, stdout) => resolve(err ? null : stdout)
    );
  });
}

/**
 * @returns {Promise<{gpu: {name, vramGb, driverVersion, driverDate}|null,
 *                    cpu: {name, cores}|null, ramGb: number|null}>}
 */
async function detectHardware() {
  const out = await runPs(
    '$g = Get-CimInstance Win32_VideoController | Select-Object -First 1;' +
    '$c = Get-CimInstance Win32_Processor | Select-Object -First 1;' +
    '$m = (Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory;' +
    '@{gpuName=$g.Name; vram=$g.AdapterRAM; drvVer=$g.DriverVersion; drvDate=$g.DriverDate;' +
    '  cpuName=$c.Name; cores=$c.NumberOfLogicalProcessors; ram=$m} | ConvertTo-Json'
  );
  const empty = { gpu: null, cpu: null, ramGb: null };
  if (!out) return empty;
  try {
    const j = JSON.parse(out);
    return {
      gpu: j.gpuName
        ? {
            name: String(j.gpuName),
            // AdapterRAM est un uint32 → plafonne à 4 Go ; les vraies valeurs
            // hautes viennent de nvidia-smi si dispo (voir enrichVramNvidia)
            vramGb: Number.isFinite(j.vram) ? Math.round((j.vram / 2 ** 30) * 10) / 10 : null,
            driverVersion: j.drvVer ? String(j.drvVer) : null,
            driverDate: j.drvDate ? String(j.drvDate) : null,
          }
        : null,
      cpu: j.cpuName ? { name: String(j.cpuName).trim(), cores: j.cores ?? null } : null,
      ramGb: Number.isFinite(j.ram) ? Math.round(j.ram / 2 ** 30) : null,
    };
  } catch {
    return empty;
  }
}

/** VRAM précise via nvidia-smi (WMI plafonne à 4 Go). No-op si non NVIDIA. */
async function enrichVramNvidia(hw) {
  const out = await new Promise((resolve) => {
    execFile('nvidia-smi', ['--query-gpu=memory.total', '--format=csv,noheader,nounits'],
      { timeout: 5000, windowsHide: true, encoding: 'utf8' },
      (err, stdout) => resolve(err ? null : stdout));
  });
  const mb = out ? parseInt(out.trim(), 10) : NaN;
  if (hw.gpu && Number.isFinite(mb)) hw.gpu.vramGb = Math.round((mb / 1024) * 10) / 10;
  return hw;
}

module.exports = { detectHardware, enrichVramNvidia };
