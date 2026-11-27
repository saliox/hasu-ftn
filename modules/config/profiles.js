'use strict';

/**
 * Profils de config : ensembles PARTIELS de clés (on n'écrase que ce qu'on
 * gère, jamais le fichier entier). 3 profils intégrés dont les valeurs
 * s'ajustent au tier matériel (hw/recommend.js) + profils utilisateur.
 *
 * ⚠️ Les noms de clés ci-dessous sont les clés UE standard du
 * GameUserSettings.ini ([ScalabilityGroups] + FrameRateLimit). Vérifie-les
 * une fois contre TON fichier local — Epic en ajoute/renomme parfois.
 * applyValues() ne touche que les clés effectivement présentes et signale
 * les absentes, donc une clé renommée ne peut rien casser.
 *
 * Les valeurs de profils (y compris utilisateur/partagés) sont validées :
 * seules des chaînes mono-lignes atteignent le fichier (anti-injection).
 */

const fs = require('fs');
const path = require('path');
const { diffValues, applyValues, writeIniAtomic, normalizeValue, getValues } = require('./ini-edit');
const { makeBackup } = require('./backups');

// noms de périphériques réservés par Windows (CON.json ferait planter l'écriture)
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * @param {'low'|'mid'|'high'} tier tier GPU (hw/recommend.js)
 * @param {number} hz taux de rafraîchissement de l'écran
 */
function builtinProfiles(tier = 'mid', hz = 144) {
  if (!Number.isFinite(hz) || hz <= 0) hz = 60; // displayFrequency peut être 0/undefined
  hz = Math.round(hz);
  const q = tier === 'low' ? '0' : tier === 'mid' ? '1' : '2';
  return [
    {
      name: 'Compétitif',
      builtin: true,
      description: 'Le maximum de FPS et de lisibilité — tout au minimum sauf la distance d’affichage.',
      settings: {
        'FrameRateLimit': `${Math.max(hz * 2, 240)}.000000`,
        'bUseVSync': 'False',
        'sg.ViewDistanceQuality': '2',
        'sg.AntiAliasingQuality': '0',
        'sg.ShadowQuality': '0',
        'sg.PostProcessQuality': '0',
        'sg.TextureQuality': tier === 'low' ? '0' : '1',
        'sg.EffectsQuality': '0',
        'sg.FoliageQuality': '0',
        'sg.ShadingQuality': '0',
      },
    },
    {
      name: 'Équilibré',
      builtin: true,
      description: 'Bon compromis image/fluidité, limite FPS calée sur l’écran.',
      settings: {
        'FrameRateLimit': `${hz}.000000`,
        'bUseVSync': 'False',
        'sg.ViewDistanceQuality': '2',
        'sg.AntiAliasingQuality': q,
        'sg.ShadowQuality': q,
        'sg.PostProcessQuality': q,
        'sg.TextureQuality': q,
        'sg.EffectsQuality': q,
        'sg.FoliageQuality': q,
        'sg.ShadingQuality': q,
      },
    },
    {
      name: 'Stream / Qualité',
      builtin: true,
      description: 'Belle image stable pour le stream ou les clips ; limite FPS = écran pour des frametimes réguliers.',
      settings: {
        'FrameRateLimit': `${hz}.000000`,
        'bUseVSync': 'False',
        'sg.ViewDistanceQuality': '3',
        'sg.AntiAliasingQuality': tier === 'low' ? '1' : '3',
        'sg.ShadowQuality': tier === 'low' ? '1' : '2',
        'sg.PostProcessQuality': tier === 'low' ? '1' : '3',
        'sg.TextureQuality': tier === 'low' ? '1' : '3',
        'sg.EffectsQuality': tier === 'low' ? '1' : '2',
        'sg.FoliageQuality': tier === 'low' ? '1' : '3',
        'sg.ShadingQuality': tier === 'low' ? '1' : '3',
      },
    },
  ];
}

