'use strict';

/**
 * Édition sûre du GameUserSettings.ini de Fortnite.
 *
 * Règles :
 * - On ne régénère JAMAIS le fichier entier depuis un parse (les ini UE4 ont
 *   des sections dupliquées et des valeurs multi-champs) : remplacement
 *   ligne à ligne, tout le reste (commentaires, EOL de chaque ligne,
 *   espaces) est laissé strictement intact.
 * - Une clé gérée est remplacée dans TOUTES ses occurrences : UE applique la
 *   dernière occurrence, donc modifier seulement la première pouvait changer
 *   la mauvaise section en laissant la valeur effective intacte.
 * - Les valeurs sont validées (mono-ligne) : une valeur contenant un saut de
 *   ligne — profil partagé douteux — injecterait des lignes arbitraires.
 * - Les comparaisons se font sur valeurs trimées (« Cle = 60 » ≡ « Cle=60 »).
 */

const crypto = require('crypto');
const fs = require('fs');

const KEY_LINE = /^([^;=\[\r\n]+?)=(.*)$/;

/** Valide et normalise une valeur de réglage. @throws si multi-ligne/invalide */
function normalizeValue(key, value) {
  if (value === null || value === undefined) throw new Error(`valeur manquante pour ${key}`);
  const v = String(value);
  if (/[\r\n\u{2028}\u{2029}]/u.test(v)) throw new Error(`valeur multi-ligne refusée pour ${key}`);
  return v;
}

/**
 * Lit les valeurs actuelles des clés demandées (dernière occurrence — c'est
 * celle que le moteur applique). @returns {Map<key, value|null>}
 */
function getValues(text, keys) {
  const wanted = new Set(keys);
  const out = new Map(keys.map((k) => [k, null]));
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(KEY_LINE);
    if (!m) continue;
    const key = m[1].trim();
    if (wanted.has(key)) out.set(key, m[2]);
  }
  return out;
}

/**
 * Diff sans appliquer : quelles clés changeraient ? (pour l'aperçu UI)
 * @returns {{changed: [{key, from, to}], unchanged: string[], missing: string[]}}
 */
function diffValues(text, settings) {
  const current = getValues(text, Object.keys(settings));
  const changed = [], unchanged = [], missing = [];
  for (const [key, toRaw] of Object.entries(settings)) {
    const to = normalizeValue(key, toRaw);
    const from = current.get(key);
    if (from === null) missing.push(key);
    else if (from.trim() === to.trim()) unchanged.push(key);
    else changed.push({ key, from, to });
  }
  return { changed, unchanged, missing };
}

/**
 * Applique les valeurs (toutes les occurrences de chaque clé, en place, en
 * préservant le saut de ligne propre à chaque ligne). Les clés absentes du
 * fichier ne sont PAS ajoutées (retournées dans `missing`) : ajouter une clé
 * au mauvais endroit d'un ini UE4 est risqué, on préfère le signaler à l'UI.
 * @returns {{text, changed, unchanged, missing}}
 */
function applyValues(text, settings) {
  const diff = diffValues(text, settings);
  if (diff.changed.length === 0) return { text, ...diff };
  const todo = new Map(diff.changed.map((c) => [c.key, c.to]));
  // découpe en [contenu, eol, contenu, eol, …] pour préserver chaque EOL
  const parts = text.split(/(\r\n|\n)/);
  for (let i = 0; i < parts.length; i += 2) {
    const m = parts[i].match(KEY_LINE);
    if (!m) continue;
    const key = m[1].trim();
    if (todo.has(key)) parts[i] = `${m[1]}=${todo.get(key)}`;
  }
  return { text: parts.join(''), ...diff };
}

/**
 * Écriture atomique + gestion de l'attribut lecture seule (certains guides
 * font cocher « lecture seule » sur ce fichier ; on le lève pour écrire et
 * on le remet si l'utilisateur l'avait mis).
 */
function writeIniAtomic(filePath, content) {
  let wasReadonly = false;
  try {
    const st = fs.statSync(filePath);
    wasReadonly = (st.mode & 0o200) === 0;
    if (wasReadonly) fs.chmodSync(filePath, st.mode | 0o200);
  } catch { /* fichier absent : on écrit quand même */ }
  const tmp = filePath + '.hasu-tmp';
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, filePath);
  if (wasReadonly) {
    const st = fs.statSync(filePath);
    fs.chmodSync(filePath, st.mode & ~0o222);
  }
  return { wasReadonly };
}

/** SHA-256 d'un fichier — pour le `configHash` des sessions (comparatif avant/après). */
function hashFile(filePath) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  } catch {
    return null;
  }
}

module.exports = { getValues, diffValues, applyValues, writeIniAtomic, hashFile, normalizeValue };
