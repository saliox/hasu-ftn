'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SessionStore } = require('../perf/session-store');
const { makeBackup, listBackups, restoreBackup } = require('../config/backups');
const { writeIniAtomic, hashFile } = require('../config/ini-edit');
const { applyProfile } = require('../config/profiles');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hasu-test-'));
}

test('SessionStore : cycle complet + comparatif avant/après', () => {
  const dir = tmpDir();
  const store = new SessionStore(dir);

  // 2 sessions « avant » (hash A), 1 « après » (hash B)
  for (const [i, [hash, fps, low]] of [['A', 100, 60], ['A', 110, 70], ['B', 160, 120]].entries()) {
    const id = store.createSession({ startedAt: 1000 + i, configHash: hash });
    store.addSample(id, { t: 1, fpsAvg: fps });
    store.addEpisode(id, { spikes: 3 });
    store.endSession(id, { fpsAvg: fps, fps1Low: low, p99Ms: 12 });
  }

  const list = store.listSessions();
  assert.strictEqual(list.length, 3);
  assert.strictEqual(list[0].meta.configHash, 'B'); // plus récente d'abord
  assert.strictEqual(list[0].summary.stutterCount, 1);

  const full = store.getSession(list[0].id);
  assert.strictEqual(full.samples.length, 1);
  assert.strictEqual(full.episodes.length, 1);

  const cmp = store.compareConfigs('A', 'B');
  assert.strictEqual(cmp.before.sessions, 2);
  assert.strictEqual(cmp.after.sessions, 1);
  assert.strictEqual(cmp.before.fpsAvg, 105);
  assert.strictEqual(cmp.after.fps1Low, 120);

  // relecture depuis le disque (nouvelle instance)
  const store2 = new SessionStore(dir);
  assert.strictEqual(store2.listSessions().length, 3);
});

test('backups : rotation + restauration réversible', () => {
  const dir = tmpDir();
  const ini = path.join(dir, 'GameUserSettings.ini');
  const bdir = path.join(dir, 'backups');

  fs.writeFileSync(ini, 'FrameRateLimit=60.000000\n');
  const b1 = makeBackup(ini, bdir, 3);
  assert.ok(fs.existsSync(b1));

  fs.writeFileSync(ini, 'FrameRateLimit=240.000000\n');
  restoreBackup(b1, ini, bdir); // backup du courant PUIS restauration
  assert.match(fs.readFileSync(ini, 'utf8'), /60\.000000/);
  assert.ok(listBackups(bdir).length >= 2, 'le fichier écrasé a été sauvegardé avant restauration');
});

test('backups : restaurer le plus ancien à quota plein ne le détruit plus', () => {
  // Régression : makeBackup→rotate tournait AVANT la lecture du backup à
  // restaurer, qui pouvait donc être supprimé puis lever ENOENT.
  const dir = tmpDir();
  const ini = path.join(dir, 'GameUserSettings.ini');
  const bdir = path.join(dir, 'backups');
  fs.mkdirSync(bdir, { recursive: true });
  const now = Date.now();
  for (let i = 0; i < 30; i++) {
    const p = path.join(bdir, `GameUserSettings-b${String(i).padStart(2, '0')}.ini`);
    fs.writeFileSync(p, `FrameRateLimit=${i}\n`);
    const t = (now - (30 - i) * 60000) / 1000;
    fs.utimesSync(p, t, t);
  }
  fs.writeFileSync(ini, 'FrameRateLimit=999\n');
  const oldest = listBackups(bdir).at(-1);
  restoreBackup(oldest.path, ini, bdir); // ne doit plus lever ENOENT
  assert.match(fs.readFileSync(ini, 'utf8'), /FrameRateLimit=0/);
});

