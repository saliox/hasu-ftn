'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { createCsvParser } = require('../perf/presentmon');

test('parser : PresentMon 1.x (msBetweenPresents) et chunks fragmentés', () => {
  const frames = [];
  const feed = createCsvParser((ft) => frames.push(ft));
  feed('Application,ProcessID,msBetweenPresents,msUntilDisplayed\r\n');
  feed('FortniteClient-Win64-Shipping.exe,1234,6.94');   // ligne coupée en deux chunks
  feed(',8.2\r\nFortniteClient-Win64-Shipping.exe,1234,7.10,8.0\r\n');
  assert.deepStrictEqual(frames, [6.94, 7.1]);
});

test('parser : PresentMon 2.x (FrameTime prioritaire) + lignes invalides ignorées', () => {
  const frames = [];
  const rows = [];
  const feed = createCsvParser((ft, row) => { frames.push(ft); rows.push(row); });
  feed('Application,ProcessID,FrameTime,CPUBusy,GPUBusy\n');
  feed('Fortnite.exe,1,4.16,2.0,3.9\n');
  feed('\n');                       // ligne vide
  feed('Fortnite.exe,1,abc,2.0,3.9\n'); // frametime non numérique
  feed('Fortnite.exe,1,0,2.0,3.9\n');   // 0 ms impossible → ignoré
  feed('Fortnite.exe,1,5.00,4.9,1.0\n');
  assert.deepStrictEqual(frames, [4.16, 5]);
  assert.strictEqual(rows[0].GPUBusy, '3.9');
});
