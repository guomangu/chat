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

import { RunnerBatches } from './runner-batches.mjs';

export class RunnerScopes extends RunnerBatches {
  _checkPathViolation(relPath, guardConfig, cwd) {
    const norm = normalizeRelPath(relPath, cwd);
    if (!norm) return null;
    if (norm.startsWith('..')) {
      return { path: norm, reason: 'outside_workspace_root' };
    }
    if (guardConfig.readonlyPaths?.length && pathMatchesAny(norm, guardConfig.readonlyPaths, cwd)) {
      return { path: norm, reason: 'matches_readonly_paths' };
    }
    if (guardConfig.forbiddenPaths.length > 0 && pathMatchesAny(norm, guardConfig.forbiddenPaths, cwd)) {
      return { path: norm, reason: 'matches_forbidden_paths' };
    }
    if (guardConfig.allowedPaths.length > 0 && !pathMatchesAny(norm, guardConfig.allowedPaths, cwd)) {
      return { path: norm, reason: 'outside_allowed_paths' };
    }
    return null;
  }

  _collectOverlappingSiblingPaths(job) {
    const patterns = new Set(job.guardConfig?.siblingAllowedPaths || []);
    const myStart = job.startedAt || 0;
    const myEnd = job.finishedAt || Date.now();
    const myCwdKey = job.cwdKey || normalizeCwdKey(job.cwd);

    for (const other of this.jobs.values()) {
      if (other.id === job.id) continue;
      const otherCwd = other.cwd || other.persistedReport?.cwd;
      if (!otherCwd || normalizeCwdKey(otherCwd) !== myCwdKey) continue;

      const otherStart = other.startedAt ?? 0;
      const otherEnd = other.done ? (other.finishedAt ?? 0) : Date.now();
      if (!otherStart || !otherEnd) continue;

      // Include any job overlapping in time (with 1.5s slack for filesystem mtime skew)
      if (otherStart <= myEnd + 1500 && otherEnd + 1500 >= myStart) {
        const otherAllowed =
          other.guardConfig?.allowedPaths ||
          other.persistedReport?.guard_audit?.allowed_paths ||
          [];
        for (const p of otherAllowed) {
          if (p) patterns.add(p);
        }
        for (const ev of other.observedFileEvents || []) {
          const rel = normalizeRelPath(ev.path, job.cwd);
          if (rel) patterns.add(rel);
        }
      }
    }

    return [...patterns];
  }

