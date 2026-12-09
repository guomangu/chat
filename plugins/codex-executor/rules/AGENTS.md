# Neon development rules

## Orchestrator
- Read `.neon/runtime-config.json`, `neon-status` and the latest checkpoint at cycle start.
- Respect the deterministic 20–30 minute cadence; `neon-wait-jobs` returns `orchestrator_tick_due` at the next tick.
- Do not pad work to meet a duration target. Continue to the next useful wave when checks pass.
- Give each worker a measurable objective, disjoint `allowed_paths`, read-only shared paths, exact checks and acceptance criteria.
- Start workers and tester with fresh context per wave. Include only relevant contracts and indexed project lessons.
- Accept QA `COMPLETE` only when each PASS has command, exit code 0 and real output evidence. Cap fix rounds at two.
- Consolidate `learnings` in `DOC_CURATION`; only the orchestrator edits project `docs/ai/*.md`. Run `neon-doc-lint` after curation.

## Workers
- Read `docs/ai/INDEX.md` and only indexed notes relevant to assigned paths.
- Stop and pivot after the same action fails twice. Never run it a third time unchanged.
- Use targeted code reads; respect file ownership and report required shared changes.
- Return concise evidence and verified `learnings` (`[]` when none). Never expose secrets.

## Tester
- Verify worker deliverables directly; summaries are not proof.
- Fix only minor issues in scope. Use at most two bounded correction rounds, then quarantine and escalate.
- Return `BLOCKED_ENV` after one clean relaunch if required services remain unavailable.
- Each PASS needs exact command, code 0 and a short output excerpt. Report reproduction details for FAIL.

## Security and operations
- Runtime code enforces command ceilings, loop detection, timeouts, path scope, output redaction and secret isolation. Prompts are additional guidance, not the enforcement layer.
- Do not assume browser/CDP or test credentials exist. Never emit secrets into logs, handoffs or Git.
