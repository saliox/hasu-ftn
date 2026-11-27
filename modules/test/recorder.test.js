'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { SessionRecorder } = require('../perf/session-recorder');
const { SessionStore } = require('../perf/session-store');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hasu-rec-'));
}

class StubWatcher extends EventEmitter {
  start() {}
  stop() {}
}
class StubCapture extends EventEmitter {
  start() { this.started = true; }
  stop() { this.stopped = true; }
}

function makeRecorder(overrides = {}) {
  const store = new SessionStore(tmpDir());
  const watcher = new StubWatcher();
  const captures = [];
  const rec = new SessionRecorder({
    store,
    watcher,
    createCapture: () => { const c = new StubCapture(); captures.push(c); return c; },
    sampleMs: 30,
    liveMs: 10_000,
    ...overrides,
  });
  rec.start();
  return { rec, store, watcher, captures };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('recorder : le dernier épisode de stutter est persisté et notifié AVANT la fin de session', async () => {
  const events = [];
  const { store, watcher, captures } = makeRecorder({
    onEpisode: () => events.push('episode'),
    onSessionEnd: () => events.push('end'),
  });

  watcher.emit('start');
  await wait(20); // metaProvider par défaut (instantané)
  const cap = captures[0];
  assert.ok(cap.started);
  const t0 = Date.now();
  for (let i = 0; i < 100; i++) cap.emit('frame', 5, null);
  cap.emit('frame', 80, null); // spike encore « ouvert » à la fermeture
  watcher.emit('stop');
  await wait(80); // _end attend les diagnostics pendants

  assert.deepStrictEqual(events, ['episode', 'end'], "l'épisode doit précéder la fin de session");
  const [entry] = store.listSessions();
  assert.strictEqual(entry.summary.stutterCount, 1, 'le dernier épisode ne doit plus être perdu');
  const session = store.getSession(entry.id);
  assert.strictEqual(session.episodes.length, 1);
  assert.ok(Date.now() - t0 < 5000);
});

test('recorder : un stop pendant le démarrage async annule proprement (ni capture ni session)', async () => {
  const { store, watcher, captures } = makeRecorder({
    metaProvider: () => wait(60).then(() => ({ configHash: 'X' })),
  });
  watcher.emit('start');
  watcher.emit('stop'); // arrive pendant l'await de metaProvider
  await wait(120);
  assert.strictEqual(captures.length, 0, 'aucune capture ne doit démarrer');
  assert.strictEqual(store.listSessions().length, 0, 'aucune session fantôme');
  // et une session normale reste possible ensuite
  watcher.emit('start');
  await wait(120);
  assert.strictEqual(captures.length, 1);
  watcher.emit('stop');
  await wait(50);
  assert.strictEqual(store.listSessions().length, 1);
});

test('recorder : sondes et callbacks qui explosent ne tuent pas le process', async () => {
  let ended = false;
  const { watcher, captures } = makeRecorder({
    sensorProvider: () => { throw new Error('capteur KO'); },       // throw synchrone
    probeSignals: async () => { throw new Error('sonde KO'); },     // rejection
    onLiveStats: () => { throw new Error('UI KO'); },
    onEpisode: () => { throw new Error('UI KO'); },
    onSessionEnd: () => { ended = true; },
    liveMs: 15,
  });
  watcher.emit('start');
  await wait(20);
  const cap = captures[0];
  for (let i = 0; i < 100; i++) cap.emit('frame', 5, null);
  cap.emit('frame', 80, null); // déclenche le chemin épisode + probeSignals
  await wait(100); // laisse tourner les timers sample/live
  watcher.emit('stop');
  await wait(80);
  assert.ok(ended, 'la session doit se terminer normalement malgré les erreurs');
});
