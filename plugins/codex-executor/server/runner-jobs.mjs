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

import { RunnerEvents } from './runner-events.mjs';

export class CodexRunner extends RunnerEvents {
  async waitForJob(jobId, waitSec = 0) {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new Error(`Unknown job_id: ${jobId}`);
    }
    if (job.done) {
      return job.persistedReport || this.buildJobReport(job);
    }
    if (!waitSec || waitSec <= 0) {
      return this.buildJobReport(job);
    }

    return await new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          job.waiters = job.waiters.filter((w) => w !== onDone);
          resolve(this.buildJobReport(job));
        }
      }, waitSec * 1000);
      timer.unref();

      const onDone = (report) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(report);
        }
      };
      job.waiters.push(onDone);
    });
  }

  cancelJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new Error(`Unknown job_id: ${jobId}`);
    }
    if (job.done) {
      return {
        job_id: jobId,
        cancelled: false,
        reason: `Already finished (${job.persistedReport?.status || job.status}).`,
      };
    }
    if (job.isPipeline) {
      job.cancelled = true;
      job.status = 'cancelled';
      job.errors.push('Cancelled by Master Controller.');
      for (const childJob of this.jobs.values()) {
        if (!childJob.done && childJob.parentJobId === jobId) {
          try {
            this.cancelJob(childJob.id);
          } catch {}
        }
      }
      return {
        job_id: jobId,
        thread_id: job.threadId,
        lane: job.laneName,
        cancelled: true,
        status: 'cancelled',
      };
    }
    job.status = 'cancelled';
    job.errors.push('Cancelled by Master Controller.');
    if (job.child?.pid) {
      killProcessTree(job.child.pid);
    }
    return {
      job_id: jobId,
      thread_id: job.threadId,
      lane: job.laneName,
      cancelled: true,
      status: 'cancelled',
    };
  }

  listJobs(limit = 20) {
    const items = [];
    for (const job of this.jobs.values()) {
      const r = job.persistedReport || this.buildJobReport(job);
      items.push({
        job_id: r.job_id,
        thread_id: r.thread_id,
        lane: r.cache_metrics?.lane || 'default',
        status: r.status,
        model: r.model,
        reasoning_effort: r.reasoning_effort,
        cwd: r.cwd,
        exit_code: r.exit_code,
        duration_ms: r.duration_ms,
        guard_passed: r.guard_audit?.passed ?? true,
        cache_hit_pct: r.cache_metrics?.last_call_cache_hit_pct ?? null,
        commands: r.observed_evidence?.commands_executed?.length ?? 0,
        files_changed: r.observed_evidence?.files_changed?.length ?? 0,
      });
    }
    return items.slice(-limit).reverse();
  }

  buildJobReport(job) {
    if (job.done && job.persistedReport && !job.child) {
      return job.persistedReport;
    }

    const now = Date.now();
    const durationMs = (job.finishedAt || now) - job.startedAt;
    const idleSeconds = round1(Math.max(0, (now - (job.lastEventAt || job.startedAt)) / 1000));
    const filesChanged =
      job.finalFilesChanged ||
      (job.observedFileEvents || []).map(({ path: p, kind }) => ({ path: p, kind }));

    const failedCommandsCount = (job.observedCommands || []).filter(
      (c) => typeof c.exit_code === 'number' && c.exit_code !== 0
    ).length;

    let workerAck = null;
    let structuredOutput = null;
    if (job.lastAgentMessage) {
      try {
        const parsed = JSON.parse(job.lastAgentMessage);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.ok === 'boolean') {
          workerAck = {
            ok: Boolean(parsed.ok),
            err: typeof parsed.err === 'string' ? parsed.err : '',
          };
        } else if (parsed && typeof parsed === 'object') {
          structuredOutput = parsed;
          workerAck = {
            ok: parsed.status === 'COMPLETE',
            err: typeof parsed.summary === 'string' ? parsed.summary : '',
          };
        } else {
          workerAck = { raw: truncateText(job.lastAgentMessage, 300) };
        }
      } catch {
        workerAck = { raw: truncateText(job.lastAgentMessage, 300) };
      }
    }

    const rs = job.rolloutStats;
    const laneRec = job.laneKey ? this.lanes.get(job.laneKey) : null;
    const turnIn = rs ? rs.turn_input_tokens : job.usage?.input_tokens || 0;
    const turnCached = rs ? rs.turn_cached_tokens : job.usage?.cached_input_tokens || 0;
    const turnOut = rs ? rs.turn_output_tokens : job.usage?.output_tokens || 0;
    const turnReason = rs ? rs.turn_reasoning_tokens : job.usage?.reasoning_output_tokens || 0;

    return {
      job_id: job.id,
      thread_id: job.threadId,
      status: job.status,
      last_git_diff_at: job.lastGitDiffAt || null,
      loop_result: job.loopResult || { status: job.guardState?.loopDetected ? job.status : 'clear' },
      model: job.model,
      reasoning_effort: job.reasoningEffort,
      sandbox: job.sandbox,
      cwd: job.cwd,
      exit_code: job.exitCode,
      duration_ms: durationMs,
      events_count: job.eventCount || 0,
      idle_seconds: job.done ? 0 : idleSeconds,
      guard_audit: {
        strict_guard: Boolean(job.guardConfig?.strictGuard),
        passed: Boolean(job.guardState?.passed),
        git_repo: Boolean(job.gitRepo),
        fs_snapshot_truncated: Boolean(job.fsSnapshotTruncated),
        blocked_reason: job.guardState?.blockedReason || null,
        offending_command: job.guardState?.offendingCommand || null,
        allowed_paths: job.guardConfig?.allowedPaths || [],
        forbidden_paths: job.guardConfig?.forbiddenPaths || [],
        scope_violations: job.guardState?.scopeViolations || [],
        auto_reverted_files: job.guardState?.autoRevertedFiles || [],
        ignored_sibling_paths: job.guardState?.ignoredSiblingPaths || [],
        ignored_transient_files: job.guardState?.ignoredTransientFiles || [],
        commands_count: (job.observedCommands || []).length,
        max_commands: job.guardConfig?.maxCommands ?? DEFAULT_MAX_COMMANDS,
        loop_detected: Boolean(job.guardState?.loopDetected),
      },
      observed_evidence: {
        files_changed: filesChanged,
        git_status_delta: job.finalGitDelta || [],
        git_diff_stat: job.finalGitDiffStat || null,
        commands_executed: job.observedCommands || [],
        failed_commands_count: failedCommandsCount,
        active_command: job.activeCommand || null,
      },
      worker_ack: workerAck,
      ...(structuredOutput ? { structured_output: structuredOutput } : {}),
      cache_metrics: {
        lane: job.laneName || 'default',
        thread_reused: Boolean(job.threadReused),
        auto_rotated_reason: job.autoRotatedReason || null,
        turns_on_thread: laneRec?.turns || 1,
        turn_api_calls: rs?.turn_api_calls ?? null,
        turn_input_tokens: turnIn,
        turn_cached_tokens: turnCached,
        turn_cache_hit_pct: turnIn > 0 ? round1((100 * turnCached) / turnIn) : 0,
        last_call_cache_hit_pct: rs?.last_call_cache_hit_pct ?? null,
        last_context_tokens: rs?.last_context_tokens ?? null,
        context_used_pct: rs?.context_used_pct ?? null,
        turn_output_tokens: turnOut,
        turn_reasoning_tokens: turnReason,
      },
      errors: job.errors || [],
      stderr_tail: job.exitCode && job.exitCode !== 0 ? truncateText(job.stderrTail, 1200) : '',
      log_path: job.logPath,
    };
  }

  shutdown() {
    for (const job of this.jobs.values()) {
      if (!job.done && job.child?.pid) {
        killProcessTree(job.child.pid);
      }
    }
  }
}
