# Architecture runtime Neon

## Flux

`Supervisor → Pré-vol → Orchestrateur → Workers → Intégration → Testeur → Curation doc → Checkpoint`.
Le superviseur conserve l'horloge dans `.neon/state.json` et signale `orchestrator_tick_due`; l'hôte doit réveiller la conversation d'orchestration. Aucun travail n'est lancé à l'installation.

## Modules

- `config-runtime.mjs` : projection bornée et non sensible des réglages actifs.
- `loop-guard.mjs` : empreintes, répétitions/cycles, watchdog sans progrès.
- `process-exec.mjs` : filtrage des secrets, archive de sorties et arrêt de groupe.
- `lane-isolation.mjs` : worktrees par lane, propriété des chemins, commits de voie et fusion d'intégration après QA.
- `state-store.mjs` : transitions FSM, heartbeat, écritures atomiques et JSONL.
- `doc-gardener.mjs` : inbox, lint et sélection ciblée de mémoire projet.
- `preflight.mjs` : contrôle Git, espace, runtime-config, ports zombies et santé documentaire avant chaque vague.
- `codex-runner.mjs` : façade publique; `runner-config`, `runner-utils` et `runner-rollout` portent la configuration et les fonctions pures.
- `runner-foundation`, `runner-runtime`, `runner-tools`, `runner-batches`, `runner-scopes`, `runner-process`, `runner-events` et `runner-jobs` : couches héritées, toutes limitées à 450 lignes.
- `wave-pipeline.mjs` : worktrees, intégration, QA evidence-first, corrections bornées et déclenchement de curation.

L'état machine, la configuration et les journaux sont conservés dans `.neon/` à la racine du framework. Les fichiers d'apprentissage appartiennent aux dépôts projets et ne sont initialisés qu'à leur demande via `neon-project-init`.
