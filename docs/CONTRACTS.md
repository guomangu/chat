# Contrats JSON

- `runtime-config.json`: `{version, generated_at, <clés opérationnelles non sensibles>}`; écriture atomique sous `.neon/`.
- `.neon/state.json`: `{state, session_started_at, last_orchestrator_run_at, next_orchestrator_due_at, wave_completed_at, jobs}`; transitions via `StateStore` and supervisor tick detection.
- `events.jsonl`: une transition par ligne avec `timestamp_utc`, `wave_id`, `state_from/to`, `duration_sec`, `tokens_used`, `commands_count`, `reason`.
- `learnings.jsonl`: un apprentissage normalisé par ligne (`kind`, `scope_paths`, symptôme, cause, règle, preuve, confiance, vague, rôle, date, commit); append-only avant curation.
- Worker: `{ok:boolean, err:string, learnings:[...]}`; `learnings` vaut `[]` si aucun fait vérifié.
- Testeur: `{status, missing, summary, evidence, learnings}`. Tout `COMPLETE` exige une preuve PASS avec commande, code 0 et extrait réel.
- Attente: `status=orchestrator_tick_due`, `active_jobs`, `elapsed_sec`, `budget_remaining_sec`; code retour 10.

Les sorties longues sont archivées sous `.neon/logs/<job_id>/<séquence>.log`; leurs aperçus et les journaux passent par la redaction.