test('SessionStore : session interrompue visible dans l’index (plus d’orphelins)', () => {
  const dir = tmpDir();
  const store = new SessionStore(dir);
  const id = store.createSession({ startedAt: 5000, configHash: 'X' });
  store.addEpisode(id, { startedAt: 1, spikes: 2 });
  // pas de endSession : crash simulé → relecture depuis le disque
  const store2 = new SessionStore(dir);
  const list = store2.listSessions();
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].summary, null); // marquée « interrompue »
  assert.strictEqual(store2.getSession(id).episodes.length, 1); // épisode persisté
  // et purge() la nettoie
  store2.purge(0);
  assert.strictEqual(fs.existsSync(path.join(dir, `session-${id}.json`)), false);
});

test('applyProfile : no-op → aucun backup consommé', () => {
  const dir = tmpDir();
  const ini = path.join(dir, 'GameUserSettings.ini');
  const bdir = path.join(dir, 'backups');
  fs.writeFileSync(ini, 'FrameRateLimit=60.000000\r\n');
  const r = applyProfile({ iniPath: ini, profile: { name: 'x', settings: { FrameRateLimit: '60.000000' } }, backupDir: bdir, isGameRunning: false });
  assert.strictEqual(r.changed.length, 0);
  assert.strictEqual(r.backupPath, null);
  assert.strictEqual(fs.existsSync(bdir), false);
});

test('saveUserProfile : collisions suffixées au lieu d’écraser', () => {
  const { saveUserProfile } = require('../config/profiles');
  const dir = tmpDir();
  const f1 = saveUserProfile(dir, { name: 'Duo 1v1', settings: { A: '1' } });
  const f2 = saveUserProfile(dir, { name: 'Duo (1v1)', settings: { A: '2' } });
  assert.notStrictEqual(f1, f2); // plus d'écrasement silencieux
  const f1bis = saveUserProfile(dir, { name: 'Duo 1v1', settings: { A: '3' } });
  assert.strictEqual(f1bis, f1); // même nom = mise à jour légitime
  assert.notStrictEqual(saveUserProfile(dir, { name: '!!!', settings: {} }), saveUserProfile(dir, { name: '★★', settings: {} }));
});

test('writeIniAtomic : gère l’attribut lecture seule', () => {
  const dir = tmpDir();
  const ini = path.join(dir, 'test.ini');
  fs.writeFileSync(ini, 'A=1\n');
  fs.chmodSync(ini, 0o444); // lecture seule
  const { wasReadonly } = writeIniAtomic(ini, 'A=2\n');
  assert.strictEqual(wasReadonly, true);
  assert.strictEqual(fs.readFileSync(ini, 'utf8'), 'A=2\n');
  assert.strictEqual((fs.statSync(ini).mode & 0o200) === 0, true, 'lecture seule restaurée');
  fs.chmodSync(ini, 0o644); // nettoyage
});

test('applyProfile : refuse si le jeu tourne, backup sinon', () => {
  const dir = tmpDir();
  const ini = path.join(dir, 'GameUserSettings.ini');
  const bdir = path.join(dir, 'backups');
  fs.writeFileSync(ini, 'FrameRateLimit=60.000000\r\nsg.ShadowQuality=3\r\n');
  const profile = { name: 'Test', settings: { 'FrameRateLimit': '240.000000' } };

  assert.throws(() => applyProfile({ iniPath: ini, profile, backupDir: bdir, isGameRunning: true }), /Fortnite est ouvert/);

  const r = applyProfile({ iniPath: ini, profile, backupDir: bdir, isGameRunning: false });
  assert.strictEqual(r.changed.length, 1);
  assert.ok(fs.existsSync(r.backupPath));
  assert.match(fs.readFileSync(ini, 'utf8'), /FrameRateLimit=240\.000000/);
});

test('hashFile : change avec le contenu (base du comparatif de configs)', () => {
  const dir = tmpDir();
  const f = path.join(dir, 'x.ini');
  fs.writeFileSync(f, 'A=1');
  const h1 = hashFile(f);
  fs.writeFileSync(f, 'A=2');
  assert.notStrictEqual(hashFile(f), h1);
  assert.strictEqual(hashFile(path.join(dir, 'absent.ini')), null);
});
