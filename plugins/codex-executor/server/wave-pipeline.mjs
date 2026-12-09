import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function parseTesterVerdict(rawOrObj, workerLanes) {
  if (!rawOrObj || (typeof rawOrObj !== 'string' && typeof rawOrObj !== 'object')) {
    return { status: 'VETO', missing: [], summary: 'Tester produced no structured verdict.' };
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
    return {
      status: validStatus,
      missing,
      summary: typeof parsed?.summary === 'string' ? parsed.summary.trim() : '',
    };
  } catch {
    return {
      status: 'VETO',
      missing: [],
      summary: `Unparseable tester output: ${String(rawOrObj).slice(0, 240)}`,
    };
  }
}

function buildTesterTask({ acceptanceCriteria, round, workerResults, workerLanes, isFinalAllowedRound }) {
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

export async function runWavePipelineImpl(runner, params, onProgress) {
  const cwd = path.resolve(params.cwd || process.cwd());
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    throw new Error(`Working directory does not exist or is not a directory: ${cwd}`);
  }
  const parsedTester =
    typeof params.tester_json === 'string' && params.tester_json.trim()
      ? JSON.parse(params.tester_json)
      : params.tester;
  const tester = parsedTester && typeof parsedTester === 'object' ? parsedTester : {};
  const testerLane = String(tester.lane || 'testeur-controleur').trim() || 'testeur-controleur';
  const parsedTasks =
    typeof params.tasks_json === 'string' && params.tasks_json.trim()
      ? JSON.parse(params.tasks_json)
      : params.tasks;
  let tasks = Array.isArray(parsedTasks) ? parsedTasks.filter(Boolean) : [];
  if (tasks.length === 0 && typeof params.objective === 'string' && params.objective.trim()) {
    tasks = await planTasksWithTester(runner, cwd, params.objective.trim(), testerLane, params);
  }
  if (tasks.length === 0) {
    throw new Error('codex_wave_pipeline requires objective, tasks[], or tasks_json.');
  }
  const clampedConcurrency = Math.min(Math.max(Number(params.max_concurrency ?? 4), 1), 4);
  const normalizedParams = { ...params, tasks, tester: parsedTester, max_concurrency: clampedConcurrency };

  // Validate batch tasks upfront (enforces distinct lanes & disjoint allowed_paths before spawning)
  const normalizedTasks = runner.normalizeAndValidateBatch(normalizedParams);
  const taskByLane = new Map(normalizedTasks.map((t) => [t.lane, t]));
  const workerLanes = normalizedTasks.map((t) => t.lane);

  if (taskByLane.has(testerLane)) {
    throw new Error(`Tester lane "${testerLane}" must be distinct from worker lanes.`);
  }
  const maxLoops = Math.min(Math.max(Number(tester.max_loops ?? 2), 0), 5);
  const defaultTesterAllowed = [...new Set(normalizedTasks.flatMap((t) => t.allowed_paths || []))];
  const testerAllowedPaths = Array.isArray(tester.allowed_paths) && tester.allowed_paths.length
    ? tester.allowed_paths
    : defaultTesterAllowed;
  const testerForbiddenPaths = Array.isArray(tester.forbidden_paths) ? tester.forbidden_paths : [];

  const jobId = `pl_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const logPath = path.join(runner.jobsDir, `${jobId}.jsonl`);
  const metaPath = path.join(runner.jobsDir, `${jobId}.meta.json`);
  fs.writeFileSync(logPath, '', 'utf8');

  const pipelineJob = {
    id: jobId,
    isPipeline: true,
    cancelled: false,
    laneName: 'wave-pipeline',
    model: params.model || normalizedTasks[0].model || 'gpt-6-luna',
    reasoningEffort: tester.reasoning_effort || params.reasoning_effort || 'medium',
    sandbox: params.sandbox || 'workspace-write',
    cwd,
    logPath,
    metaPath,
    threadId: null,
    status: 'running',
    startedAt: Date.now(),
    lastEventAt: Date.now(),
    finishedAt: null,
    exitCode: null,
    signal: null,
    eventCount: 0,
    observedCommands: [],
    observedFileEvents: [],
    finalFilesChanged: [],
    errors: [],
    done: false,
    waiters: [],
    activeSubLanes: new Set(),
    persistedReport: null,
  };
  runner.jobs.set(jobId, pipelineJob);

  const appendEvent = (event) => {
    pipelineJob.eventCount++;
    pipelineJob.lastEventAt = Date.now();
    try {
      fs.appendFileSync(logPath, `${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`, 'utf8');
    } catch {}
    if (onProgress) onProgress(pipelineJob.eventCount, event.message || event.phase || 'pipeline');
  };

  const executePipeline = async () => {
    const fileSet = new Map();
    let totalCommands = 0;
    let allGuardsPassed = true;
    const roundHistory = [];
    let finalVerdict = { status: 'VETO', missing: [], summary: 'Pipeline did not complete.' };

    const recordReport = (report) => {
      if (!report) return;
      totalCommands += report.guard_audit?.commands_count || 0;
      if (report.guard_audit && report.guard_audit.passed === false) allGuardsPassed = false;
      for (const fc of report.observed_evidence?.files_changed || []) {
        if (fc?.path) fileSet.set(fc.path, fc);
      }
    };

    try {
      appendEvent({ phase: 'workers_round_0', message: `Starting ${normalizedTasks.length} parallel workers` });
      let currentBatch = await runner.runBatch(
        { ...params, tasks: normalizedTasks, session_mode: 'auto', parent_job_id: jobId },
        onProgress
      );
      for (const r of currentBatch.results) recordReport(r.report);

      for (let round = 0; round <= maxLoops; round++) {
        if (pipelineJob.cancelled) {
          finalVerdict = { status: 'VETO', missing: [], summary: 'Pipeline cancelled.' };
          break;
        }
        appendEvent({ phase: `tester_round_${round}`, message: `Running Testeur-Contrôleur (${testerLane}) audit round ${round + 1}` });
        const testerPrompt = buildTesterTask({
          acceptanceCriteria: tester.acceptance_criteria,
          round,
          workerResults: currentBatch.results,
          workerLanes,
          isFinalAllowedRound: round >= maxLoops,
        });

        const testerReport = await runner.runTask(
          {
            mode: 'exec',
            cwd,
            lane: testerLane,
            task: testerPrompt,
            allowed_paths: testerAllowedPaths,
            forbidden_paths: testerForbiddenPaths,
            output_schema_path: runner.testerOutputSchemaPath,
            use_silent_worker_prompt: false,
            model: tester.model || params.model,
            profile: tester.profile || params.profile,
            reasoning_effort: tester.reasoning_effort || params.reasoning_effort,
            sandbox: tester.sandbox || (process.env.NEON_BROWSEROS_MCP_URL ? 'danger-full-access' : 'workspace-write'),
            timeout_sec: tester.timeout_sec || params.timeout_sec,
            max_commands: tester.max_commands || params.max_commands,
            session_mode: 'auto',
            strict_guard: true,
            parent_job_id: jobId,
            async: false,
          },
          onProgress
        );
        recordReport(testerReport);
        if (testerReport.thread_id) pipelineJob.threadId = testerReport.thread_id;

        const verdictPayload =
          testerReport.structured_output ??
          (typeof testerReport.worker_ack?.raw === 'string'
            ? testerReport.worker_ack.raw
            : testerReport.last_agent_message || '');
        finalVerdict = parseTesterVerdict(verdictPayload, workerLanes);
        roundHistory.push({
          round: round + 1,
          tester_status: testerReport.status,
          verdict: finalVerdict.status,
          missing_lanes: finalVerdict.missing.map((m) => m.lane),
          summary: finalVerdict.summary,
        });
        appendEvent({
          phase: `verdict_round_${round}`,
          verdict: finalVerdict.status,
          message: `Tester round ${round + 1}: ${finalVerdict.status}`,
        });

        if (pipelineJob.cancelled || finalVerdict.status !== 'INCOMPLETE' || round >= maxLoops || finalVerdict.missing.length === 0) {
          break;
        }

        // Dispatch follow-ups ONLY to declared worker lanes flagged by Tester, preserving hot cache & scope
        const mergedByLane = new Map();
        for (const item of finalVerdict.missing) {
          const prev = mergedByLane.get(item.lane) || [];
          prev.push(item.directive);
          mergedByLane.set(item.lane, prev);
        }
        const followUpTasks = [];
        for (const [lane, directives] of mergedByLane.entries()) {
          const base = taskByLane.get(lane);
          if (!base) continue;
          followUpTasks.push({
            ...base,
            id: `${base.id}-fix-r${round + 1}`,
            task: `[TESTER GAP FEEDBACK — ROUND ${round + 1}]\nComplete these missing requirements cleanly while keeping all existing passing work intact:\n- ${directives.join('\n- ')}`,
          });
        }
        if (followUpTasks.length === 0 || pipelineJob.cancelled) break;

        appendEvent({
          phase: `workers_followup_${round + 1}`,
          message: `Resuming ${followUpTasks.length} worker lane(s): ${followUpTasks.map((t) => t.lane).join(', ')}`,
        });
        currentBatch = await runner.runBatch(
          { ...params, tasks: followUpTasks, session_mode: 'auto', parent_job_id: jobId },
          onProgress
        );
        for (const r of currentBatch.results) recordReport(r.report);
      }

      pipelineJob.done = true;
      pipelineJob.finishedAt = Date.now();
      pipelineJob.finalFilesChanged = [...fileSet.values()];
      const completeOk = !pipelineJob.cancelled && finalVerdict.status === 'COMPLETE' && allGuardsPassed;
      pipelineJob.status = pipelineJob.cancelled ? 'cancelled' : completeOk ? 'completed' : 'failed';
      pipelineJob.exitCode = completeOk ? 0 : 1;

      const report = {
        job_id: jobId,
        thread_id: pipelineJob.threadId,
        status: pipelineJob.status,
        model: pipelineJob.model,
        reasoning_effort: pipelineJob.reasoningEffort,
        sandbox: pipelineJob.sandbox,
        cwd,
        exit_code: pipelineJob.exitCode,
        duration_ms: pipelineJob.finishedAt - pipelineJob.startedAt,
        events_count: pipelineJob.eventCount,
        idle_seconds: 0,
        guard_audit: {
          strict_guard: true,
          passed: allGuardsPassed,
          commands_count: totalCommands,
        },
        observed_evidence: {
          files_changed: pipelineJob.finalFilesChanged,
          commands_executed: [],
          failed_commands_count: completeOk ? 0 : 1,
        },
        worker_ack: {
          ok: completeOk,
          err: completeOk ? '' : `[${finalVerdict.status}] ${finalVerdict.summary}`,
        },
        cache_metrics: {
          lane: 'wave-pipeline',
          thread_reused: false,
          turns_on_thread: roundHistory.length,
        },
        pipeline_summary: {
          verdict: finalVerdict.status,
          rounds: roundHistory.length,
          tester_lane: testerLane,
          tester_summary: finalVerdict.summary,
          missing: finalVerdict.missing,
          round_history: roundHistory,
        },
        errors: pipelineJob.errors,
        log_path: logPath,
      };
      fs.writeFileSync(metaPath, JSON.stringify(report, null, 2), 'utf8');
      pipelineJob.persistedReport = report;
      for (const resolve of pipelineJob.waiters) resolve(report);
      pipelineJob.waiters = [];
      return report;
    } catch (err) {
      pipelineJob.done = true;
      pipelineJob.finishedAt = Date.now();
      pipelineJob.status = 'failed';
      pipelineJob.exitCode = 1;
      pipelineJob.errors.push(err?.message || String(err));
      const report = {
        job_id: jobId,
        status: 'failed',
        cwd,
        exit_code: 1,
        duration_ms: pipelineJob.finishedAt - pipelineJob.startedAt,
        guard_audit: { strict_guard: true, passed: false, commands_count: totalCommands },
        observed_evidence: { files_changed: [...fileSet.values()] },
        worker_ack: { ok: false, err: pipelineJob.errors.join('; ') },
        cache_metrics: { lane: 'wave-pipeline' },
        errors: pipelineJob.errors,
        log_path: logPath,
      };
      fs.writeFileSync(metaPath, JSON.stringify(report, null, 2), 'utf8');
      pipelineJob.persistedReport = report;
      for (const resolve of pipelineJob.waiters) resolve(report);
      pipelineJob.waiters = [];
      return report;
    }
  };

  if (params.async !== false) {
    setImmediate(() => {
      void executePipeline();
    });
    return {
      job_id: jobId,
      status: 'running',
      lane: 'wave-pipeline',
      worker_count: normalizedTasks.length,
      worker_lanes: workerLanes,
      tester_lane: testerLane,
      max_loops: maxLoops,
      log_path: logPath,
    };
  }
  return await executePipeline();
}
