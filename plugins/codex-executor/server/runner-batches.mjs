import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import * as C from './runner-config.mjs';
import * as U from './runner-utils.mjs';
import * as L from './runner-rollout.mjs';
import { runWavePipelineImpl } from './wave-pipeline.mjs';
import { LoopGuard, ZeroProgressWatchdog } from './loop-guard.mjs';
import { archiveAndSummarize, terminateProcessGroup, redactSecrets } from './process-exec.mjs';
import { StateStore } from './state-store.mjs';

const { DANGEROUS_COMMAND_RULES, checkDangerousCommand, DEFAULT_APPROVAL_POLICY, DEFAULT_AUTO_ROTATE_TOKENS, DEFAULT_CHECK_INTERVAL_MINUTES, DEFAULT_CHECK_INTERVAL_SEC, DEFAULT_CONFIG, DEFAULT_CONTEXT_WINDOW, DEFAULT_DEV_HOURS, DEFAULT_DEV_MINUTES, DEFAULT_LANE_IDLE_MINUTES, DEFAULT_MAX_COMMANDS, DEFAULT_MAX_CONCURRENCY, DEFAULT_MAX_CONTROL_CYCLES, DEFAULT_MAX_PERSISTED_JOBS, DEFAULT_MODEL, DEFAULT_PROFILE, DEFAULT_REASONING_EFFORT, DEFAULT_SANDBOX, DEFAULT_WORKER_TIMEOUT_SEC, DISABLED_BLOAT_FEATURES, EFFORT_TO_PROFILE, ENABLED_LEAN_FEATURES, IGNORED_FS_DIRS, KNOWN_MODEL_SPECS, MAX_NO_PROGRESS_MS, PORTABLE_PATHS, PROFILE_TO_EFFORT, RUNTIME_CONFIG, VALID_APPROVAL_POLICIES, VALID_EFFORTS, VALID_SANDBOXES, loadPortableDotEnv, resolvePortablePaths } = C;
const { captureFsSnapshot, captureGitState, comparePathStr, diffFsSnapshots, diffGitStates, execQuick, fileHashShort, globToRegex, isGitRepo, isTransientTempPath, killProcessTree, normalizeCwdKey, normalizeRelPath, pathMatchesAny, pathMatchesPattern, patternsOverlap, redactObject, round1, safeReadJson, sha256Short, toTomlPath, truncateText, workerEnvironment, worktreeFingerprint, writeJsonAtomic } = U;
const { findRolloutFile, readRolloutCacheStats } = L;

import { RunnerTools } from './runner-tools.mjs';

