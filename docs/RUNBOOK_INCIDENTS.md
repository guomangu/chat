# Runbook incidents

- `failed_loop_detected`: arrêter la commande répétée, lire `loop_pattern` et l'extrait; changer l'hypothèse avant tout nouveau mandat.
- `failed_no_progress`: vérifier diff, processus long et logs; relancer uniquement après identifier le blocage.
- Conflit lane: ne pas fusionner à l'aveugle; isoler le conflit dans une tâche de résolution, puis rejouer les validations.
- Intégration refusée: le workspace source reste intact et la branche `neon/*-integration` est conservée pour inspection; résoudre le conflit dans son worktree puis fusionner après QA.
- Saturation contexte: consulter l'état du job et son handoff compact; démarrer un contexte neuf avec seuls contrats et chemins pertinents.
- CDP/BrowserOS figé: une seule relance propre; si indisponible, retourner `BLOCKED_ENV` avec preuve.
- Lock/lease orphelin: comparer heartbeat et PID; marquer le job stale après TTL, puis réconcilier avant reprise.
- `neon-doc-lint` en échec: traiter taille, chemins manquants, index orphelin et secrets; ne pas cacher l'échec par suppression arbitraire.
