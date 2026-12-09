---
name: codex-orchestrator
version: 3.0.0
description: Coordinate bounded Neon work waves with deterministic runtime guardrails and evidence-based QA.
---

# Neon orchestration

Read `neon-status`, `.neon/runtime-config.json`, the latest checkpoint and the project's instructions before planning. For project memory, start at `docs/ai/INDEX.md` and read only notes relevant to the assigned paths.

Plan measurable tasks with disjoint `allowed_paths`, explicit read-only shared paths, exact verification commands and acceptance criteria. Use a fresh worker and tester context for each wave. Do not invent work to meet a duration target; continue as soon as a healthy wave finishes.

The runtime enforces the orchestrator tick, worker timeout, command budget, loop guard, output redaction and QA fix limit. On `orchestrator_tick_due`, resume orchestration. On loop/no-progress/crash, change the approach or escalate; never repeat the same work order unchanged.

Require evidence for every QA PASS: command, exit code zero and a short real output excerpt. Allow at most two correction rounds. Workers/testers return structured verified `learnings`; only the orchestrator curates Markdown memory and runs `neon-doc-lint`.

Load additional references only when needed: `docs/ARCHITECTURE_RUNTIME.md`, `docs/CONFIG_SPEC.md`, `docs/CONTRACTS.md`, `docs/RUNBOOK_INCIDENTS.md`, `docs/BENCHMARKS_AND_TESTS.md`.
