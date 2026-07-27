'use strict';

/**
 * Sauvegardes horodatées du GameUserSettings.ini, avec rotation.
 * TOUTE écriture du fichier de réglages doit passer par makeBackup() d'abord
 * (brancher dans la fonction d'écriture existante de l'app, celle qui
 * invalide déjà le cache de lecture).
 */

const fs = require('fs');
const path = require('path');
const { writeIniAtomic } = require('./ini-edit');

const KEEP = 30;

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * Copie le fichier vers `backupDir` puis applique la rotation.
 * @returns {string|null} chemin du backup (null si le fichier source n'existe pas)
 */
function makeBackup(srcPath, backupDir, keep = KEEP) {
  if (!fs.existsSync(srcPath)) return null;
  fs.mkdirSync(backupDir, { recursive: true });
  const base = path.basename(srcPath, path.extname(srcPath));
  // suffixe si collision (deux backups dans la même seconde) : ne jamais
  // écraser un backup existant
  let dest = path.join(backupDir, `${base}-${stamp()}.ini`);
  for (let i = 1; fs.existsSync(dest); i++) {
    dest = path.join(backupDir, `${base}-${stamp()}-${i}.ini`);
  }
  // copie atomique (tmp + rename) : un crash en pleine copie laissait un
  // backup tronqué que restoreBackup aurait réécrit tel quel dans l'ini
  const tmp = dest + '.tmp';
  fs.copyFileSync(srcPath, tmp);
  fs.renameSync(tmp, dest);
  rotate(backupDir, keep);
  return dest;
}

function rotate(backupDir, keep = KEEP) {
  const files = listBackups(backupDir);
  for (const f of files.slice(keep)) {
    // un fichier verrouillé ne doit pas interrompre le reste de la rotation
    try { fs.rmSync(f.path); } catch { /* retenté à la prochaine rotation */ }
  }
}

/** Backups du plus récent au plus ancien. @returns {[{path, name, mtimeMs, size}]} */
function listBackups(backupDir) {
  if (!fs.existsSync(backupDir)) return [];
  return fs
    .readdirSync(backupDir)
    .filter((n) => n.endsWith('.ini')) // les .tmp d'une copie interrompue sont ignorés
    .map((n) => {
      const p = path.join(backupDir, n);
      const st = fs.statSync(p);
      return { path: p, name: n, mtimeMs: st.mtimeMs, size: st.size };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/**
 * Restaure un backup vers le fichier de réglages. Toujours réversible :
 * le fichier courant est lui-même sauvegardé avant d'être écrasé.
 * Le contenu du backup est lu AVANT la sauvegarde du courant : celle-ci
 * déclenche la rotation, qui pouvait supprimer le backup même qu'on
 * restaurait (dossier au quota + restauration du plus ancien → ENOENT).
 */
function restoreBackup(backupPath, destPath, backupDir) {
  const content = fs.readFileSync(backupPath, 'utf8');
  makeBackup(destPath, backupDir);
  writeIniAtomic(destPath, content);
}

module.exports = { makeBackup, listBackups, restoreBackup, rotate };
