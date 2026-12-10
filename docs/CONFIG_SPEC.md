# Configuration opérationnelle

Valeurs par défaut du profil Luna medium; bornes appliquées par `config-runtime.mjs`. `.neon/runtime-config.json` contient uniquement les clés ci-dessous, jamais les secrets.

| Variable | Défaut | Bornes | Sensibilité / effet |
| --- | ---: | ---: | --- |
| `NEON_DEV_HOURS` | 6 | 0.25–168 | Public; budget session |
| `NEON_ORCHESTRATOR_INTERVAL_MIN` | 20 | 0.1–30 | Public; tick demandé |
| `NEON_ORCHESTRATOR_MAX_INTERVAL_MIN` | 30 | 1–60 | Public; plafond absolu |
| `NEON_ORCHESTRATOR_RUN_TIMEOUT_SEC` | 3600 | 60–7200 | Public; durée murale max d'un tour Codex orchestrateur |
| `NEON_SESSION_FINALIZE_RESERVE_SEC` | 300 | 60–3600 | Public; réserve finale, aucun nouveau wave-start après sa fenêtre sûre |
| `NEON_SESSION_LOG_MAX_BYTES` | 500000000 | 10 MB–10 GB | Public; plafond cumulatif des sorties JSONL du daemon par projet/session |
| `NEON_HEARTBEAT_SEC` | 60 | 5–600 | Public; lease job |
| `NEON_JOB_LEASE_TTL_SEC` | 180 | 30–3600 | Public; détection de job stale |
| `NEON_WORKER_TIMEOUT_SEC` | 1200 | 15–1500 | Public; arrêt job |
| `CODEX_DEFAULT_MAX_COMMANDS` | 100 | 5–120 | Public; plafond shell |
| `CODEX_MAX_REPEAT_ACTIONS` | 3 | 2–5 | Public; disjoncteur |
| `CODEX_MAX_NO_PROGRESS_SEC` | 480 | 30–3600 | Public; watchdog |
| `CODEX_PROGRESS_CHECK_INTERVAL_SEC` | 300 | 5–3600 | Public; contrôle |
| `CODEX_AUTO_ROTATE_TOKENS` | 70000 | 32000–185000 | Public; contexte |
| `CODEX_LANE_IDLE_MINUTES` | 45 | 5–240 | Public; cache |
| `CODEX_MAX_OUTPUT_CHARS` | 4000 | 500–20000 | Public; sortie LLM |
| `CODEX_MAX_CONCURRENCY` | 3 | 1–4 | Public; workers |
| `NEON_WORKER_ENV_ALLOWLIST` | vide | noms de variables exacts | Public; variables non sensibles à transmettre explicitement; les motifs de secrets restent interdits |
| `NEON_MAX_FIX_ROUNDS_PER_WAVE` | 2 | 0–5 | Public; boucle QA |
| `NEON_TARGET_WAVE_SIZE_MIN/MAX` | 20/30 | 1–120 | Public; dimensionnement indicatif |
| `NEON_DOC_MAX_BYTES` / `NEON_DOC_INDEX_MAX_BYTES` | 4000/1500 | bornées | Public; linter projet |
| `NEON_DOC_CURATION_EVERY_WAVES` | 2 | 1–20 | Public; curation |
| `GITHUB_TOKEN`, `*_PASSWORD`, `*_SECRET`, `*_KEY`, `*_TOKEN` | — | — | Secret; exclus de la projection et filtrés des workers |

Le `.env` local peut remplacer les valeurs par défaut; les bornes restent imposées. Le défaut `NEON_DEV_HOURS=6` a une borne maximale de 168 h. Le daemon reste au premier plan et n'est jamais activé par l'installation. Il lie l'état de session à un seul projet par installation, puis crée un handoff à l'échéance ou lorsqu'il ne reste pas assez de temps pour une vague + QA + réserve de clôture.

`NEON_TESTER_ADMIN_*` est transmis uniquement au rôle testeur. Le reste de l'environnement worker est construit par liste positive; `NEON_WORKER_ENV_ALLOWLIST` ne doit contenir que des paramètres non secrets. Les valeurs correspondant à des noms sensibles sont toujours retirées. Les jobs d'écriture sans `allowed_paths` sont refusés. `danger-full-access` est refusé pour tous les rôles d'une session autonome.
