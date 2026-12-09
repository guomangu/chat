export function parseTesterVerdict(rawOrObj, workerLanes) {
  if (!rawOrObj || (typeof rawOrObj !== 'string' && typeof rawOrObj !== 'object')) {
    return { status: 'VETO', missing: [], summary: 'Tester produced no structured verdict.', evidence: [], learnings: [] };
  }
  try {
    const parsed =
      typeof rawOrObj === 'object' ? rawOrObj : JSON.parse(String(rawOrObj).trim());
    const validStatus = ['COMPLETE', 'INCOMPLETE', 'VETO'].includes(parsed?.status)
      ? parsed.status
      : 'VETO';
    const laneSet = new Set(workerLanes);
    const missing = Array.isArray(parsed?.missing)
      ? parsed.missing
          .filter(
            (m) =>
              m &&
              typeof m.lane === 'string' &&
              typeof m.directive === 'string' &&
              m.directive.trim() &&
              laneSet.has(m.lane.trim())
          )
          .map((m) => ({ lane: m.lane.trim(), directive: m.directive.trim() }))
      : [];
    const evidence = Array.isArray(parsed?.evidence) ? parsed.evidence.filter((e) => e && typeof e.criterion === 'string' && typeof e.command_executed === 'string' && e.command_executed.trim() && Number.isInteger(e.exit_code) && typeof e.evidence_excerpt === 'string' && e.evidence_excerpt.trim() && ['PASS','FAIL','BLOCKED_ENV'].includes(e.verdict)) : [];
    const evidencePass = evidence.length > 0 && evidence.every((e) => e.verdict === 'PASS' && e.exit_code === 0);
    return {
      status: validStatus === 'COMPLETE' && !evidencePass ? 'VETO' : validStatus,
      missing,
      summary: typeof parsed?.summary === 'string' ? parsed.summary.trim() : '',
      evidence,
      learnings: Array.isArray(parsed?.learnings) ? parsed.learnings : [],
    };
  } catch {
    return {
      status: 'VETO',
      missing: [],
      summary: `Unparseable tester output: ${String(rawOrObj).slice(0, 240)}`,
      evidence: [], learnings: [],
    };
  }
}

