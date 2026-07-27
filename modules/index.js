'use strict';

/** Point d'entrée du kit — voir README.md pour le guide d'intégration. */

module.exports = {
  // Mesure de performance
  ...require('./perf/framestats'),
  ...require('./perf/presentmon'),
  ...require('./perf/stutter'),
  ...require('./perf/gamewatch'),
  probes: require('./perf/probes'),
  ...require('./perf/session-store'),
  ...require('./perf/session-recorder'),
  ...require('./perf/pingmon'),
  ...require('./perf/alerts'),
  ...require('./perf/cpu-governor'),

  // Config jeu (backups, profils)
  iniEdit: require('./config/ini-edit'),
  backups: require('./config/backups'),
  profiles: require('./config/profiles'),

  // Matériel & recommandations
  ...require('./hw/detect'),
  ...require('./hw/recommend'),
};