/** Garde uniquement les valeurs mono-lignes valides (profils partagés douteux). */
function sanitizeSettings(settings) {
  const out = {};
  for (const [k, v] of Object.entries(settings || {})) {
    try { out[k] = normalizeValue(k, v); } catch { /* valeur rejetée */ }
  }
  return out;
}

/** Profils utilisateur : un JSON par profil dans `profilesDir`. */
function loadUserProfiles(profilesDir) {
  if (!fs.existsSync(profilesDir)) return [];
  const out = [];
  for (const name of fs.readdirSync(profilesDir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const p = JSON.parse(fs.readFileSync(path.join(profilesDir, name), 'utf8'));
      if (p && p.name && p.settings) out.push({ name: String(p.name), settings: sanitizeSettings(p.settings), builtin: false });
    } catch { /* fichier corrompu : ignoré */ }
  }
  return out;
}

/**
 * Sauvegarde un profil utilisateur. Le nom de fichier est dérivé du nom du
 * profil ; en cas de collision de sanitisation (« Duo 1v1 » / « Duo (1v1) »)
 * un suffixe -2, -3… est ajouté au lieu d'écraser silencieusement l'autre.
 */
function saveUserProfile(profilesDir, profile) {
  fs.mkdirSync(profilesDir, { recursive: true });
  let safe = profile.name.replace(/[^a-z0-9à-ÿ _-]/gi, '').trim() || 'profil';
  if (WINDOWS_RESERVED.test(safe)) safe = `profil-${safe}`;
  const payload = { name: profile.name, settings: sanitizeSettings(profile.settings) };
  let file = path.join(profilesDir, `${safe}.json`);
  for (let i = 2; fs.existsSync(file); i++) {
    // même nom de profil → mise à jour légitime ; nom différent → collision
    try {
      const existing = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (existing && existing.name === profile.name) break;
    } catch { /* illisible : ne pas l'écraser */ }
    file = path.join(profilesDir, `${safe}-${i}.json`);
  }
  // écriture atomique : un crash en pleine écriture laissait un JSON tronqué,
  // silencieusement écarté par loadUserProfiles → profil perdu sans trace
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2));
  fs.renameSync(tmp, file);
  return file;
}

/** « Enregistrer ma config actuelle » : capture les clés gérées depuis l'ini. */
function profileFromCurrent(iniPath, name, referenceKeys) {
  const text = fs.readFileSync(iniPath, 'utf8');
  const values = getValues(text, referenceKeys);
  const settings = {};
  for (const [k, v] of values) if (v !== null) settings[k] = v.trim();
  return { name, settings: sanitizeSettings(settings) };
}

/** Aperçu du diff pour l'UI (aucune écriture). */
function previewProfile(iniPath, profile) {
  const text = fs.readFileSync(iniPath, 'utf8');
  return diffValues(text, profile.settings);
}

/**
 * Applique un profil. Refuse si Fortnite tourne (il réécrit le fichier en
 * quittant → toute modification serait perdue). Backup UNIQUEMENT quand
 * quelque chose change réellement : un apply no-op ne consomme pas de slot
 * de rotation (30 no-ops suffisaient à évincer tous les vrais backups).
 * @returns {{changed, unchanged, missing, backupPath}}
 */
function applyProfile({ iniPath, profile, backupDir, isGameRunning }) {
  if (isGameRunning) {
    throw new Error('Fortnite est ouvert : ferme le jeu avant de modifier les réglages (il écraserait les changements en quittant).');
  }
  const text = fs.readFileSync(iniPath, 'utf8');
  const result = applyValues(text, profile.settings);
  let backupPath = null;
  if (result.changed.length > 0) {
    backupPath = makeBackup(iniPath, backupDir);
    writeIniAtomic(iniPath, result.text);
  }
  return { changed: result.changed, unchanged: result.unchanged, missing: result.missing, backupPath };
}

module.exports = { builtinProfiles, loadUserProfiles, saveUserProfile, profileFromCurrent, previewProfile, applyProfile, sanitizeSettings };
