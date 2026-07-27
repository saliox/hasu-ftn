'use strict';

/**
 * Sondes système Windows pour le diagnostic de stutter et les alertes.
 * Chaque sonde retourne null en cas d'échec (GPU non NVIDIA, PowerShell
 * indisponible, etc.) — le diagnostic fonctionne avec les signaux présents.
 *
 * Indépendance à la langue de Windows : les chemins de compteurs perfmon
 * (`Get-Counter '\Process(*)...'`) sont LOCALISÉS (fr : « \Processus(*)\%
 * temps processeur ») et les rendus de dates/nombres suivent la culture.
 * On passe donc par les classes CIM (noms invariants) + ConvertTo-Json
 * (nombres et dates en format invariant), jamais par du texte formaté.
 *
 * IMPORTANT : ces sondes ne tournent JAMAIS en continu. Elles sont
 * déclenchées à l'épisode de stutter (probes.*) ou à intervalle lent
 * (15 s pour le throttle, 1×/semaine pour le driver). L'app d'un moniteur
 * de perf ne doit pas apparaître dans son propre diagnostic.
 */

const { execFile } = require('child_process');

const MAX_BUFFER = 8 * 1024 * 1024; // listes de process volumineuses

function run(cmd, args, timeout = 5000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, windowsHide: true, encoding: 'utf8', maxBuffer: MAX_BUFFER }, (err, stdout) => {
      resolve(err ? null : stdout);
    });
  });
}

function runPs(script, timeout = 8000) {
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], timeout);
}

/** ConvertTo-Json renvoie un objet seul (pas un tableau) pour un seul élément. */
function parseJsonArray(out) {
  if (!out) return null;
  try {
    const j = JSON.parse(out);
    return Array.isArray(j) ? j : [j];
  } catch {
    return null;
  }
}

/**
 * État GPU NVIDIA : température, throttle actif, version driver.
 * (nvidia-smi sort des nombres invariants, pas de souci de culture.)
 * @returns {Promise<{tempC, throttleActive, driverVersion}|null>}
 */
async function probeNvidia() {
  const out = await run('nvidia-smi', [
    '--query-gpu=temperature.gpu,clocks_throttle_reasons.active,driver_version',
    '--format=csv,noheader',
  ]);
  if (!out) return null;
  const [temp, reasons, driver] = out.split(/\r?\n/)[0].split(',').map((s) => s.trim());
  const mask = parseInt(reasons, 16);
  return {
    tempC: parseFloat(temp),
    // bit 0x1 = GPU idle : pas un throttle. Tout autre bit actif = throttle réel.
    throttleActive: Number.isFinite(mask) && (mask & ~0x1) !== 0,
    driverVersion: driver || null,
  };
}

/**
 * Process tiers le plus gourmand en CPU à cet instant, via la classe CIM
 * Win32_PerfFormattedData_PerfProc_Process (noms invariants — Get-Counter
 * avec un chemin anglais échoue sur un Windows non anglophone).
 * Exclut le jeu lui-même et les process système de base.
 * @returns {Promise<{name, cpuPct}|null>}
 */
async function probeTopProcess(excludeNames = []) {
  const exclude = new Set(
    ['idle', '_total', 'system', 'svchost', 'memory compression', ...excludeNames.map((n) => n.replace(/\.exe$/i, ''))].map(
      (n) => n.toLowerCase()
    )
  );
  const out = await runPs(
    'Get-CimInstance Win32_PerfFormattedData_PerfProc_Process | ' +
      'Sort-Object PercentProcessorTime -Descending | Select-Object -First 15 Name,PercentProcessorTime | ConvertTo-Json'
  );
  const rows = parseJsonArray(out);
  if (!rows) return null;
  const cores = require('os').cpus().length || 1;
  let best = null;
  for (const r of rows) {
    const name = String(r.Name || '').replace(/#\d+$/, '').toLowerCase();
    if (!name || exclude.has(name)) continue;
    const cpuPct = Number(r.PercentProcessorTime) / cores; // normalisé machine entière
    if (Number.isFinite(cpuPct) && (!best || cpuPct > best.cpuPct)) best = { name, cpuPct };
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
 * Infos driver de la carte vidéo (tous vendeurs, via CIM/JSON).
 * La date sort en ISO invariant (« jj/MM/aaaa » rendu selon la culture
 * française était lu à l'américaine par new Date, ou invalide).
 * @returns {Promise<{name, driverVersion, driverDate: Date|null}|null>}
 */
async function probeVideoDriver() {
  const out = await runPs(
    'Get-CimInstance Win32_VideoController | Select-Object -First 1 | ForEach-Object { @{' +
      "n=$_.Name; v=$_.DriverVersion; d=if ($_.DriverDate) { $_.DriverDate.ToString('yyyy-MM-dd') } else { $null }" +
      '} | ConvertTo-Json }'
  );
  const rows = parseJsonArray(out);
  if (!rows || !rows[0]) return null;
  const r = rows[0];
  const driverDate = r.d ? new Date(String(r.d)) : null;
  return {
    name: String(r.n || '').trim(),
    driverVersion: r.v ? String(r.v).trim() : null,
    driverDate: driverDate && !Number.isNaN(driverDate.getTime()) ? driverDate : null,
  };
}

/** Dixièmes de kelvin (format ACPI) → °C. Pur, exporté pour les tests. */
function acpiTenthKelvinToC(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  const c = n / 10 - 273.15;
  return c > -20 && c < 150 ? Math.round(c * 10) / 10 : null; // hors plage = capteur factice
}

/**
 * Température de zone thermique ACPI (niveau machine, approximative ; selon
 * les cartes mères, absente ou accessible seulement en admin → null).
 */
async function probeAcpiTempC() {
  const out = await runPs(
    'Get-CimInstance -Namespace root/wmi MSAcpi_ThermalZoneTemperature -ErrorAction SilentlyContinue | Select-Object -ExpandProperty CurrentTemperature'
  );
  if (!out) return null;
  const temps = out.split(/\r?\n/).map((l) => acpiTenthKelvinToC(l.trim())).filter((t) => t != null);
  return temps.length ? Math.max(...temps) : null;
}

/**
 * Capteurs thermiques multi-vendeurs, au mieux des moyens disponibles :
 * - NVIDIA : nvidia-smi → température GPU exacte + raison de throttle
 * - AMD/Intel : zone ACPI → température machine approximative, pas d'info de
 *   throttle (throttleActive: null) — mieux qu'aucun signal ; la `source`
 *   est explicitée pour que les alertes/l'UI adaptent leur formulation.
 * @returns {Promise<{source:'nvidia-smi'|'acpi', tempC, throttleActive:boolean|null, driverVersion?:string}|null>}
 */
async function readGpuSensors() {
  const nv = await probeNvidia();
  if (nv) return { source: 'nvidia-smi', ...nv };
  const tempC = await probeAcpiTempC();
  return tempC != null ? { source: 'acpi', tempC, throttleActive: null } : null;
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

module.exports = {
  run, runPs, parseJsonArray,
  probeNvidia, probeAcpiTempC, readGpuSensors, acpiTenthKelvinToC,
  probeTopProcess, probeFreeRamMb, probeVideoDriver, probeGamePatchAgeHours,
};
