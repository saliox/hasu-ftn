'use strict';

/**
 * Sondes système Windows pour le diagnostic de stutter et les alertes.
 * Chaque sonde retourne null en cas d'échec (GPU non NVIDIA, PowerShell
 * indisponible, etc.) — le diagnostic fonctionne avec les signaux présents.
 *
 * IMPORTANT : ces sondes ne tournent JAMAIS en continu. Elles sont
 * déclenchées à l'épisode de stutter (probes.*) ou à intervalle lent
 * (15 s pour le throttle, 1×/semaine pour le driver). L'app d'un moniteur
 * de perf ne doit pas apparaître dans son propre diagnostic.
 */

const { execFile } = require('child_process');

function run(cmd, args, timeout = 5000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, windowsHide: true, encoding: 'utf8' }, (err, stdout) => {
      resolve(err ? null : stdout);
    });
  });
}

function runPs(script, timeout = 8000) {
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], timeout);
}

/**
 * État GPU NVIDIA : température, throttle actif, version driver.
 * @returns {Promise<{tempC, throttleActive, driverVersion}|null>}
 */
async function probeNvidia() {
  const out = await run('nvidia-smi', [
    '--query-gpu=temperature.gpu,clocks_throttle_reasons.active,driver_version',
    '--format=csv,noheader',
  ]);
  if (!out) return null;
  const [temp, reasons, driver] = out.trim().split(',').map((s) => s.trim());
  const mask = parseInt(reasons, 16);
  return {
    tempC: parseFloat(temp),
    // bit 0x1 = GPU idle : pas un throttle. Tout autre bit actif = throttle réel.
    throttleActive: Number.isFinite(mask) && (mask & ~0x1) !== 0,
    driverVersion: driver || null,
  };
}

/**
 * Process tiers le plus gourmand en CPU à cet instant (échantillon 1 s).
 * Exclut le jeu lui-même et les process système de base.
 * @returns {Promise<{name, cpuPct}|null>}
 */
async function probeTopProcess(excludeNames = []) {
  const exclude = new Set(
    ['idle', '_total', 'system', 'svchost', ...excludeNames.map((n) => n.replace(/\.exe$/i, ''))].map((n) =>
      n.toLowerCase()
    )
  );
  const out = await runPs(
    "(Get-Counter '\\Process(*)\\% Processor Time' -SampleInterval 1 -MaxSamples 1).CounterSamples | " +
      'ForEach-Object { "{0}|{1}" -f $_.InstanceName, $_.CookedValue }'
  );
  if (!out) return null;
  const cores = require('os').cpus().length || 1;
  let best = null;
  for (const line of out.split(/\r?\n/)) {
    const [name, val] = line.split('|');
    if (!name || !val) continue;
    const clean = name.trim().replace(/#\d+$/, '').toLowerCase();
    if (exclude.has(clean)) continue;
    const cpuPct = parseFloat(val) / cores; // normalisé sur la machine entière
    if (Number.isFinite(cpuPct) && (!best || cpuPct > best.cpuPct)) best = { name: clean, cpuPct };
  }
  return best;
}

/** Mémoire physique disponible en Mo. */
async function probeFreeRamMb() {
  const out = await runPs('(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory');
  const kb = out ? parseInt(out.trim(), 10) : NaN;
  return Number.isFinite(kb) ? Math.round(kb / 1024) : null;
}

/**
 * Infos driver de la carte vidéo (tous vendeurs, via WMI).
 * @returns {Promise<{name, driverVersion, driverDate: Date|null}|null>}
 */
async function probeVideoDriver() {
  const out = await runPs(
    'Get-CimInstance Win32_VideoController | Select-Object -First 1 | ' +
      'ForEach-Object { "{0}|{1}|{2}" -f $_.Name, $_.DriverVersion, $_.DriverDate }'
  );
  if (!out || !out.includes('|')) return null;
  const [name, driverVersion, dateRaw] = out.trim().split('|');
  const driverDate = dateRaw ? new Date(dateRaw.trim()) : null;
  return {
    name: (name || '').trim(),
    driverVersion: (driverVersion || '').trim(),
    driverDate: driverDate && !Number.isNaN(driverDate.getTime()) ? driverDate : null,
  };
}

/**
 * Heures écoulées depuis la dernière modification des paks Fortnite
 * (approxime « un patch vient d'être installé » pour le signal shaders).
 */
async function probeGamePatchAgeHours(paksDir) {
  try {
    const fs = require('fs');
    const st = fs.statSync(paksDir);
    return (Date.now() - st.mtimeMs) / 3_600_000;
  } catch {
    return null;
  }
}

module.exports = { probeNvidia, probeTopProcess, probeFreeRamMb, probeVideoDriver, probeGamePatchAgeHours };