export class RunnerBatches extends RunnerTools {
  async runBatch(params, onProgress) {
    const normalized = this.normalizeAndValidateBatch(params);
    const maxConcurrency = Math.min(
      Math.max(Number(params.max_concurrency) || DEFAULT_MAX_CONCURRENCY, 1),
      4
    );
    const batchStartedAt = Date.now();

    const results = new Array(normalized.length);
    let cursor = 0;

    const workerLoop = async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= normalized.length) break;
        const item = normalized[idx];
        // Collect disjoint allowed_paths owned by sibling parallel workers in the same cwd
        const siblingAllowedPaths = normalized
          .filter((other, oIdx) => oIdx !== idx && other.cwdKey === item.cwdKey)
          .flatMap((other) => other.allowed_paths);
        try {
          const report = await this.runTask(
            {
              mode: 'exec',
              cwd: item.cwd,
              task: item.task,
              lane: item.lane,
              model: item.model,
              profile: item.profile,
              reasoning_effort: item.reasoning_effort,
              sandbox: item.sandbox,
              timeout_sec: item.timeout_sec,
              strict_guard: item.strict_guard,
              allow_destructive: item.allow_destructive,
              allowed_paths: item.allowed_paths,
              forbidden_paths: item.forbidden_paths,
              readonly_paths: item.readonly_paths,
              sibling_allowed_paths: siblingAllowedPaths,
              auto_revert_violations: item.auto_revert_violations,
              max_commands: item.max_commands,
              max_files_changed: item.max_files_changed,
              session_mode: item.session_mode,
              service_tier: item.service_tier,
              parent_job_id: params.parent_job_id || null,
              async: false,
            },
            onProgress
              ? (step, msg) => onProgress(step, `[${item.id}] ${msg}`)
              : undefined
          );
          results[idx] = { id: item.id, lane: item.lane, report };
        } catch (err) {
          results[idx] = {
            id: item.id,
            lane: item.lane,
            report: { status: 'failed', errors: [err?.message || String(err)] },
          };
        }
      }
    };

    const workers = [];
    const poolSize = Math.min(maxConcurrency, normalized.length);
    for (let i = 0; i < poolSize; i++) {
      workers.push(workerLoop());
    }
    await Promise.all(workers);

    let completed = 0;
    let failed = 0;
    let guardBlocked = 0;
    let allGuardsPassed = true;
    let totalFilesChanged = 0;

    for (const r of results) {
      const st = r.report?.status;
      if (st === 'completed') completed++;
      else if (st === 'guard_blocked') guardBlocked++;
      else failed++;
      if (r.report?.guard_audit && !r.report.guard_audit.passed) {
        allGuardsPassed = false;
      }
      totalFilesChanged += r.report?.observed_evidence?.files_changed?.length || 0;
    }

    return {
      status: failed === 0 && guardBlocked === 0 && allGuardsPassed ? 'completed' : 'failed',
      summary: {
        total: results.length,
        completed,
        failed,
        guard_blocked: guardBlocked,
        all_guards_passed: allGuardsPassed,
        total_files_changed: totalFilesChanged,
        total_duration_ms: Date.now() - batchStartedAt,
        max_concurrency: poolSize,
      },
      results,
    };
  }

  async runTask(params, onProgress) {
    const requestedMode = params.mode === 'resume' ? 'resume' : 'exec';
    const cwd = path.resolve(params.cwd || process.cwd());
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
      throw new Error(`Working directory does not exist or is not a directory: ${cwd}`);
    }
    const activeSession = this.stateStore?.read?.();
    const autonomousSession = ['running','draining'].includes(activeSession?.session_status);
    if (autonomousSession && params.writable_dirs && (!Array.isArray(params.writable_dirs) || params.writable_dirs.some(Boolean))) {
      throw new Error('Autonomous jobs cannot add writable directories outside their isolated worktree.');
    }
    const parentJob = params.parent_job_id ? this.jobs.get(String(params.parent_job_id)) : null;
    if (activeSession?.session_project && ['complete','blocked'].includes(activeSession.session_status)) {
      throw new Error('The autonomous session is terminal. Start a new bounded session explicitly before launching jobs.');
    }
    if (activeSession?.session_status === 'draining' && (!parentJob?.isPipeline || parentJob.status !== 'running' || String(params.lane || '') !== parentJob.testerLane)) {
      throw new Error('The autonomous session is draining; only its active pipeline tester may run a final verification job.');
    }
    if (autonomousSession && activeSession.session_project) {
      let sessionRoot = path.resolve(activeSession.session_project);
      try { sessionRoot = fs.realpathSync(sessionRoot); } catch {}
      if (params.parent_job_id) {
        let parentRoot = path.resolve(parentJob?.cwd || '');
        try { parentRoot = fs.realpathSync(parentRoot); } catch {}
        if (!parentJob?.isPipeline || parentJob.status !== 'running' || parentRoot !== sessionRoot) {
          throw new Error('Autonomous child jobs require a live parent pipeline scoped to the selected project.');
        }
      } else {
        let taskRoot = path.resolve(cwd);
        try { taskRoot = fs.realpathSync(taskRoot); } catch {}
        if (taskRoot !== sessionRoot) throw new Error(`Active autonomous session is scoped to ${sessionRoot}; refusing standalone job for ${taskRoot}.`);
        if (String(params.sandbox || DEFAULT_SANDBOX) !== 'read-only') {
          throw new Error('Write-capable autonomous jobs must be children of the active wave pipeline.');
        }
      }
    }

    const model = String(params.model || DEFAULT_MODEL).trim();
    const reasoningEffort = this.resolveEffort(params);
    const sandbox = String(params.sandbox || DEFAULT_SANDBOX).trim();
    if (!VALID_SANDBOXES.has(sandbox)) {
      throw new Error(
        `Invalid sandbox "${sandbox}". Allowed: ${[...VALID_SANDBOXES].join(', ')}`
      );
    }
    if (autonomousSession && sandbox === 'danger-full-access') {
      throw new Error('danger-full-access is disabled inside an autonomous session.');
    }

    const timeoutSec = Math.min(
      Math.max(Number(params.timeout_sec) || DEFAULT_WORKER_TIMEOUT_SEC, 15),
      1500
    );
    const useSilentWorkerPrompt = params.use_silent_worker_prompt !== false;
    const enforceStructuredOutput = params.enforce_structured_output !== false;
    const outputSchemaPath = params.output_schema_path
      ? path.resolve(params.output_schema_path)
      : this.outputSchemaPath;
    const leanMode = autonomousSession ? true : params.lean_mode !== false;
    const strictGuard = autonomousSession ? true : params.strict_guard !== false;
    const allowDestructive = Boolean(params.allow_destructive);
    const allowedPaths = Array.isArray(params.allowed_paths)
      ? params.allowed_paths.map((p) => normalizeRelPath(p, cwd)).filter(Boolean)
      : [];
    if (autonomousSession && allowedPaths.some((p) => ['.', '*', '**'].includes(p))) {
      throw new Error('Autonomous jobs cannot use a project-wide allowed_paths pattern.');
    }
    const forbiddenPaths = Array.isArray(params.forbidden_paths)
      ? params.forbidden_paths.map((p) => normalizeRelPath(p, cwd)).filter(Boolean)
      : [];
    const readonlyPaths = [...new Set([
      '.env', '**/.env', '**/.env.local', '**/.env.development', '**/.env.production',
      '**/.secrets/**', '**/credentials.json',
      ...(Array.isArray(params.readonly_paths) ? params.readonly_paths.map((p) => normalizeRelPath(p, cwd)).filter(Boolean) : []),
    ])];
    if (sandbox !== 'read-only' && allowedPaths.length === 0) {
      throw new Error('Write-capable jobs must declare a non-empty allowed_paths whitelist.');
    }
    const siblingAllowedPaths = Array.isArray(params.sibling_allowed_paths)
      ? params.sibling_allowed_paths.map((p) => normalizeRelPath(p, cwd)).filter(Boolean)
      : [];
    const hasScopeRules = allowedPaths.length > 0 || forbiddenPaths.length > 0 || readonlyPaths.length > 0;
    const autoRevertViolations =
      params.auto_revert_violations !== undefined
        ? Boolean(params.auto_revert_violations)
        : hasScopeRules;
    const killOnScopeViolation =
      params.kill_on_scope_violation !== undefined
        ? Boolean(params.kill_on_scope_violation)
        : strictGuard && hasScopeRules;
    const maxCommands = Math.min(
      120,
      Math.max(1, Number(params.max_commands) || DEFAULT_MAX_COMMANDS)
    );
    const maxFilesChanged =
      params.max_files_changed !== undefined && params.max_files_changed !== null
        ? Math.max(1, Number(params.max_files_changed))
        : null;
    const serviceTier = params.service_tier ? String(params.service_tier).trim() : null;

    const isAsync = Boolean(params.async);
    const laneName = String(params.lane || 'default').trim() || 'default';
    const sessionMode = autonomousSession
      ? 'fresh'
      : params.fresh_session
        ? 'fresh'
        : String(params.session_mode || 'auto').trim().toLowerCase();
    const autoRotateTokens = Math.max(
      32_000,
      Number(params.auto_rotate_tokens) || DEFAULT_AUTO_ROTATE_TOKENS
    );

    const laneKey = this._computeLaneKey({
      cwd,
      lane: laneName,
      model,
      reasoningEffort,
      sandbox,
      useSilentWorkerPrompt,
      enforceStructuredOutput,
      outputSchemaPath,
      leanMode,
      serviceTier,
    });

    let invokeMode = requestedMode;
    let targetThreadId = params.thread_id || null;
    let threadReused = false;
    let autoRotatedReason = null;

    if (requestedMode === 'resume') {
      if (!targetThreadId) {
        throw new Error('thread_id is required for codex_resume.');
      }
      threadReused = true;
    } else {
      if (this.activeLanes.has(laneKey)) {
        const busyId = this.activeLanes.get(laneKey);
        throw new Error(
          `Cache lane "${laneName}" for ${cwd} is busy with running job ${busyId}. Poll with codex_job_status(job_id="${busyId}") or pass a distinct lane (e.g. lane="worker-2") for parallel execution.`
        );
      }

      const existingLane = this.lanes.get(laneKey);
      if (sessionMode === 'auto' && existingLane?.thread_id) {
        const idleMs = Date.now() - (existingLane.last_used_at || 0);
        const maxIdleMs = DEFAULT_LANE_IDLE_MINUTES * 60_000;
        if ((existingLane.consecutive_failures || 0) >= 2) {
          autoRotatedReason = 'error_recovery';
        } else if ((existingLane.last_context_tokens || 0) >= autoRotateTokens) {
          autoRotatedReason = `context_limit(${existingLane.last_context_tokens}>=${autoRotateTokens})`;
        } else if (idleMs > maxIdleMs) {
          autoRotatedReason = `idle_expired(${Math.round(idleMs / 60_000)}m>${DEFAULT_LANE_IDLE_MINUTES}m)`;
        } else {
          invokeMode = 'resume';
          targetThreadId = existingLane.thread_id;
          threadReused = true;
        }
      } else if (sessionMode === 'fresh' && existingLane?.thread_id) {
        autoRotatedReason = 'explicit_fresh';
      }
    }

    if (targetThreadId && this.activeThreads.has(targetThreadId)) {
      const busyId = this.activeThreads.get(targetThreadId);
      throw new Error(
        `Thread ${targetThreadId} is already busy with running job ${busyId}. Wait for completion before resuming.`
      );
    }

    const spawnOpts = {
      requestedMode,
      invokeMode,
      targetThreadId,
      threadReused,
      autoRotatedReason,
      laneName,
      laneKey,
      cwd,
      model,
      reasoningEffort,
      sandbox,
      writableDirs: params.writable_dirs,
      images: params.images,
      task: params.task,
      timeoutSec,
      isAsync,
      parentJobId: params.parent_job_id || null,
      useSilentWorkerPrompt,
      enforceStructuredOutput,
      outputSchemaPath,
      leanMode,
      serviceTier,
      autonomousSession,
      secretProfile: params.secret_profile || null,
      enableBrowserOS: params.enableBrowserOS === true,
      browserOrigin: params.browser_origin || null,
      browserMcpEndpoint: params.browser_mcp_endpoint || null,
      containerBackend: params.container_backend || null,
      containerBackendBin: params.container_backend_bin || null,
      guardConfig: {
        strictGuard,
        allowDestructive,
        allowedPaths,
        forbiddenPaths,
        readonlyPaths,
        siblingAllowedPaths,
        autoRevertViolations,
        killOnScopeViolation,
        maxCommands,
        maxFilesChanged,
      },
    };

    const report = await this._spawnAndRun(spawnOpts, onProgress);

    // Transparent recovery if a persisted auto-reused thread no longer exists on disk
    if (
      !isAsync &&
      requestedMode === 'exec' &&
      threadReused &&
      report.status === 'failed' &&
      report.observed_evidence?.commands_executed?.length === 0 &&
      /not found|no recorded session|invalid thread|corrupt|rollout/i.test(
        `${report.errors.join(' ')} ${report.stderr_tail || ''}`
      )
    ) {
      this.lanes.delete(laneKey);
      this._saveLanes();
      return await this._spawnAndRun(
        {
          ...spawnOpts,
          invokeMode: 'exec',
          targetThreadId: null,
          threadReused: false,
          autoRotatedReason: 'stale_thread_recovered',
        },
        onProgress
      );
    }

    return report;
  }

  _triggerGuardKill(job, reason, offendingCommand = null) {
    if (job.done || job.guardState.blockedReason) return;
    job.guardState.blockedReason = reason;
    job.guardState.offendingCommand = offendingCommand
      ? truncateText(offendingCommand, 300)
      : null;
    job.status = 'guard_blocked';
    job.errors.push(`GUARD BLOCKED: ${reason}`);
    if (job.child?.pid) {
      killProcessTree(job.child.pid);
    }
  }
}
