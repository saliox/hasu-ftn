'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { getValues, diffValues, applyValues } = require('../config/ini-edit');

const SAMPLE = [
  '[ScalabilityGroups]',
  'sg.ResolutionQuality=100.000000',
  'sg.ShadowQuality=3',
  'sg.TextureQuality=3',
  '',
  '[/Script/FortniteGame.FortGameUserSettings]',
  'FrameRateLimit=60.000000',
  'bUseVSync=True',
  'LastConfirmedFullscreenMode=1',
  'DesiredScreenWidth=1920',
  '; commentaire=pas une clé',
  'sg.ShadowQuality=3', // doublon volontaire (UE duplique des sections)
].join('\r\n');

test('getValues : lit la première occurrence', () => {
  const v = getValues(SAMPLE, ['FrameRateLimit', 'sg.ShadowQuality', 'AbsentKey']);
  assert.strictEqual(v.get('FrameRateLimit'), '60.000000');
  assert.strictEqual(v.get('sg.ShadowQuality'), '3');
  assert.strictEqual(v.get('AbsentKey'), null);
});

test('diffValues : changed / unchanged / missing', () => {
  const d = diffValues(SAMPLE, {
    'FrameRateLimit': '240.000000',
    'sg.TextureQuality': '3',
    'CleInconnue': '1',
  });
  assert.deepStrictEqual(d.changed, [{ key: 'FrameRateLimit', from: '60.000000', to: '240.000000' }]);
  assert.deepStrictEqual(d.unchanged, ['sg.TextureQuality']);
  assert.deepStrictEqual(d.missing, ['CleInconnue']);
});

test('applyValues : remplace en place, ne touche à rien d’autre', () => {
  const r = applyValues(SAMPLE, { 'FrameRateLimit': '240.000000', 'sg.ShadowQuality': '0' });
  assert.match(r.text, /FrameRateLimit=240\.000000/);
  // TOUTES les occurrences changées (UE applique la dernière : n'en changer
  // qu'une pouvait laisser la valeur effective intacte dans l'autre section)
  const occurrences = r.text.split(/\r\n/).filter((l) => l.startsWith('sg.ShadowQuality='));
  assert.deepStrictEqual(occurrences, ['sg.ShadowQuality=0', 'sg.ShadowQuality=0']);
  // sections, commentaires, EOL Windows préservés
  assert.ok(r.text.includes('[ScalabilityGroups]'));
  assert.ok(r.text.includes('; commentaire=pas une clé'));
  assert.ok(r.text.includes('\r\n'));
  // les clés non ciblées sont intactes
  assert.ok(r.text.includes('DesiredScreenWidth=1920'));
});

test('applyValues : aucune clé changée → texte identique', () => {
  const r = applyValues(SAMPLE, { 'bUseVSync': 'True' });
  assert.strictEqual(r.text, SAMPLE);
  assert.strictEqual(r.changed.length, 0);
});

test('applyValues : clé absente signalée, jamais ajoutée', () => {
  const r = applyValues(SAMPLE, { 'NouvelleCle': '42' });
  assert.strictEqual(r.text, SAMPLE);
  assert.deepStrictEqual(r.missing, ['NouvelleCle']);
});

test('applyValues : valeur multi-ligne refusée (anti-injection de sections)', () => {
  assert.throws(
    () => applyValues(SAMPLE, { 'FrameRateLimit': '240.000000\r\n[Section]\r\nCle=1' }),
    /multi-ligne/
  );
});

test('diffValues : espaces autour du = tolérés (comparaison trimée)', () => {
  const d = diffValues('FrameRateLimit = 60.000000\n', { 'FrameRateLimit': '60.000000' });
  assert.deepStrictEqual(d.changed, []);
  assert.deepStrictEqual(d.unchanged, ['FrameRateLimit']);
});

test('applyValues : EOL mixtes préservées ligne à ligne', () => {
  const r = applyValues('A=1\nB=2\r\nC=3\n', { A: '9' });
  assert.strictEqual(r.text, 'A=9\nB=2\r\nC=3\n');
});
