'use strict';

/**
 * Édition sûre du GameUserSettings.ini de Fortnite.
 *
 * Règle d'or : on ne régénère JAMAIS le fichier entier depuis un parse
 * (les ini UE4 ont des sections dupliquées et des valeurs multi-champs).
 * On remplace uniquement, ligne à ligne, la première occurrence de chaque
 * clé connue — tout le reste est laissé strictement intact.
 */

const crypto = require('crypto');
const fs = require('fs');

/** Lit les valeurs actuelles des clés demandées. @returns {Map<key, value|null>} */
function getValues(text, keys) {
  const out = new Map(keys.map((k) => [k, null]));
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^([^;=\[\r\n]+?)=(.*)$/);
    if (!m) continue;
    const key = m[1].trim();
    if (out.has(key) && out.get(key) === null) out.set(key, m[2]);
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
  for (const [key, to] of Object.entries(settings)) {
    const from = current.get(key);
    if (from === null) missing.push(key);
    else if (from === String(to)) unchanged.push(key);
    else changed.push({ key, from, to: String(to) });
  }
  return { changed, unchanged, missing };
}

/**
 * Applique les valeurs (première occurrence de chaque clé, en place).
 * Les clés absentes du fichier ne sont PAS ajoutées (retournées dans
 * `missing`) : ajouter une clé au mauvais endroit d'un ini UE4 est risqué,
 * on préfère le signaler à l'UI.
 * @returns {{text, changed, unchanged, missing}}
 */
function applyValues(text, settings) {
  const diff = diffValues(text, settings);
  if (diff.changed.length === 0) return { text, ...diff };
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const todo = new Map(diff.changed.map((c) => [c.key, c.to]));
  const lines = text.split(/\r?\n/).map((line) => {
    const m = line.match(/^([^;=\[\r\n]+?)=(.*)$/);
    if (!m) return line;
    const key = m[1].trim();
    if (!todo.has(key)) return line;
    const to = todo.get(key);
    todo.delete(key); // première occurrence uniquement
    return `${m[1]}=${to}`;
  });
  return { text: lines.join(eol), ...diff };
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

module.exports = { getValues, diffValues, applyValues, writeIniAtomic, hashFile };
