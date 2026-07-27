'use strict';

/**
 * Recommandations selon le matériel — fonctions pures, testables partout.
 */

/**
 * Classe le GPU en 3 tiers à partir du nom + VRAM.
 * Heuristique par familles (pas de base de données exhaustive) ; en dernier
 * recours, la VRAM tranche. En cas de doute, proposer le benchmark guidé.
 * @returns {'low'|'mid'|'high'}
 */
function gpuTier(name, vramGb = null) {
  const n = (name || '').toLowerCase();

  // GPU intégrés → low
  // vega \d+ : « Vega 11 » (APU Ryzen) ne matchait pas \d\b et filait au tier supérieur
  if (/(uhd graphics|hd graphics|iris|vega \d+\b|radeon\(tm\) graphics|radeon graphics)/.test(n)) return 'low';

  // NVIDIA
  if (/rtx\s*\d{3,4}/.test(n)) return 'high';
  const gtx = n.match(/gtx\s*(\d{3,4})/);
  if (gtx) {
    const model = parseInt(gtx[1], 10);
    if (model >= 1050) return 'mid';   // GTX 10xx / 16xx
    return 'low';                       // GTX 9xx et avant
  }

  // AMD
  if (/rx\s*[6-9]\d{3}\b/.test(n)) return 'high';      // RX 6000/7000/9000
  if (/rx\s*5\d{3}\b|rx\s*5\d{2}\b|rx\s*4\d{2}\b/.test(n)) return 'mid'; // RX 5000 / 400-500

  // Intel Arc
  if (/arc\s*a?\d{3}/.test(n)) return 'mid';

  // Inconnu → la VRAM tranche (NaN ne doit pas classer « low »)
  if (Number.isFinite(vramGb)) return vramGb >= 8 ? 'high' : vramGb >= 4 ? 'mid' : 'low';
  return 'mid';
}

/** Mode de rendu Fortnite conseillé par tier. */
function recommendRenderer(tier) {
  return { low: 'Performance', mid: 'DirectX 11', high: 'DirectX 12' }[tier] || 'DirectX 11';
}

/**
 * Options de limite FPS selon l'écran et (si dispo) les FPS mesurés.
 * L'app explique le compromis, le joueur choisit.
 * @returns {[{cap, label, default?: true}]}
 */
function recommendFpsCap({ hz, fpsAvgMeasured = null }) {
  // displayFrequency (Electron) peut être 0/undefined → sans cette garde,
  // les libellés affichaient « undefined FPS » et le cap par défaut était NaN
  if (!Number.isFinite(hz) || hz <= 0) hz = 60;
  hz = Math.round(hz);
  if (fpsAvgMeasured != null && fpsAvgMeasured < hz * 0.95) {
    // GPU limite : plafonner à l'écran régularise les frametimes sans rien perdre
    return [{ cap: hz, label: `${hz} FPS (= écran) : frametimes réguliers, moins de chauffe — recommandé, ton GPU ne dépasse pas l'écran de toute façon`, default: true }];
  }
  return [
    { cap: hz, label: `${hz} FPS (= écran) : silencieux et frais, fluidité parfaite` },
    { cap: hz * 2, label: `${hz * 2} FPS (2× écran) : latence réduite, bon compromis compétitif`, default: true },
    { cap: 0, label: 'Illimité : latence minimale, chauffe et bruit maximum' },
  ];
}

/**
 * Reco « écran sous-exploité » : le Hz actif est inférieur au max supporté
 * (cas très fréquent : écran 144 Hz laissé en 60 Hz).
 */
function screenUnderused(activeHz, maxSupportedHz) {
  // tolérance > 1 Hz : Windows rapporte couramment 59 pour un écran 60 Hz
  if (!activeHz || !maxSupportedHz || maxSupportedHz - activeHz <= 1) return null;
  return {
    activeHz,
    maxSupportedHz,
    message: `Ton écran est réglé sur ${activeHz} Hz alors qu'il supporte ${maxSupportedHz} Hz — change-le dans Paramètres Windows → Affichage → Fréquence de rafraîchissement.`,
  };
}

/**
 * Recos empiriques depuis les mesures PresentMon 2.x d'une session :
 * où est la limite, donc sur quoi agir.
 * @param {{gpuBoundRatio: number|null}} agrégat de session (part des frames GPU-bound)
 */
function recommendFromMeasurements({ gpuBoundRatio }) {
  if (gpuBoundRatio == null) return null;
  if (gpuBoundRatio >= 0.7) {
    return { bottleneck: 'gpu', message: 'Limité par le GPU : baisser la qualité graphique ou la résolution 3D fera directement gagner des FPS.' };
  }
  if (gpuBoundRatio <= 0.3) {
    return { bottleneck: 'cpu', message: 'Limité par le CPU : baisser la qualité graphique ne changera rien — réduis la distance d’affichage et ferme les applications en arrière-plan.' };
  }
  return { bottleneck: 'mixed', message: 'Charge équilibrée CPU/GPU : la config actuelle est bien dimensionnée pour ta machine.' };
}

module.exports = { gpuTier, recommendRenderer, recommendFpsCap, screenUnderused, recommendFromMeasurements };
