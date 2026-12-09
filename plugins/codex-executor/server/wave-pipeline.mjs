import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { RUNTIME_DEFAULTS } from './config-runtime.mjs';
import { appendLearnings, auditAiDocs } from './doc-gardener.mjs';
import { commitOwnedChanges, createIntegrationWorktree, createLaneWorktree, finalizeIntegration, mergeLaneBranches, removeWorktree } from './lane-isolation.mjs';
import { buildTesterTask, parseTesterVerdict, planTasksWithTester } from './wave-contracts.mjs';
export { parseTesterVerdict, planTasksWithTester } from './wave-contracts.mjs';

function gitText(cwd, args) {
  return execFileSync('git', args, { cwd, encoding:'utf8', stdio:['ignore','pipe','pipe'] }).trim();
}

export async function runIsolatedBatch(runner, repo, worktreesDir, waveId, tasks, params, onProgress) {
  if (gitText(repo,['rev-parse','--is-inside-work-tree']) !== 'true') throw new Error('Worktree isolation requires a Git repository.');
  const status=gitText(repo,['status','--porcelain','--untracked-files=all']).split(/\r?\n/).filter((line)=>line && !line.slice(3).replaceAll('\\','/').startsWith('.neon/'));
  if(status.length)throw new Error('Worktree isolation requires a clean starting tree; preserve or commit existing changes before launching this wave.');
  const base=gitText(repo,['rev-parse','HEAD']);
  const lanes=[];
  const isolatedTasks=tasks.map((task)=>{
    const worktree=createLaneWorktree(repo,worktreesDir,waveId,task.lane,base);lanes.push({task,worktree});
    return {...task,cwd:worktree.path,readonly_paths:task.readonly_paths||[],session_mode:'fresh'};
  });
  const batch=await runner.runBatch({...params,cwd:repo,tasks:isolatedTasks,session_mode:'fresh'},onProgress);
  const branches=[];
  for(const result of batch.results){
    const lane=lanes.find((x)=>x.task.lane===result.lane);if(!lane)continue;
    const report=result.report||{};
    const commit=report.status==='completed'
      ? commitOwnedChanges(lane.worktree.path,lane.task.allowed_paths,lane.task.readonly_paths,`Neon ${waveId} ${lane.task.lane}`)
      : {passed:false,ownership:{passed:false,rejected_paths:[]},commit:null};
    if(!commit.passed){
      report.status=commit.ownership?.rejected_paths?.length?'guard_blocked':'failed';
      report.guard_audit={...report.guard_audit,passed:false,ownership_rejected_paths:commit.ownership?.rejected_paths||[],integration_error:commit.error||null};
      result.report=report;
    }else if(commit.commit){branches.push(lane.worktree.branch);}
  }
  const integrated=mergeLaneBranches(repo,branches);
  if(!integrated.passed)throw new Error(`Lane integration conflict at ${integrated.conflict_branch}: ${integrated.error}`);
  const completed=batch.results.filter((r)=>r.report?.status==='completed').length;
  const guardBlocked=batch.results.filter((r)=>r.report?.status==='guard_blocked').length;
  const failed=batch.results.length-completed-guardBlocked;
  batch.status=failed===0&&guardBlocked===0?'completed':'failed';
  batch.summary={...batch.summary,completed,failed,guard_blocked:guardBlocked,all_guards_passed:guardBlocked===0};
  for(const lane of lanes)removeWorktree(repo,lane.worktree);
  return {batch,base,integration_branch:gitText(repo,['branch','--show-current'])};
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
  const maxLoops = Math.min(Math.max(Number(tester.max_loops ?? RUNTIME_DEFAULTS.NEON_MAX_FIX_ROUNDS_PER_WAVE), 0), 2);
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

  const setFsm = (next, details = {}) => {
    if (!runner.stateStore) return;
    const current = runner.stateStore.read().state || 'IDLE';
    if (['COMPLETED','HALTED_BUDGET','HALTED_ERROR'].includes(current)) runner.stateStore.write({ state:'IDLE', jobs:runner.stateStore.read().jobs || {} });
    const state = runner.stateStore.read().state || 'IDLE';
    if (state === 'IDLE' && next === 'ORCHESTRATOR_PLAN') {
      runner.stateStore.transition('PREFLIGHT', { wave_id:jobId, reason:'wave_started' });
    }
    runner.stateStore.transition(next, { wave_id:jobId, ...details });
  };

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
    let integrationWorktree=null;
    let integrationCwd=cwd;
    const worktreesDir=path.join(runner.dataDir,'worktrees',crypto.createHash('sha256').update(cwd).digest('hex').slice(0,12));

    let learningsAdded = 0;
    const recordReport = (report, role = 'worker') => {
      if (!report) return;
      totalCommands += report.guard_audit?.commands_count || 0;
      if (report.guard_audit && report.guard_audit.passed === false) allGuardsPassed = false;
      if (report.status !== 'completed') allGuardsPassed = false;
      for (const fc of report.observed_evidence?.files_changed || []) {
        if (fc?.path) fileSet.set(fc.path, fc);
      }
      const entries = report.structured_output?.learnings || report.worker_ack?.learnings || [];
      if (Array.isArray(entries) && entries.length) {
        const result = appendLearnings(cwd, entries, { wave_id: jobId, role, timestamp_utc: new Date().toISOString(), commit_sha: null });
        learningsAdded += result.added;
      }
    };

    try {
      const currentFsm = runner.stateStore?.read().state || 'IDLE';
      if (!['IDLE','CHECKPOINT','COMPLETED','HALTED_BUDGET','HALTED_ERROR'].includes(currentFsm)) {
        runner.stateStore.write({ state:'IDLE', recovered_from:currentFsm, recovered_at:new Date().toISOString(), jobs:runner.stateStore.read().jobs || {} });
        appendEvent({ phase:'recovery', message:`Recovered stale FSM state ${currentFsm}` });
      }
      if (runner.stateStore?.read().state === 'CHECKPOINT') setFsm('ORCHESTRATOR_PLAN', { reason:'next_wave' });
      else setFsm('ORCHESTRATOR_PLAN', { reason:'plan_ready' });
      setFsm('WORKERS_RUNNING', { reason:'workers_started' });
      appendEvent({ phase: 'workers_round_0', message: `Starting ${normalizedTasks.length} parallel workers` });
      const sourceStatus=gitText(cwd,['status','--porcelain','--untracked-files=all']).split(/\r?\n/).filter((line)=>line && !line.slice(3).replaceAll('\\','/').startsWith('.neon/'));
      if(sourceStatus.length)throw new Error('Worktree isolation requires a clean starting tree; preserve or commit existing changes before launching this wave.');
      integrationWorktree=createIntegrationWorktree(cwd,worktreesDir,jobId);
      integrationCwd=integrationWorktree.path;
      let isolated=await runIsolatedBatch(runner,integrationCwd,worktreesDir,jobId,normalizedTasks,{...params,session_mode:'fresh',parent_job_id:jobId},onProgress);
      let currentBatch=isolated.batch;
      for (const r of currentBatch.results) recordReport(r.report);

      setFsm('INTEGRATING', { reason:'workers_finished' });
      setFsm('TESTING', { reason:'integration_scope_audit_complete' });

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
            cwd: integrationCwd,
            lane: testerLane,
            task: testerPrompt,
            allowed_paths: testerAllowedPaths,
            forbidden_paths: testerForbiddenPaths,
            readonly_paths: Array.isArray(tester.readonly_paths)?tester.readonly_paths:[],
            output_schema_path: runner.testerOutputSchemaPath,
            use_silent_worker_prompt: false,
            model: tester.model || params.model,
            profile: tester.profile || params.profile,
            reasoning_effort: tester.reasoning_effort || params.reasoning_effort,
            sandbox: tester.sandbox || (process.env.NEON_BROWSEROS_MCP_URL ? 'danger-full-access' : 'workspace-write'),
            timeout_sec: tester.timeout_sec || params.timeout_sec,
            max_commands: tester.max_commands || params.max_commands,
            session_mode: 'fresh',
            fresh_session: true,
            secret_profile: 'tester',
            strict_guard: true,
            parent_job_id: jobId,
            async: false,
          },
          onProgress
        );
        if(testerReport.guard_audit?.passed!==false){
          const qaCommit=commitOwnedChanges(integrationCwd,testerAllowedPaths,tester.readonly_paths||[],`Neon ${jobId} QA round ${round+1}`);
          if(!qaCommit.passed){testerReport.status='guard_blocked';testerReport.guard_audit={...testerReport.guard_audit,passed:false,ownership_rejected_paths:qaCommit.ownership?.rejected_paths||[]};}
        }
        recordReport(testerReport, 'tester');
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

        setFsm('FIXING', { reason:'tester_requested_bounded_fix' });

        appendEvent({
          phase: `workers_followup_${round + 1}`,
          message: `Resuming ${followUpTasks.length} worker lane(s): ${followUpTasks.map((t) => t.lane).join(', ')}`,
        });
        setFsm('WORKERS_RUNNING',{reason:'bounded_fix_workers_started'});
        isolated=await runIsolatedBatch(runner,integrationCwd,worktreesDir,`${jobId}-fix-${round+1}`,followUpTasks,{...params,session_mode:'fresh',parent_job_id:jobId},onProgress);
        currentBatch=isolated.batch;
        for (const r of currentBatch.results) recordReport(r.report);
        setFsm('INTEGRATING', { reason:'fix_workers_finished' });
        setFsm('TESTING', { reason:'fix_round_finished' });
      }

      pipelineJob.done = true;
      pipelineJob.finishedAt = Date.now();
      pipelineJob.finalFilesChanged = [...fileSet.values()];
      const docAudit = learningsAdded >= 3 || finalVerdict.status === 'VETO'
        ? auditAiDocs(cwd, { maxBytes: Number(process.env.NEON_DOC_MAX_BYTES) || 4000, indexMaxBytes: Number(process.env.NEON_DOC_INDEX_MAX_BYTES) || 1500 })
        : { ok: true, errors: [], files: 0 };
      const docCurationRequired = learningsAdded >= 3 || !docAudit.ok || finalVerdict.status === 'VETO';
      if (docCurationRequired) setFsm('DOC_CURATION', { reason:'documentation_guard_triggered' });
      setFsm('CHECKPOINT', { reason:finalVerdict.status.toLowerCase(), commands_count:totalCommands });
      if (runner.stateStore) runner.stateStore.write({ ...runner.stateStore.read(), wave_completed_at:new Date().toISOString(), wave_id:jobId });
      if (docCurationRequired) appendEvent({ phase:'DOC_CURATION', message:`Documentation curation required (${learningsAdded} new learning(s), ${docAudit.errors.length} audit finding(s))` });
      const completeOk = !pipelineJob.cancelled && finalVerdict.status === 'COMPLETE' && allGuardsPassed;
      let integrationResult=null;
      if(completeOk&&integrationWorktree){
        integrationResult=finalizeIntegration(cwd,integrationWorktree.branch);
        if(!integrationResult.passed){pipelineJob.errors.push(`Integration merge failed: ${integrationResult.error}`);pipelineJob.status='failed';setFsm('HALTED_ERROR',{reason:'integration_merge_failed'});}
        else {removeWorktree(cwd,integrationWorktree);}
      }
      pipelineJob.status = pipelineJob.cancelled ? 'cancelled' : completeOk && integrationResult?.passed !== false ? 'completed' : 'failed';
      pipelineJob.exitCode = pipelineJob.status === 'completed' ? 0 : 1;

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
          failed_commands_count: pipelineJob.status === 'completed' ? 0 : 1,
        },
        worker_ack: {
          ok: pipelineJob.status === 'completed',
          err: pipelineJob.status === 'completed' ? '' : `[${finalVerdict.status}] ${finalVerdict.summary}${integrationResult?.error?`; ${integrationResult.error}`:''}`,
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
          evidence: finalVerdict.evidence,
          learnings_added: learningsAdded,
          doc_curation_required: docCurationRequired,
          doc_audit: docAudit,
          integration_branch: integrationWorktree?.branch||null,
          integration_worktree: integrationResult?.passed?null:integrationWorktree?.path||null,
        },
        errors: pipelineJob.errors,
        ...(integrationWorktree?{integration_branch:integrationWorktree.branch,integration_worktree:integrationWorktree.path}:{}),
        log_path: logPath,
      };
      fs.writeFileSync(metaPath, JSON.stringify(report, null, 2), 'utf8');
      pipelineJob.persistedReport = report;
      for (const resolve of pipelineJob.waiters) resolve(report);
      pipelineJob.waiters = [];
      return report;
    } catch (err) {
      try { setFsm('HALTED_ERROR', { reason:err?.message || String(err) }); } catch {}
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
        ...(integrationWorktree?{integration_branch:integrationWorktree.branch,integration_worktree:integrationWorktree.path}:{}),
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
