# Runbook incidents

## Contrôleur et sessions

- Démarrage normal : `neon-daemon --project=/chemin/absolu/vers/le-projet`. Il reste au premier plan; utiliser `ops/neon-daemon.service.example` pour un redémarrage systemd. L'installation ne l'active jamais.
- Contrôleur déjà actif : ne pas supprimer `daemon.lock`. Lire son PID et vérifier le processus. Un verrou d'un PID mort est récupéré au prochain démarrage.
- Charte invalide/modifiée : contrôler le JSON, les critères et leur commande exacte `verification_commands`, `in_scope`/`out_of_scope`, le hash de session et le handoff. Une modification déclenche `blocked` et coupe les jobs; après revue, démarrer une nouvelle session explicitement avec `--reset-session`.
- Session `complete` / `charter_acceptance_verified` : vérifier le rapport de la vague référencée et ses preuves exactes avant de clôturer. Le contrôleur ne se réarme pas tout seul.
- `checkpoint_generation_failed` ou état JSON illisible : ne pas initialiser manuellement un état `IDLE`; préserver `.neon/state.json`, réparer le checkpoint/configuration ou restaurer une sauvegarde après diagnostic.
- `state.json disappeared after initialization` : restaurer le fichier sauvegardé correspondant à la session; ne pas supprimer `.neon/state.initialized` pour contourner le refus, car cela peut remettre le budget à zéro.
- `invalid_orchestrator_report` ou `repeated_orchestrator_failure` : consulter le transcript du daemon et l'output schema. Après trois échecs consécutifs le runtime bloque la session; corriger la cause puis faire un reset explicite.
- `Codex permission profile ... missing` : vérifier Codex CLI ≥ 0.138, `neon-worker`/`neon-readonly`, l'activation du proxy, et l'absence de `sandbox_mode`/`sandbox_workspace_write`. Sauvegarder une configuration custom avant d'exécuter `install.sh --sync-config`.
- `Codex autonomous security profile validation failed` : comparer toutes les permissions du `CODEX_HOME/config.toml` avec le modèle généré; restaurer les refus, la portée workspace, les domaines exacts et le proxy. Garder une copie avant toute synchronisation.
- `project-local .codex/config.toml` refusé : déplacer les réglages nécessaires vers `CODEX_HOME/config.toml` portable. Le mode autonome ne charge pas de configuration Codex issue du projet.
- Dépendance impossible à télécharger : vérifier que le domaine du registry est explicitement allowlisté dans le profil `neon-worker`; ne pas désactiver le proxy. Les navigateurs/MCP externes restent indisponibles par défaut.
- `HALTED_BUDGET` ou `no_safe_wave_window` : le budget est terminal pour cette session. Examiner le handoff, Git, jobs et worktrees; lancer explicitement `neon-daemon --project=/chemin/absolu/vers/le-projet --reset-session` uniquement pour un nouveau budget.
- Session déjà liée à un autre projet : une installation ne gère qu'un projet à la fois. Terminer ou réinitialiser explicitement la session après vérification; ne pas changer `session_project` manuellement.
- Redémarrage en cours d'orchestration : le daemon marque le tour interrompu, relance Codex et lui demande de réconcilier jobs/worktrees avant tout nouvel objectif.
- Jobs encore actifs à la fin du budget : le contrôleur draine les jobs, puis tue le groupe PID et marque `interrupted` au terme du délai maximal. Relever les rapports et vérifier Git avant la session suivante.
- `orphaned_job_pid` / job `orphaned_unverified` : le PID est vivant mais son identité n'est pas vérifiable, ou il n'a pas terminé après arrêt. Ne pas réinitialiser; inspecter la commande et le worktree, arrêter le processus correspondant manuellement, puis contrôler le diff et l'état du job.
- `orchestrator_pid_unverified` : le contrôleur ne peut pas prouver que le PID enregistré est toujours le processus Codex initial. Ne pas le tuer à l'aveugle; vérifier son identité/sa commande, l'arrêter manuellement si nécessaire, puis relire l'état et le handoff.
- Verrou `state.lock` : vérifier le PID. Ne pas supprimer un lock vivant; les locks des processus morts sont repris automatiquement. Les mises à jour d'état passent par `StateStore`.

- `failed_loop_detected`: arrêter la commande répétée, lire `loop_pattern` et l'extrait; changer l'hypothèse avant tout nouveau mandat.
- `failed_no_progress`: vérifier diff, processus long et logs; relancer uniquement après identifier le blocage.
- Conflit lane: ne pas fusionner à l'aveugle; isoler le conflit dans une tâche de résolution, puis rejouer les validations.
- Intégration refusée: le workspace source reste intact et la branche `neon/*-integration` est conservée pour inspection; résoudre le conflit dans son worktree puis fusionner après QA.
- Saturation contexte: consulter l'état du job et son handoff compact; démarrer un contexte neuf avec seuls contrats et chemins pertinents.
- Navigateur UI/BrowserOS indisponible : surface désactivée par défaut. Renvoyer une preuve `evidence.verdict=BLOCKED_ENV`; l'orchestrateur bloque la session si le critère en dépend.
- Lock/lease orphelin: comparer heartbeat et PID; marquer le job stale après TTL, puis réconcilier avant reprise.
- `neon-doc-lint` en échec: traiter taille, chemins manquants, index orphelin et secrets; ne pas cacher l'échec par suppression arbitraire.
- `Not enough session budget remains...`: aucune vague n'est partie. Finir la revue/handoff dans le temps réservé ou démarrer une nouvelle session explicitement.
- `Write-capable jobs must declare allowed_paths`: définir une whitelist exacte; ne pas contourner en passant `danger-full-access`.
- Secret suivi par Git au pré-vol : retirer le secret du dépôt, révoquer/faire tourner le credential exposé, puis vérifier l'historique Git. Le simple retrait du fichier au HEAD ne suffit pas.
- QA `VETO` malgré des commandes vertes : comparer chaque critère avec `observed_evidence.commands_executed`; la chaîne doit correspondre exactement et avoir `exit_code=0`. Une preuve d'environnement bloqué est `verdict=BLOCKED_ENV`; l'état final du testeur reste `VETO`.
- Commande Git timeout : diagnostiquer verrou, hook, FS ou processus Git; la commande a échoué de façon bornée. Ne pas la relancer inchangée.
