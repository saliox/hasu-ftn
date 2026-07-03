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
 */

const fs = require('fs');
const path = require('path');
const { diffValues, applyValues, writeIniAtomic } = require('./ini-edit');
const { makeBackup } = require('./backups');

/**
 * @param {'low'|'mid'|'high'} tier tier GPU (hw/recommend.js)
 * @param {number} hz taux de rafraîchissement de l'écran
 */
function builtinProfiles(tier = 'mid', hz = 144) {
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

/** Profils utilisateur : un JSON par profil dans `profilesDir`. */
function loadUserProfiles(profilesDir) {
  if (!fs.existsSync(profilesDir)) return [];
  const out = [];
  for (const name of fs.readdirSync(profilesDir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const p = JSON.parse(fs.readFileSync(path.join(profilesDir, name), 'utf8'));
      if (p && p.name && p.settings) out.push({ ...p, builtin: false });
    } catch { /* fichier corrompu : ignoré */ }
  }
  return out;
}

function saveUserProfile(profilesDir, profile) {
  fs.mkdirSync(profilesDir, { recursive: true });
  const safe = profile.name.replace(/[^a-z0-9à-ÿ _-]/gi, '').trim() || 'profil';
  const file = path.join(profilesDir, `${safe}.json`);
  fs.writeFileSync(file, JSON.stringify({ name: profile.name, settings: profile.settings }, null, 2));
  return file;
}

/** « Enregistrer ma config actuelle » : capture les clés gérées depuis l'ini. */
function profileFromCurrent(iniPath, name, referenceKeys) {
  const { getValues } = require('./ini-edit');
  const text = fs.readFileSync(iniPath, 'utf8');
  const values = getValues(text, referenceKeys);
  const settings = {};
  for (const [k, v] of values) if (v !== null) settings[k] = v;
  return { name, settings };
}

/** Aperçu du diff pour l'UI (aucune écriture). */
function previewProfile(iniPath, profile) {
  const text = fs.readFileSync(iniPath, 'utf8');
  return diffValues(text, profile.settings);
}

/**
 * Applique un profil. Refuse si Fortnite tourne (il réécrit le fichier en
 * quittant → toute modification serait perdue). Backup systématique avant.
 * @returns {{changed, unchanged, missing, backupPath}}
 */
function applyProfile({ iniPath, profile, backupDir, isGameRunning }) {
  if (isGameRunning) {
    throw new Error('Fortnite est ouvert : ferme le jeu avant de modifier les réglages (il écraserait les changements en quittant).');
  }
  const text = fs.readFileSync(iniPath, 'utf8');
  const backupPath = makeBackup(iniPath, backupDir);
  const result = applyValues(text, profile.settings);
  if (result.changed.length > 0) writeIniAtomic(iniPath, result.text);
  return { changed: result.changed, unchanged: result.unchanged, missing: result.missing, backupPath };
}

module.exports = { builtinProfiles, loadUserProfiles, saveUserProfile, profileFromCurrent, previewProfile, applyProfile };
