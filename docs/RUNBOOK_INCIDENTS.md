# Runbook incidents

## Contrôleur et sessions

- Démarrage normal : `neon-daemon --project=/chemin/absolu/vers/le-projet`. Il reste au premier plan; utiliser `ops/neon-daemon.service.example` pour un redémarrage systemd. L'installation ne l'active jamais.
- Contrôleur déjà actif : ne pas supprimer `daemon.lock`. Lire son PID et vérifier le processus. Un verrou d'un PID mort est récupéré au prochain démarrage.
- `HALTED_BUDGET` ou `no_safe_wave_window` : le budget est terminal pour cette session. Examiner le handoff, Git, jobs et worktrees; lancer explicitement `neon-daemon --project=/chemin/absolu/vers/le-projet --reset-session` uniquement pour un nouveau budget.
- Session déjà liée à un autre projet : une installation ne gère qu'un projet à la fois. Terminer ou réinitialiser explicitement la session après vérification; ne pas changer `session_project` manuellement.
- Redémarrage en cours d'orchestration : le daemon marque le tour interrompu, relance Codex et lui demande de réconcilier jobs/worktrees avant tout nouvel objectif.
- Jobs encore actifs à la fin du budget : le contrôleur draine les jobs, puis tue le groupe PID et marque `interrupted` au terme du délai maximal. Relever les rapports et vérifier Git avant la session suivante.
- Verrou `state.lock` : vérifier le PID. Ne pas supprimer un lock vivant; les locks des processus morts sont repris automatiquement. Les mises à jour d'état passent par `StateStore`.

- `failed_loop_detected`: arrêter la commande répétée, lire `loop_pattern` et l'extrait; changer l'hypothèse avant tout nouveau mandat.
- `failed_no_progress`: vérifier diff, processus long et logs; relancer uniquement après identifier le blocage.
- Conflit lane: ne pas fusionner à l'aveugle; isoler le conflit dans une tâche de résolution, puis rejouer les validations.
- Intégration refusée: le workspace source reste intact et la branche `neon/*-integration` est conservée pour inspection; résoudre le conflit dans son worktree puis fusionner après QA.
- Saturation contexte: consulter l'état du job et son handoff compact; démarrer un contexte neuf avec seuls contrats et chemins pertinents.
- CDP/BrowserOS figé: une seule relance propre; si indisponible, retourner `BLOCKED_ENV` avec preuve.
- Lock/lease orphelin: comparer heartbeat et PID; marquer le job stale après TTL, puis réconcilier avant reprise.
- `neon-doc-lint` en échec: traiter taille, chemins manquants, index orphelin et secrets; ne pas cacher l'échec par suppression arbitraire.
- `Not enough session budget remains...`: aucune vague n'est partie. Finir la revue/handoff dans le temps réservé ou démarrer une nouvelle session explicitement.
- `Write-capable jobs must declare allowed_paths`: définir une whitelist exacte; ne pas contourner en passant `danger-full-access`.
- Secret suivi par Git au pré-vol : retirer le secret du dépôt, révoquer/faire tourner le credential exposé, puis vérifier l'historique Git. Le simple retrait du fichier au HEAD ne suffit pas.
- QA `VETO` malgré des commandes vertes : comparer chaque critère avec `observed_evidence.commands_executed`; la chaîne doit correspondre exactement et avoir `exit_code=0`. Relancer une vérification finale avec un critère mesurable par commande.
- Commande Git timeout : diagnostiquer verrou, hook, FS ou processus Git; la commande a échoué de façon bornée. Ne pas la relancer inchangée.
