# Kit d'intégration — modules perf / config / matériel pour Hasu ftn

Implémentation prête à déposer des 6 chantiers du
[plan d'améliorations](../docs/plan-ameliorations.md). **Zéro dépendance npm**
(pas de module natif à recompiler pour Electron), Node/CommonJS, à copier tel
quel dans ton projet (par ex. dans `src/hasu-modules/`).

```text
modules/
├── index.js                  ré-export de tout
├── perf/
│   ├── presentmon.js         capture PresentMon (spawn + parser CSV 1.x/2.x)
│   ├── framestats.js         moyenne / p99 / 1 % low, fenêtre glissante 60 s
│   ├── stutter.js            détection de spikes, épisodes, diagnostic (pur)
│   ├── probes.js             sondes Windows (nvidia-smi, PowerShell) pour le diagnostic
│   ├── gamewatch.js          détection lancement/fermeture Fortnite (tasklist)
│   ├── session-store.js      historique JSON (sessions, samples 5 s, comparatif configs)
│   ├── session-recorder.js   orchestrateur : branche tout ensemble
│   ├── pingmon.js            ping des régions Epic + surveillance en partie
│   ├── alerts.js             throttle GPU, driver ancien, relais ping (anti-spam)
│   └── cpu-governor.js       limite CPU de l'app elle-même (réglage utilisateur)
├── config/
│   ├── ini-edit.js           édition sûre du GameUserSettings.ini (+ hashFile)
│   ├── backups.js            backups horodatés, rotation 30, restauration
│   └── profiles.js           profils intégrés/utilisateur, aperçu diff, application
├── hw/
│   ├── detect.js             GPU/CPU/RAM via PowerShell CIM (+ VRAM nvidia-smi)
│   └── recommend.js          tier GPU, mode rendu, limite FPS, recos empiriques
└── test/                     32 tests unitaires : `node --test 'test/*.test.js'`
```

## Prérequis

1. **PresentMon** : télécharger `PresentMon-<version>-x64.exe` sur
   https://github.com/GameTechDev/PresentMon/releases (licence MIT, embarquable)
   et l'ajouter aux ressources :

   ```json
   // package.json → build (electron-builder)
   "extraResources": [{ "from": "bin/PresentMon-x64.exe", "to": "bin/PresentMon-x64.exe" }]
   ```

2. **Droits ETW** : PresentMon exige l'admin OU le groupe « Performance Log
   Users ». Au premier lancement de la mesure, proposer (une seule élévation
   UAC, puis plus jamais) :

   ```powershell
   net localgroup "Performance Log Users" %USERNAME% /add   # puis se reconnecter à Windows
   ```

   Si `PresentMonCapture` émet `exit` avec un code ≠ 0 sans avoir produit de
   frame, c'est presque toujours ça → afficher l'explication à l'utilisateur.

## Branchement dans le main process

```js
const path = require('path');
const { app } = require('electron');
const M = require('./hasu-modules'); // ce dossier

const INI_PATH = path.join(process.env.LOCALAPPDATA,
  'FortniteGame', 'Saved', 'Config', 'WindowsClient', 'GameUserSettings.ini');
const PM_EXE = path.join(process.resourcesPath, 'bin', 'PresentMon-x64.exe');
const DATA = app.getPath('userData');

// --- matériel (1× au démarrage, à mettre en cache) ---
let hw, tier, hz;
app.whenReady().then(async () => {
  hw = await M.enrichVramNvidia(await M.detectHardware());
  tier = M.gpuTier(hw.gpu?.name, hw.gpu?.vramGb);
  hz = require('electron').screen.getPrimaryDisplay().displayFrequency || 60;
});

// --- alertes + ping ---
const alerts = new M.AlertCenter();
const pingMon = new M.PingMonitor('eu'); // région : réglage utilisateur
alerts.attachPingMonitor(pingMon);
alerts.on('alert', (a) => win.webContents.send('alert', a)); // + notif tray si réduit

// --- enregistreur de sessions (le cœur) ---
const recorder = new M.SessionRecorder({
  store: new M.SessionStore(path.join(DATA, 'sessions')),
  watcher: new M.GameWatcher(),
  createCapture: () => new M.PresentMonCapture(PM_EXE),
  metaProvider: async () => ({
    configHash: M.iniEdit.hashFile(INI_PATH),        // ← alimente le comparatif avant/après
    driverVersion: (await M.probes.probeVideoDriver())?.driverVersion,
  }),
  sensorProvider: async () => {                       // échantillon 5 s (léger)
    const gpu = await M.probes.readGpuSensors();      // NVIDIA exact, sinon ACPI approx.
    return { gpuTemp: gpu?.tempC ?? null };
  },
  probeSignals: async () => ({                        // sondes déclenchées SUR épisode de stutter
    topProcess: await M.probes.probeTopProcess([M.FORTNITE_EXE]),
    gpu: await M.probes.readGpuSensors(),
    ramFreeMb: await M.probes.probeFreeRamMb(),
    recentGamePatchHours: await M.probes.probeGamePatchAgeHours(
      path.join('C:', 'Program Files', 'Epic Games', 'Fortnite', 'FortniteGame', 'Content', 'Paks')),
  }),
  onLiveStats: (s) => win.webContents.send('perf:live', s),          // FPS/1 % low temps réel (1×/s)
  onEpisode: (ep) => win.webContents.send('perf:stutter', ep),      // toast diagnostic
  onSessionEnd: (id, sum) => win.webContents.send('perf:session-end', { id, sum }), // écran après-partie
});
recorder.start();

// démarrage/arrêt des périphériques de session
recorder.watcher.on('start', () => { alerts.sessionStart(); pingMon.start(); });
recorder.watcher.on('stop', () => { alerts.sessionEnd(); pingMon.stop(); });
```

## Limite CPU de l'app (réglage « CPU max »)

Expose un réglage utilisateur « CPU max de Hasu ftn (%) » : l'app mesure sa
propre consommation (`process.cpuUsage`, aucune dépendance) et dégrade sa
cadence pour rester sous la limite — **jamais la donnée** (capture PresentMon
et samples 5 s intacts), seulement l'affichage et les sondes accessoires.

```js
const gov = new M.CpuGovernor({ maxCpuPct: réglageUtilisateur }); // ex. 10 (% d'un cœur)
gov.start();
gov.on('change', ({ level, cpuPct }) => log(`gouverneur CPU : niveau ${level} (${cpuPct.toFixed(1)} %)`));

// niveau 0 → tout à cadence normale ; 1 → ×2 ; 2 → ×4 (gov.intervalFactor)
let uiTick = 0, sensorTick = 0, lastSensors = {};
const recorder = new M.SessionRecorder({
  // ...
  onLiveStats: (s) => {                                   // UI temps réel ralentie sous charge
    if (uiTick++ % gov.intervalFactor === 0) win.webContents.send('perf:live', s);
  },
  sensorProvider: async () => {                           // sondes espacées sous charge
    if (sensorTick++ % gov.intervalFactor !== 0) return lastSensors;
    const gpu = await M.probes.readGpuSensors();
    return (lastSensors = { gpuTemp: gpu?.tempC ?? null });
  },
});
// quand l'utilisateur change le réglage : gov.setMaxCpuPct(nouvelleValeur)
```

## Profils de config (onglet Config jeu)

```js
const profiles = [
  ...M.profiles.builtinProfiles(tier, hz),                            // Compétitif / Équilibré / Stream
  ...M.profiles.loadUserProfiles(path.join(DATA, 'profiles')),
];

// aperçu du diff AVANT d'appliquer (à afficher dans une modale)
const diff = M.profiles.previewProfile(INI_PATH, profile);
// diff.changed = [{key, from, to}], diff.unchanged, diff.missing

// application (backup automatique ; refuse si Fortnite tourne)
M.profiles.applyProfile({
  iniPath: INI_PATH,
  profile,
  backupDir: path.join(DATA, 'backups'),
  isGameRunning: recorder.watcher.running,
});
// → invalider ici le cache de lecture existant de l'app (celui de la v1.40.1)
```

Écran « Sauvegardes » : `M.backups.listBackups(dir)` +
`M.backups.restoreBackup(backupPath, INI_PATH, dir)` (toujours réversible :
le fichier courant est lui-même sauvegardé avant).

> ⚠️ Vérifie une fois les noms de clés des profils intégrés contre TON
> `GameUserSettings.ini` local (Epic en renomme parfois). Sans risque dans
> tous les cas : `applyValues` ne touche que les clés présentes et remonte
> les absentes dans `missing`.

## Recommandations & comparatif

```js
M.recommendRenderer(tier);                    // 'Performance' | 'DirectX 11' | 'DirectX 12'
M.recommendFpsCap({ hz, fpsAvgMeasured });    // options de limite FPS expliquées
M.screenUnderused(hz, maxHzSupporté);         // « ton écran 144 Hz est en 60 Hz »
M.recommendFromMeasurements({ gpuBoundRatio }); // limité CPU ou GPU → sur quoi agir

// comparatif avant/après un changement de config (la killer feature)
store.compareConfigs(ancienHash, nouveauHash);
// → { before: {sessions, fpsAvg, fps1Low, stuttersPerSession}, after: {...} }
```

## Ce qui reste côté app (UI)

- Affichage FPS moy / **1 % low** / p99 + mini-graphe frametimes (canvas ; code
  couleur : 1 % low ≥ 80 % de la moyenne = vert, 50–80 % = orange, < 50 % = rouge).
- Écran après-partie (graphe des samples 5 s + marqueurs d'épisodes de stutter).
- Modale de diff des profils, écran sauvegardes, tableau ping par région
  (`M.scanRegions()`).
- Réglages : région ping, alertes on/off, canal bêta.

## Référence des paramètres — et leur impact sur l'app

Tous les modules marchent avec leurs valeurs par défaut ; ce tableau sert à
comprendre ce que chaque bouton de réglage changerait avant de l'exposer à
l'utilisateur. Règle générale du kit : **la précision de la donnée d'abord,
le coût machine ensuite** — les défauts sont calés pour qu'une app de mesure
ne pèse jamais sur le jeu qu'elle mesure.

### Mesure (SessionRecorder / RollingWindow / StreamingStats)

| Paramètre | Défaut | Ce que ça règle | Impact si on le baisse / monte |
|---|---|---|---|
| `sampleMs` | 5000 | Granularité des points du graphe de session | Baisser = graphes plus fins mais plus d'écritures disque et de lignes stockées (~720/h à 5 s). Monter = historique plus léger, courbes moins détaillées. |
| `liveMs` | 1000 | Cadence de l'affichage FPS temps réel | Baisser sous 1 s n'apporte rien à l'œil et augmente les messages IPC. Monter (2–4 s, ce que fait le CpuGovernor sous charge) = moins de CPU/IPC, affichage moins réactif. |
| `RollingWindow.windowMs` | 60 000 | Fenêtre du « FPS moyen / 1 % low » affiché | Court (10–20 s) = chiffres nerveux qui réagissent vite aux changements de scène ; long (2–5 min) = chiffres stables mais qui masquent les variations récentes. |
| `RollingWindow.minFrames` | 100 | Minimum de frames avant d'afficher des stats | Baisser = affichage plus tôt en début de partie, mais p99/1 % low n'ont statistiquement aucun sens sous ~100 frames (ils valent « la pire frame »). |
| `StreamingStats.binMs` | 0,1 | Précision du p99/1 % low de fin de session | Plus fin = plus précis mais plus de mémoire (10 000 compteurs par tranche de 1000 ms). 0,1 ms est déjà en dessous de ce qui est perceptible. |

### Détection de stutter (StutterDetector)

| Paramètre | Défaut | Ce que ça règle | Impact |
|---|---|---|---|
| `minSpikeMs` | 25 | Plancher absolu pour compter un spike | Baisser (16 ms) = détecte des micro-à-coups invisibles à 60 Hz → beaucoup plus d'épisodes, diagnostics plus fréquents (chaque épisode déclenche les sondes système). Monter (33 ms) = ne signale que les accrocs bien visibles. |
| `ratio` | 2,5 | Sensibilité relative au régime courant | Baisser (1,5–2) = plus sensible en haut FPS, plus de faux positifs sur les variations normales. Monter (3–4) = quasi que les gros hitchs. |
| `warmupFrames` | 50 | Frames d'apprentissage avant toute détection | Trop bas = faux spikes pendant le chargement de la partie ; trop haut = les stutters du tout début (compilation de shaders !) passent inaperçus. |
| `episodeGapMs` | 2000 | Regroupement des spikes en épisodes | Court = plus d'épisodes séparés → plus de toasts et de sondes ; long = un seul épisode par « passage difficile », diagnostic plus synthétique. |
| `maxEpisodeMs` | 30 000 | Durée max d'un épisode | Garde-fou mémoire/latence du diagnostic pendant une longue dégradation ; le monter retarde le diagnostic dans ces cas. |
| `medianEveryN` | 16 | Fréquence de recalcul de la médiane de référence | Baisser = référence plus réactive mais tri plus fréquent (coût CPU sur le chemin le plus chaud du kit) ; monter = quasi gratuit mais adaptation un peu plus lente aux changements de régime. |

### Réseau (PingMonitor)

| Paramètre | Défaut | Ce que ça règle | Impact |
|---|---|---|---|
| `intervalMs` | 5000 | Cadence du ping en partie | Plus court = détection plus rapide d'un pic, un peu plus de trafic ICMP (négligeable). |
| `spikeRatio` / `spikeStreak` | 2 / 3 | Seuil et persistance d'un pic de ping | Baisser = alerte plus vite mais sensible aux pics isolés inoffensifs ; monter = ne signale que les vraies dégradations soutenues. |
| `lossPerMin` | 2 | Timeouts/min = « perte de paquets » | Baisser (1) = très sensible, risque d'alerter sur un timeout isolé ; monter = ne réagit qu'à une connexion vraiment instable. |

### Alertes & capteurs (AlertCenter, probes)

| Paramètre | Défaut | Ce que ça règle | Impact |
|---|---|---|---|
| `throttlePollMs` | 15 000 | Cadence du contrôle throttle GPU en partie | Chaque contrôle = un appel nvidia-smi (léger mais pas gratuit). 15 s suffit : un throttle thermique est un phénomène de dizaines de secondes. |
| Seuils 88 °C (NVIDIA) / 95 °C (ACPI) | — | Déclenchement des alertes température | Baisser = alertes plus précoces mais faux positifs sur les GPU qui tournent chaud par design ; l'ACPI garde volontairement une marge (mesure machine, approximative). |
| `DRIVER_MAX_AGE_DAYS` | 180 | Ancienneté du driver qui déclenche la suggestion | Baisser = suggère plus souvent (risque de lasser) ; ce n'est jamais qu'une info, 1 contrôle/semaine max. |

### Limite CPU de l'app (CpuGovernor)

| Paramètre | Défaut | Ce que ça règle | Impact |
|---|---|---|---|
| `maxCpuPct` | 10 | Le réglage utilisateur « CPU max de l'app » (% d'un cœur) | Bas (5 %) = l'app devient ultra discrète mais l'affichage temps réel passe vite en cadence réduite. Haut (25 %+) = tout reste fluide en permanence, l'app pèse un peu plus. Dans tous les cas la **donnée** (capture PresentMon, samples 5 s) n'est jamais dégradée — seulement l'affichage et les sondes. |
| `windowMs` | 5000 | Fenêtre de mesure de sa propre consommation | Court = réagit vite aux pics mais change de niveau plus souvent ; long = très stable, adaptation plus lente. L'hystérésis (2 fenêtres dans chaque sens) évite déjà le ping-pong. |

### Stockage & config (SessionStore, backups, GameWatcher)

| Paramètre | Défaut | Ce que ça règle | Impact |
|---|---|---|---|
| `purge(days)` | 90 | Rétention des sessions détaillées | Monter = plus d'historique pour les comparatifs avant/après, plus de disque (modeste : ~quelques Ko/session). Les résumés de l'index sont conservés quoi qu'il arrive. |
| `KEEP` (backups) | 30 | Nombre de sauvegardes d'ini conservées | Monter = remonte plus loin en arrière ; baisser = risque d'évincer une config connue-bonne (chaque application de profil consomme un slot — uniquement quand quelque chose change réellement). |
| `GameWatcher.pollMs` | 10 000 | Détection du lancement/fermeture du jeu | Court = la mesure démarre plus vite après le lancement (on perd les premières secondes sinon) mais un appel tasklist plus fréquent ; long = économe mais le début de session est tronqué. |

## Tests

```bash
cd modules && node --test 'test/*.test.js'   # 32 tests, aucune dépendance
```

Toute la logique pure (stats, stutter, diagnostic, parser CSV, édition ini,
backups, store, recos, profils) est couverte et tourne sur n'importe quel OS ;
seuls PresentMon, les sondes et le ping sont Windows-only.

## Sécurité / EAC

Tout est **externe au jeu** : ETW (PresentMon), capteurs (`nvidia-smi`,
PowerShell/CIM), fichiers de config. Rien d'injecté, rien d'écrit dans le
process du jeu — même catégorie d'outils que CapFrameX ou l'overlay GeForce.
