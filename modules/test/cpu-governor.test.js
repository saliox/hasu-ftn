'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { CpuGovernor } = require('../perf/cpu-governor');

// Sampler factice : on contrôle le % CPU vu par chaque fenêtre de 1000 ms.
function makeGov(maxCpuPct = 10) {
  const gov = new CpuGovernor({ maxCpuPct, windowMs: 1000 });
  let t = 1_000_000, cpuUs = 0;
  const feed = (pct) => {
    t += 1000;
    cpuUs += pct * 10 * 1000; // pct % d'un cœur pendant 1 s = pct×10 ms = pct×10 000 µs
    return gov.tick({ cpuUs, timeMs: t });
  };
  gov.tick({ cpuUs, timeMs: t }); // amorce du delta
  return { gov, feed };
}

test('CpuGovernor : monte d’un niveau après 2 fenêtres au-dessus de la limite', () => {
  const { gov, feed } = makeGov(10);
  const events = [];
  gov.on('change', (e) => events.push(e));
  feed(5);
  assert.strictEqual(gov.level, 0);
  feed(20); feed(20);
  assert.strictEqual(gov.level, 1);
  assert.strictEqual(gov.intervalFactor, 2);
  assert.ok(Math.abs(gov.lastCpuPct - 20) < 0.1);
  feed(20); feed(20);
  assert.strictEqual(gov.level, 2);
  assert.strictEqual(gov.intervalFactor, 4);
  feed(20); feed(20);
  assert.strictEqual(gov.level, 2, 'plafonné à 2');
  assert.deepStrictEqual(events.map((e) => e.level), [1, 2]);
});

test('CpuGovernor : redescend après 2 fenêtres nettement sous la limite', () => {
  const { gov, feed } = makeGov(10);
  feed(20); feed(20); feed(20); feed(20); // niveau 2
  feed(3); feed(3);
  assert.strictEqual(gov.level, 1);
  feed(3); feed(3);
  assert.strictEqual(gov.level, 0);
});

test('CpuGovernor : zone neutre (60–100 % de la limite) → stable, pas de ping-pong', () => {
  const { gov, feed } = makeGov(10);
  feed(20); feed(20); // niveau 1
  for (let i = 0; i < 10; i++) feed(8); // 8 % : sous la limite mais > 60 % d'elle
  assert.strictEqual(gov.level, 1, 'ni montée ni descente en zone neutre');
});

test('CpuGovernor : compteur reset / temps figé ignorés sans changer de niveau', () => {
  const { gov } = makeGov(10);
  const lvl = gov.level;
  gov.tick({ cpuUs: -1, timeMs: 2_000_000 });  // delta CPU négatif (reset)
  gov.tick({ cpuUs: 0, timeMs: 2_000_000 });   // temps écoulé nul
  assert.strictEqual(gov.level, lvl);
});
