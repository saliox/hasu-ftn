# Plan d'implémentation — Améliorations Hasu ftn

Plan technique pour les 6 chantiers retenus. L'app étant une application Electron
(electron-updater / NSIS), tous les extraits sont en Node.js côté *main process*.
Aucune de ces fonctionnalités ne touche à la mémoire du jeu ni n'injecte quoi que
ce soit : tout passe par ETW, les capteurs matériels, `nvidia-smi` et les fichiers
de config — **sans risque avec EasyAntiCheat**.

Ordre de réalisation conseillé :

1. [Frametimes & 1 % low (PresentMon)](#1-frametimes--1--low-via-presentmon) — la fondation, tout le reste s'appuie dessus
2. [Historique par session + comparatif avant/après](#3-historique-par-session--comparatif-avantaprès)
3. [Profils de config + sauvegarde/restauration](#5-onglet-config--sauvegarderestauration--profils)
4. [Détection de stutter avec diagnostic](#2-détection-de-stutter-avec-diagnostic)
5. [Alertes](#4-alertes)
6. [Recommandations selon le matériel](#6-recommandations-adaptées-au-matériel)

---

## 1. Frametimes & 1 % low via PresentMon

### Pourquoi

La moyenne FPS masque les à-coups. Deux configs peuvent afficher « 144 FPS moyens »
alors qu'une seule est fluide. Les métriques qui comptent :

- **Frametime** : durée de chaque frame (ms). C'est la donnée brute.
- **1 % low** : moyenne des 1 % de frames les plus lentes, exprimée en FPS.
  C'est LA métrique de stabilité utilisée par toute la presse hardware.
- **p99 frametime** : 99ᵉ percentile des frametimes — équivalent, plus simple à calculer en flux.

### Outil : PresentMon (Intel, licence MIT)

PresentMon écoute les événements ETW `Present` de Windows — **totalement externe
au jeu**, c'est l'outil qu'utilisent CapFrameX, OCAT et GeForce overlay. Licence MIT
→ tu peux embarquer `PresentMon-<version>-x64.exe` dans les ressources de l'app
(`extraResources` d'electron-builder).

Téléchargement : https://github.com/GameTechDev/PresentMon/releases

### Point d'attention : privilèges

Une session ETW temps réel exige soit **admin**, soit l'appartenance au groupe
**« Performance Log Users »** (+ reconnexion Windows). Deux stratégies :

- **Option A (recommandée)** : au premier lancement de la mesure, proposer d'ajouter
  l'utilisateur au groupe (une seule élévation UAC, puis plus jamais) :

  ```powershell
  # une seule fois, élevé :
  net localgroup "Performance Log Users" %USERNAME% /add
  # → demande à l'utilisateur de se reconnecter à Windows
  ```

- **Option B** : lancer PresentMon élevé via `Start-Process -Verb RunAs`. Problème :
  on ne peut pas capturer le stdout d'un process élevé depuis un process non élevé
  → faire écrire PresentMon dans un CSV (`-output_file`) et *tailer* le fichier.

### Lancement et parsing

```js
// presentmon.js (main process)
const { spawn } = require('child_process');
const path = require('path');

const PM_EXE = path.join(process.resourcesPath, 'bin', 'PresentMon-x64.exe');
const FORTNITE_EXE = 'FortniteClient-Win64-Shipping.exe';

function startCapture(onFrame) {
  const pm = spawn(PM_EXE, [
    '--process_name', FORTNITE_EXE,
    '--output_stdout',
    '--stop_existing_session',   // évite le conflit si une session ETW traîne
    '--terminate_on_proc_exit',  // s'arrête quand Fortnite ferme
  ], { windowsHide: true });

  let header = null;
  let buf = '';
  pm.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    const lines = buf.split('\n');
    buf = lines.pop(); // ligne incomplète
    for (const line of lines) {
      const cols = line.trim().split(',');
      if (!header) { header = cols; continue; }
      const row = Object.fromEntries(header.map((h, i) => [h, cols[i]]));
      // PresentMon 1.x : msBetweenPresents ; PresentMon 2.x : FrameTime
      const ft = parseFloat(row.FrameTime ?? row.msBetweenPresents);
      if (Number.isFinite(ft)) onFrame(ft, row);
    }
  });
  return pm; // pm.kill() pour arrêter
}
```

> ⚠️ Les noms de colonnes diffèrent entre PresentMon 1.x (`msBetweenPresents`,
> `msUntilDisplayed`) et 2.x (`FrameTime`, `CPUBusy`, `GPUBusy`, `DisplayLatency`).
> La 2.x est préférable : `CPUBusy`/`GPUBusy` disent directement si une frame lente
> est limitée CPU ou GPU — très utile pour le diagnostic (§2).

### Calcul des métriques en flux

Fenêtre glissante de 60 s, recalcul 1×/s (inutile de recalculer à chaque frame) :

```js
class FrameStats {
  constructor(windowMs = 60_000) { this.win = windowMs; this.frames = []; }
  push(ft) { this.frames.push({ t: Date.now(), ft }); this.prune(); }
  prune() { const lim = Date.now() - this.win;
            while (this.frames.length && this.frames[0].t < lim) this.frames.shift(); }
  snapshot() {
    const fts = this.frames.map(f => f.ft);
    if (fts.length < 30) return null;
    const sorted = [...fts].sort((a, b) => a - b);
    const avg = fts.reduce((s, x) => s + x, 0) / fts.length;
    const p99 = sorted[Math.floor(sorted.length * 0.99)];
    const worst1pct = sorted.slice(Math.floor(sorted.length * 0.99));
    const low1 = worst1pct.reduce((s, x) => s + x, 0) / worst1pct.length;
    return {
      fpsAvg:  1000 / avg,
      fps1Low: 1000 / low1,     // « 1 % low » au sens presse hardware
      p99FrametimeMs: p99,
      frametimeMs: avg,
    };
  }
}
```

### UI

- Dans l'onglet monitoring : afficher **FPS moy / 1 % low / p99** côte à côte, avec
  un mini-graphe frametime (barres, 1 barre = 1 frame, échelle 0–33 ms, les spikes
  qui dépassent en rouge). Un canvas brut suffit, pas besoin de lib de charts pour ça.
- Code couleur : 1 % low ≥ 80 % de la moyenne = vert (fluide) ; 50–80 % = orange ;
  < 50 % = rouge (stutter sensible). Ce ratio est plus parlant que les valeurs brutes.

---

## 2. Détection de stutter avec diagnostic

### Détection

Un « spike » = frametime anormal par rapport au régime courant :

```js
// médiane glissante sur ~200 frames comme référence
const isSpike = (ft, median) => ft > Math.max(25, median * 2.5);
```

Le double seuil (2,5× la médiane **et** ≥ 25 ms) évite les faux positifs quand le
jeu tourne déjà à 400 FPS (2,5 ms → 7 ms n'est pas un stutter perceptible).

Regrouper les spikes en **épisodes** (spikes espacés de < 2 s = même épisode) pour
ne pas spammer le diagnostic.

### Diagnostic : snapshot à l'instant du spike

Quand un épisode démarre, prendre une photo du système et scorer les causes probables :

| Cause probable | Signal | Comment le mesurer |
|---|---|---|
| **Compilation de shaders** | Épisodes groupés dans les premières minutes après un patch Fortnite ou un changement de driver ; `CPUBusy` élevé (PresentMon 2.x) | Comparer la date du dernier patch (mtime du dossier `FortniteGame\Content\Paks`) et la version driver à la session précédente |
| **Process en arrière-plan** | Un autre process consomme > 15 % CPU ou sature le disque au moment du spike | Échantillon `Get-Counter '\Process(*)\% Processor Time'` ou lib npm `systeminformation` (`si.processes()`), déclenché à l'épisode |
| **Throttling thermique** | Température GPU proche de la limite + chute des clocks | NVIDIA : `nvidia-smi --query-gpu=temperature.gpu,clocks.gr,clocks_throttle_reasons.active --format=csv,noheader` (le champ *throttle_reasons* dit littéralement si ça throttle et pourquoi) |
| **Saturation RAM** | Mémoire dispo < 1 Go ou pagination intense | `si.mem()` → `available` ; compteur « Pages/sec » si tu veux affiner |
| **Limité GPU (config trop haute)** | `GPUBusy` ≈ frametime sur les frames lentes | Directement dans les colonnes PresentMon 2.x |

Implémentation : un module `diagnose(episode)` qui exécute ces sondes **uniquement
au moment d'un épisode** (pas en continu — l'app doit rester légère, même esprit
que le mode jeu de hasu-panel), attribue un score à chaque cause et retourne la ou
les deux plus probables avec un libellé actionnable :

> ⚠️ 14 stutters sur 30 s — cause probable : **compilation de shaders** (patch
> Fortnite installé il y a 2 h). C'est normal, ça se calme après quelques parties.

### Journal

Chaque épisode est ajouté à la session en cours (voir §3) : horodatage, durée,
nb de spikes, pire frametime, diagnostic. L'onglet historique affiche les épisodes
sous le graphe FPS (marqueurs rouges cliquables).

---

## 3. Historique par session + comparatif avant/après

### Détection de session

Poll `tasklist` toutes les 10 s (exactement le mécanisme du mode jeu de hasu-panel) :
apparition de `FortniteClient-Win64-Shipping.exe` → début de session, disparition
→ fin. Démarrer/arrêter PresentMon en conséquence.

### Stockage

`better-sqlite3` dans `app.getPath('userData')` (synchrones, zéro serveur, parfait
pour Electron). Deux tables suffisent :

```sql
CREATE TABLE sessions (
  id INTEGER PRIMARY KEY,
  started_at INTEGER, ended_at INTEGER,
  config_hash TEXT,           -- SHA-256 du GameUserSettings.ini au début de session
  config_label TEXT,          -- nom du profil actif s'il y en a un (§5)
  fps_avg REAL, fps_1low REAL, p99_ms REAL,
  stutter_count INTEGER,
  gpu_temp_max REAL, cpu_temp_max REAL,
  driver_version TEXT
);
CREATE TABLE samples (        -- 1 ligne / 5 s, agrégée : ~720 lignes/h, négligeable
  session_id INTEGER, t INTEGER,
  fps_avg REAL, fps_1low REAL, p99_ms REAL,
  gpu_util REAL, gpu_temp REAL, cpu_util REAL, ram_free_mb REAL, ping_ms REAL
);
```

Ne **jamais** stocker les frametimes bruts (des millions de lignes) : agréger par
tranche de 5 s, garder min/moy/p99. Purge automatique des samples > 90 jours
(garder les lignes `sessions` qui sont minuscules).

### Écran « après-partie »

À la fin de la session : notification tray + écran récap dans l'app :

- Graphe FPS moy + 1 % low sur la durée de la partie (les samples 5 s)
- Courbe température GPU en second axe
- Marqueurs des épisodes de stutter (§2) avec leur diagnostic au survol
- Bandeau résumé : `FPS 168 moy · 121 en 1 % low · 3 stutters · GPU max 74 °C`

### Comparatif avant/après config — la killer feature

Le `config_hash` stocké par session permet de regrouper automatiquement :

1. L'utilisateur applique un changement de config (via ton onglet Config jeu ou un profil §5)
2. Les sessions suivantes ont un nouveau hash
3. L'UI propose : **« Comparer avant / après le changement du 3 juil. »**
   → deux colonnes : moyenne des N dernières sessions avec l'ancien hash vs le nouveau

```text
                 Avant (4 parties)   Après (3 parties)
  FPS moyens          142                165   ▲ +16 %
  1 % low              78                112   ▲ +44 %
  Stutters/partie      11                  3   ▼ −73 %
```

C'est la preuve chiffrée que les recommandations de l'app fonctionnent — aucune
app grand public ne fait ça.

---

## 4. Alertes

Toutes opt-in dans les réglages, affichées en toast dans l'app + notification tray
si l'app est réduite. Une alerte donnée max 1×/session (anti-spam).

### 4a. Throttling CPU/GPU

- **NVIDIA** : `nvidia-smi --query-gpu=clocks_throttle_reasons.active --format=csv,noheader`
  toutes les 15 s pendant une partie. Bitmask ≠ 0x0 (hors idle) → alerte avec la
  raison (thermal / power). Simple et fiable.
- **AMD/Intel** : pas d'équivalent CLI propre. Fallback heuristique : température
  GPU ≥ 90 °C (ou CPU ≥ 95 °C) pendant > 60 s → « probable throttling thermique,
  vérifie la ventilation ». Capteurs via `systeminformation` (`si.graphics()`,
  `si.cpuTemperature()` — la température CPU peut exiger l'admin selon la machine :
  si indispo, désactiver silencieusement l'alerte CPU).

### 4b. Driver GPU obsolète

Version installée : `nvidia-smi --query-gpu=driver_version` (NVIDIA) ou
`Win32_VideoController.DriverVersion/DriverDate` (WMI, tous vendeurs).
Éviter de dépendre d'une API distante pour « la dernière version » (fragile) :
règle simple **DriverDate > 6 mois → suggestion** avec lien direct vers la page
de téléchargement du vendeur détecté. Check 1×/semaine, pas en partie.

### 4c. Ping / perte de paquets

Le serveur de match Fortnite est en UDP → pas de endpoint distant visible via
netstat. Solution standard : **pinguer les endpoints officiels de région Epic** :

```text
ping-eu.ds.on.epicgames.com      (Europe)
ping-nae.ds.on.epicgames.com     (NA Est)
ping-naw.ds.on.epicgames.com     (NA Ouest)
ping-oce.ds.on.epicgames.com     (Océanie)
ping-br.ds.on.epicgames.com      (Brésil)
ping-asia.ds.on.epicgames.com    (Asie)
ping-me.ds.on.epicgames.com      (Moyen-Orient)
```

`ping -n 1` toutes les 5 s vers la région de l'utilisateur (détectée = la plus
basse au premier scan, modifiable dans les réglages). Alerte si : ping > 2× la
médiane de la session pendant ≥ 3 échantillons consécutifs, ou ≥ 2 timeouts/min
(≈ perte de paquets). Bonus : le tableau des pings par région fait un mini-outil
« quelle région choisir » gratuit.

---

## 5. Onglet Config — sauvegarde/restauration + profils

Fichier cible : `%LOCALAPPDATA%\FortniteGame\Saved\Config\WindowsClient\GameUserSettings.ini`.

### Garde-fous indispensables (avant tout le reste)

1. **Backup avant chaque écriture** — copie horodatée dans
   `userData/backups/GameUserSettings-YYYYMMDD-HHmmss.ini`, rotation aux 30 dernières.
   Brancher ça dans la fonction d'écriture existante (celle qui invalide déjà le
   cache 1,5 s de la v1.40.1) pour que TOUT passe par là.
2. **Jeu fermé obligatoire** : Fortnite réécrit le fichier en quittant → toute
   modification faite pendant qu'il tourne est perdue (et le jeu remet parfois le
   fichier en lecture seule). Si `FortniteClient-Win64-Shipping.exe` tourne →
   bloquer l'écriture avec un message clair.
3. **Attribut lecture seule** : certains guides font cocher « lecture seule » sur
   ce fichier. Le détecter (`fs.stat` → `mode`), proposer de le lever, et le
   restaurer après écriture si l'utilisateur l'avait mis exprès.
4. Écriture **atomique** : écrire dans un `.tmp` puis `fs.renameSync` — jamais de
   fichier à moitié écrit si l'app crashe.

### Restauration

Écran « Sauvegardes » : liste des backups (date + différences vs fichier actuel),
bouton *Restaurer* (qui fait lui-même un backup du fichier courant avant, donc
l'opération est toujours réversible).

### Profils

Un profil = un **ensemble partiel de clés** (pas une copie du fichier entier — on
ne veut écraser que ce qu'on gère : résolution, mode fenêtre, limite FPS, qualité,
mode rendu…). Stockage JSON dans `userData/profiles/` :

```json
{
  "name": "Compétitif",
  "builtin": true,
  "settings": {
    "FrameRateLimit": "240.000000",
    "sg.EffectsQuality": "0",
    "sg.ShadowQuality": "0",
    "sg.ViewDistanceQuality": "2",
    "PreferredRHIName": "Performance"
  }
}
```

3 profils intégrés (**Compétitif** / **Qualité** / **Stream**) dont les valeurs
sont ajustées par la détection matérielle (§6), + profils utilisateur
(« Enregistrer ma config actuelle comme profil »).

### Aperçu du diff avant application

Au clic sur « Appliquer », parser l'ini courant et afficher **uniquement les clés
qui changent** :

```text
  Limite FPS          144  →  240
  Qualité des ombres  Élevé →  Désactivé
  Distance d'affichage Épique → Moyen
  (4 réglages inchangés)
                [Annuler]  [Appliquer — un backup sera créé]
```

L'application d'un profil met à jour `config_label` de la prochaine session (§3),
ce qui alimente directement le comparatif avant/après.

### Parsing ini — piège UE4

Le fichier contient des sections dupliquées et des clés avec des valeurs
`(...)` multi-champs (ScalabilityGroups). Modifier **uniquement les clés connues,
en place, ligne à ligne** (regex `^Cle=`) et laisser tout le reste intact —
ne jamais régénérer le fichier entier depuis un parse, c'est la garantie de ne
rien casser sur les clés qu'on ne connaît pas.

---

## 6. Recommandations adaptées au matériel

### Détection (au démarrage, mise en cache)

```js
const si = require('systeminformation');
const gpu = (await si.graphics()).controllers[0];   // model, vram
const cpu = await si.cpu();                          // cores, speed
const { screen } = require('electron');
const hz = screen.getPrimaryDisplay().displayFrequency; // taux de rafraîchissement réel
const ramGb = (await si.mem()).total / 2 ** 30;
```

`displayFrequency` (Electron ≥ 25) donne le Hz **réellement actif** — ce qui permet
au passage une reco gratuite très fréquente : *« Ton écran est en 60 Hz alors qu'il
supporte 144 Hz »* (comparer avec les modes dispo via WMI
`WmiMonitorListedSupportedSourceModes` ou simplement au max historique observé).

### Classement du GPU en 3 tiers

Table de correspondance simple sur le nom du modèle (pas besoin de base de données
exhaustive — matcher la famille et le chiffre) :

| Tier | Exemples | Mode rendu conseillé |
|---|---|---|
| **Bas** (< GTX 1050, iGPU, < 3 Go VRAM) | UHD 630, GTX 750 Ti | **Mode Performance** |
| **Moyen** (GTX 10xx/16xx, RX 5xx) | GTX 1060, RX 580 | **DirectX 11** |
| **Haut** (RTX 20xx+, RX 6xxx+) | RTX 3060, RX 6700 | **DirectX 12** |

Non reconnu → tier estimé par la VRAM, et proposer le mini-benchmark ci-dessous.

### Limite FPS calée sur l'écran

Règles :

- GPU limite (FPS moyens < Hz de l'écran) → **limite = Hz de l'écran** : frametimes
  plus réguliers, moins de chauffe, aucune perte.
- GPU large (FPS ≫ Hz) → proposer au choix : `Hz` (silencieux/frais),
  `2×Hz` (latence réduite, le bon compromis compétitif), `Illimité` (latence min,
  chauffe max). Expliquer le compromis en une phrase par option, l'app ne décide
  pas à la place du joueur.

### Boucle vertueuse avec la mesure

C'est là que tout se rejoint : les recommandations peuvent devenir **empiriques**
plutôt que théoriques :

- Si les sessions mesurées montrent `GPUBusy` saturé → recommander de baisser la
  qualité/résolution ; si c'est `CPUBusy` → baisser la distance d'affichage,
  fermer des process, mais inutile de toucher à la qualité graphique.
- Proposer un **mode benchmark guidé** : « Joue une partie avec le profil A, une
  avec le profil B, je te dis lequel est le meilleur sur TA machine » — c'est
  exactement le comparatif du §3 piloté par l'app.

---

## Empaquetage & divers

- **`extraResources`** (electron-builder) pour `PresentMon-x64.exe` ; vérifier son
  SHA-256 au démarrage (même réflexe que l'auto-update de hasu-client).
- Nouvelles dépendances : `better-sqlite3` (natif — penser à
  `electron-rebuild`), `systeminformation` (pur JS). C'est tout.
- **Budget perf de l'app elle-même** : parsing PresentMon ≈ négligeable ;
  échantillonnage capteurs toutes les 5–15 s seulement ; sondes de diagnostic
  uniquement sur épisode de stutter. L'app d'un moniteur de perf ne doit jamais
  apparaître dans son propre diagnostic « process en arrière-plan ». 🙂
- **Communication EAC** : ajouter une section FAQ « pourquoi c'est sans risque »
  (lecture ETW/capteurs uniquement, rien d'injecté, rien d'envoyé au jeu) — même
  positionnement que la philosophie « légitime par conception » de hasu-client.
