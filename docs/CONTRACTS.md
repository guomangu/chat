# Contrats JSON

- `runtime-config.json`: `{version, generated_at, <clés opérationnelles non sensibles>}`; écriture atomique sous `.neon/`.
- `.neon/state.json`: `{state, session_started_at, session_project, session_status, last_orchestrator_run_at, next_orchestrator_due_at, wave_completed_at, completed_waves, jobs}` plus daemon run/handoff metadata. Updates use interprocess locks; only one project session and one pipeline may be active per framework installation.
- `.neon/daemon.lock` and `.neon/orchestrator.lock`: PID-owned advisory locks. Dead-owner locks are reclaimed; live owners block duplicate controllers/pipelines. Session reset is explicit and refuses active jobs.
- `events.jsonl`: une transition par ligne avec `timestamp_utc`, `wave_id`, `state_from/to`, `duration_sec`, `tokens_used`, `commands_count`, `reason`.
- `learnings.jsonl`: un apprentissage normalisé par ligne (`kind`, `scope_paths`, symptôme, cause, règle, preuve, confiance, vague, rôle, date, commit); append-only avant curation.
- Worker: `{ok:boolean, err:string, learnings:[...]}`; `learnings` vaut `[]` si aucun fait vérifié.
- Testeur: `{status, missing, summary, evidence, learnings}`. `acceptance_criteria` est une liste non vide. Pour `COMPLETE`, chaque critère doit figurer exactement dans une preuve PASS; la commande exacte, le code 0 et l'extrait doivent correspondre à la sortie observée du job QA final.
- Attente: `status=orchestrator_tick_due`, `active_jobs`, `elapsed_sec`, `budget_remaining_sec`; code retour 10.

Les sorties longues sont archivées sous `.neon/logs/<job_id>/<séquence>.log`; les logs de session Codex sont sous `.neon/sessions/<project-hash>/runs/`; les handoffs par défaut sont sous `.neon/handoffs/` hors du dépôt projet. Les aperçus et journaux passent par la redaction. Le processus orchestrateur est en lecture seule et désactive BrowserOS; les workers n'héritent que d'un environnement allowlisté.