export function buildTesterTask({ acceptanceCriteria, round, workerResults, workerLanes, isFinalAllowedRound }) {
  const workerSummary = workerResults
    .map((r) => {
      const files = r.report?.observed_evidence?.files_changed?.length ?? 0;
      const ack = r.report?.worker_ack ? JSON.stringify(r.report.worker_ack) : 'none';
      const guard = r.report?.guard_audit?.passed ?? false;
      return `- lane="${r.lane}" status=${r.report?.status || 'unknown'} guard=${guard} files=${files} ack=${ack}`;
    })
    .join('\n');

  const lines = [
    `Role: Testeur-Contrôleur (Consolidated QA, Direct Self-Healing Fixes & Gap Feedback — Round ${round + 1}).`,
    `Declared worker lanes: ${workerLanes.join(', ')}.`,
    `Worker outcomes from this round:\n${workerSummary}`,
    acceptanceCriteria
      ? `Locked Acceptance Criteria & Architecture Contracts:\n${acceptanceCriteria}`
      : 'Audit all changed deliverables across lanes for cross-layer contract alignment, modularity, typecheck, lint, and tests.',
    'Instructions:',
    'Evidence-first: every PASS criterion requires an exact executed command, integer exit_code=0, and a short excerpt from the real output. COMPLETE without at least one valid PASS evidence record is rejected. Return learnings: [] when nothing new was learned.',
    '1. Inspect git status/diff and audit all worker deliverables together in one grouped pass (contracts, line limits, typecheck, lint, tests, build).',
    `1b. Human-Like Live E2E & BrowserOS neo QA: you have the native \`browseros-neo\` MCP server (${process.env.NEON_BROWSEROS_MCP_URL || 'http://127.0.0.1:9010/mcp'}) configured in Codex — call its MCP tools (\`tab_groups\`, \`tabs\`, \`navigate\`, \`snapshot\`, \`act\`, \`read\`, \`run\`, and \`screenshot\` ONLY if explicitly authorized in acceptanceCriteria) directly (do NOT raw-curl \`/mcp\`). First read the target project's \`.env\` (\`PORT\`, \`API_PORT\`, \`EXPO_PUBLIC_API_URL\`) to find the live Web & API URLs. Then test the running application like a real human user: check \`tab_groups\` and \`tabs\` FIRST to reuse the single existing project tab group (or create ONE group for the project if none exists) and reuse an existing tab inside it via \`navigate\` with \`tabId\` — NEVER create a new tab group per iteration or leave orphan tabs/groups open; log in via \`/login\` using env \`NEON_TESTER_ADMIN_EMAIL\` / \`NEON_TESTER_ADMIN_PASSWORD\` (never echo secrets to logs/git), click through menus/tabs, open newly developed Studio routes and public Canvas/site views, fill and submit forms, and trigger interactive widgets using DOM tags and accessibility snapshots (\`snapshot\`/\`act\`/\`read\`/\`run\`) — use \`screenshot\` ONLY when explicitly authorized in acceptanceCriteria.`,
    '1c. Mandatory Console, Runtime & CORS/Network Gate (ZERO-TOLERANCE): on EVERY visited route and after every click/submit, check browser console logs, uncaught page errors (e.g., `Uncaught TypeError: Failed to set an indexed property ... on CSSStyleDeclaration` caused by unflattened `style={[...]}` arrays on web DOM elements, React hydration mismatches), and network requests (`net::ERR_FAILED`, CORS `Access-Control-Allow-Origin` blocks between web origin and API origin, unexpected 4xx/5xx). Any uncaught runtime error, CSSStyleDeclaration error, or CORS/network failure is an automatic blocker that MUST be fixed in place (e.g. `StyleSheet.flatten(...)`, `CORS_ORIGINS` / API URL alignment) or bounced via INCOMPLETE before returning COMPLETE.',
    '2. Fix any minor/local bugs, test failures, or small mismatches DIRECTLY IN PLACE and re-verify inside this warm thread (never bounce small fixes to workers).',
    isFinalAllowedRound
      ? '3. This is the final loop round: return status="COMPLETE" if all checks pass, or "VETO" if critical blockers/gaps remain.'
      : '3. Return JSON strictly matching schema: status="COMPLETE" if complete & green; status="INCOMPLETE" with missing=[{lane, directive}] ONLY if substantial declared features are still missing on specific worker lanes; status="VETO" for major architectural/contract flaws.',
  ];
  return lines.join('\n\n');
}

export async function planTasksWithTester(runner, cwd, objective, testerLane, params) {
  const prompt = [
    `Role: Testeur-Contrôleur (Mini-Orchestrator Planning Step).`,
    `Massive Objective from Concepteur:\n${objective}`,
    `Split this objective into exactly 3 DISJOINT worker tasks (max 3 concurrent workers to match the configured Luna architecture) with non-overlapping allowed_paths and clear forbidden_paths.`,
    `Return ONLY valid JSON: {"tasks":[{"id":"core-engine","lane":"core-engine","allowed_paths":["..."],"forbidden_paths":["..."],"task":"..."}]}`,
  ].join('\n\n');
  const rep = await runner.runTask(
    {
      mode: 'exec', cwd, lane: testerLane, task: prompt, sandbox: 'read-only',
      use_silent_worker_prompt: false, model: params.model, profile: params.profile,
      reasoning_effort: params.reasoning_effort, timeout_sec: 600, max_commands: 40,
      session_mode: 'auto', strict_guard: true, async: false,
    },
    () => {}
  );
  const raw = rep.structured_output ?? (typeof rep.worker_ack?.raw === 'string' ? rep.worker_ack.raw : rep.last_agent_message || '');
  const obj = typeof raw === 'object' ? raw : JSON.parse(String(raw).replace(/^```json\s*|\s*```$/g, '').trim());
  if (!Array.isArray(obj?.tasks) || obj.tasks.length === 0) throw new Error('Tester failed to plan worker tasks from objective.');
  return obj.tasks.slice(0, 3);
}

