'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { acpiTenthKelvinToC, parseJsonArray } = require('../perf/probes');

test('acpiTenthKelvinToC : conversion et rejet des valeurs factices', () => {
  assert.strictEqual(acpiTenthKelvinToC(3232), 50.1);   // 323,2 K
  assert.strictEqual(acpiTenthKelvinToC('3032'), 30.1); // sortie texte PowerShell
  assert.strictEqual(acpiTenthKelvinToC(0), null);
  assert.strictEqual(acpiTenthKelvinToC(''), null);
  assert.strictEqual(acpiTenthKelvinToC(2000), null);   // −73 °C : capteur factice
  assert.strictEqual(acpiTenthKelvinToC(4500), null);   // 176 °C : capteur factice
});

test('parseJsonArray : objet seul (ConvertTo-Json à 1 élément) et tableau', () => {
  assert.deepStrictEqual(parseJsonArray('{"a":1}'), [{ a: 1 }]);
  assert.deepStrictEqual(parseJsonArray('[{"a":1},{"a":2}]'), [{ a: 1 }, { a: 2 }]);
  assert.strictEqual(parseJsonArray(null), null);
  assert.strictEqual(parseJsonArray('pas du json'), null);
});