  _auditAndEnforcePostRunScope(job) {
    const gc = job.guardConfig;
    const gs = job.guardState;

    // Collect all observed file mutations from git/fs snapshot + JSONL file_change events
    const changedEntries = new Map();
    for (const ev of job.observedFileEvents || []) {
      const rel = normalizeRelPath(ev.path, job.cwd);
      if (rel) changedEntries.set(rel, { path: rel, kind: ev.kind, source: 'event' });
    }

    let gitDelta = [];
    let gitDiffStat = null;
    if (job.afterGit) {
      const g = diffGitStates(job.beforeGit, job.afterGit, job.cwd);
      gitDelta = g.delta;
      gitDiffStat = g.diffStat;
      for (const entry of gitDelta) {
        const code = entry.slice(0, 2).trim();
        const p = normalizeRelPath(entry.replace(/^[A-Z? ]+\s+/, '').trim(), job.cwd);
        if (p) {
          changedEntries.set(p, {
            path: p,
            kind: code === '??' ? 'created' : code || 'changed',
            source: 'git',
            gitCode: code,
          });
        }
      }
    } else if (job.beforeFs && job.afterFs) {
      for (const ch of diffFsSnapshots(job.beforeFs, job.afterFs)) {
        const rel = normalizeRelPath(ch.path, job.cwd);
        if (rel) {
          changedEntries.set(rel, { path: rel, kind: ch.kind, source: 'fs' });
        }
      }
    }

    const violations = [];
    const autoReverted = [];
    const ignoredSiblingPaths = [];
    const ignoredTransientFiles = [];
    const ownEventPaths = new Set(
      (job.observedFileEvents || []).map((ev) => comparePathStr(normalizeRelPath(ev.path, job.cwd)))
    );
    const effectiveSiblingPaths = this._collectOverlappingSiblingPaths(job);

    for (const [key, item] of [...changedEntries.entries()]) {
      const isOwnEvent = ownEventPaths.has(comparePathStr(item.path));
      const inOwnAllowed =
        gc.allowedPaths.length > 0 && pathMatchesAny(item.path, gc.allowedPaths, job.cwd);

      // Ignore OS/Office/runtime transient lock & temp files unless explicitly allowed
      if (!isOwnEvent && !inOwnAllowed && isTransientTempPath(item.path)) {
        changedEntries.delete(key);
        ignoredTransientFiles.push(item.path);
        continue;
      }

      // Ignore concurrent git/fs deltas owned by an overlapping sibling lane (batch or async exec)
      if (
        item.source !== 'event' &&
        !isOwnEvent &&
        !inOwnAllowed &&
        effectiveSiblingPaths.length > 0 &&
        pathMatchesAny(item.path, effectiveSiblingPaths, job.cwd)
      ) {
        changedEntries.delete(key);
        ignoredSiblingPaths.push(item.path);
        continue;
      }

      const v = this._checkPathViolation(item.path, gc, job.cwd);
      if (!v) continue;
      violations.push({ path: item.path, kind: item.kind, reason: v.reason });

      if (gc.autoRevertViolations) {
        const abs = path.resolve(job.cwd, item.path);
        const insideWorkspace = !path.relative(job.cwd, abs).startsWith('..');
        if (!insideWorkspace) continue;

        if (job.afterGit) {
          const wasDirtyBefore = job.beforeGit?.statusMap?.has(item.path);
          if (!wasDirtyBefore) {
            if (item.gitCode === '??' || item.kind === 'created') {
              try {
                fs.rmSync(abs, { recursive: true, force: true });
                autoReverted.push({ path: item.path, action: 'deleted_untracked' });
              } catch {}
            } else {
              const res = execQuick('git', ['checkout', '--', item.path], { cwd: job.cwd });
              if (res !== null) {
                autoReverted.push({ path: item.path, action: 'git_checkout_restored' });
              }
            }
          }
        } else if (item.kind === 'created') {
          try {
            fs.rmSync(abs, { recursive: true, force: true });
            autoReverted.push({ path: item.path, action: 'deleted_created' });
          } catch {}
        }
      }
    }

    // Re-capture post-revert git/fs state if we reverted anything so observed_evidence reflects true final disk state
    if (autoReverted.length > 0) {
      if (job.afterGit) {
        job.afterGit = captureGitState(job.cwd);
        const g = diffGitStates(job.beforeGit, job.afterGit, job.cwd);
        gitDelta = g.delta;
        gitDiffStat = g.diffStat;
      } else if (job.beforeFs) {
        job.afterFs = captureFsSnapshot(job.cwd);
      }
      for (const rev of autoReverted) {
        changedEntries.delete(rev.path);
      }
    }

    let maxFilesExceeded = false;
    if (gc.maxFilesChanged && changedEntries.size > gc.maxFilesChanged) {
      maxFilesExceeded = true;
      violations.push({
        path: '*',
        kind: 'count',
        reason: `max_files_changed_exceeded(${changedEntries.size}>${gc.maxFilesChanged})`,
      });
    }

    gs.scopeViolations = violations;
    gs.autoRevertedFiles = autoReverted;
    gs.ignoredSiblingPaths = ignoredSiblingPaths;
    gs.ignoredTransientFiles = ignoredTransientFiles;
    gs.maxFilesExceeded = maxFilesExceeded;
    gs.passed =
      !gs.blockedReason && !gs.loopDetected && violations.length === 0 && !maxFilesExceeded;

    if (!gs.passed && job.status === 'completed') {
      job.status = 'guard_blocked';
      if (!gs.blockedReason && violations.length > 0) {
        gs.blockedReason = `Scope violation on ${violations.length} path(s): ${violations
          .map((v) => `${v.path} (${v.reason})`)
          .join(', ')}`;
        job.errors.push(`GUARD BLOCKED: ${gs.blockedReason}`);
      }
    }

    job.finalFilesChanged = [...changedEntries.values()].map(({ path: p, kind }) => ({
      path: p,
      kind,
    }));
    job.finalGitDelta = gitDelta;
    job.finalGitDiffStat = gitDiffStat;
  }
}
