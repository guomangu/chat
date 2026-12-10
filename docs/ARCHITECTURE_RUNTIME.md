# Architecture runtime Neon

## Flux

`neon-daemon → Codex orchestrateur (lecture seule) → pré-vol → worktrees workers → intégration → QA indépendante → checkpoint/handoff`.
`neon-daemon` est un contrôleur en premier plan : il réveille l'orchestrateur, applique budget/cadence, sérialise la session et reprend après redémarrage. `neon-supervisor` et `neon-wait-jobs` restent des outils de diagnostic/attente et ne réveillent aucun hôte. Aucun service n'est démarré ni activé par l'installation. La reprise après panne machine nécessite un gestionnaire de processus explicite (exemple systemd dans `ops/`).

Une session est liée à un seul projet par racine de framework. Un verrou de session empêche deux contrôleurs; un verrou séparé sérialise les pipelines. Chaque job d'écriture exige une whitelist `allowed_paths` non vide. Le pipeline vérifie que la durée maximale worker + QA tient avant la réserve de clôture et réduit les reprises pour rester dans le budget. Les nouveaux jobs sont refusés après échéance; les jobs déjà actifs sont drainés puis interrompus avec leur PID si le délai de drainage expire.

## Modules

- `config-runtime.mjs` : projection bornée et non sensible des réglages actifs.
- `loop-guard.mjs` : empreintes, répétitions/cycles, watchdog sans progrès.
- `process-exec.mjs` : filtrage des secrets, archive de sorties et arrêt de groupe.
- `lane-isolation.mjs` : worktrees par lane, propriété des chemins, commits de voie et fusion d'intégration après QA.
- `state-store.mjs` / `runtime-lock.mjs` : transitions FSM, heartbeat et mises à jour lecture-modification-écriture sous verrou interprocessus; le journal JSONL conserve les transitions.
- `doc-gardener.mjs` : inbox, lint et sélection ciblée de mémoire projet.
- `preflight.mjs` : contrôle Git, espace, runtime-config, ports zombies et santé documentaire avant chaque vague.
- `codex-runner.mjs` : façade publique; `runner-config`, `runner-utils` et `runner-rollout` portent la configuration et les fonctions pures.
- `runner-foundation`, `runner-runtime`, `runner-tools`, `runner-batches`, `runner-scopes`, `runner-process`, `runner-events` et `runner-jobs` : couches héritées, toutes limitées à 450 lignes.
- `wave-pipeline.mjs` : worktrees, intégration, QA evidence-first, corrections bornées et déclenchement de curation.
- `bin/neon-daemon` : boucle de réveil durable, timeout de l'orchestrateur, reprise de session, drainage, logs redigés et handoff final.

L'état machine, la configuration, les locks, les journaux et les handoffs sont conservés dans `.neon/` à la racine du framework. Les sessions sont globales à cette installation; ne pas lancer deux projets simultanément. Les apprentissages appartiennent au dépôt projet, sont des affirmations non fiables jusqu'à vérification indépendante et ne sont consolidés qu'après curation.

L'orchestrateur daemon utilise `read-only` et désactive BrowserOS. Les workers restent dans `workspace-write`, avec chemins stricts et sandbox; `danger-full-access` est refusé pendant une session autonome. Les commandes de push, publication, fusion de PR, déploiement et changements de production sont non contournables. La frontière ne couvre pas toutes les intégrations externes arbitraires : ne pas fournir d'accès réseau ou de secret inutile au processus.
