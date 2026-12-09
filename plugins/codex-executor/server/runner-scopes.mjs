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

const { "+', '.join(config_names)+" } = C;
const { "+', '.join(util_names)+" } = U;
const { "+', '.join(rollout_names)+" } = L;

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

  async _spawnAndRun(opts, onProgress) {
    const binary = this.resolveCodexBinary();
    const jobId = `cx_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const logPath = path.join(this.jobsDir, `${jobId}.jsonl`);
    const lastMessagePath = path.join(this.jobsDir, `${jobId}.last.txt`);
    const metaPath = path.join(this.jobsDir, `${jobId}.meta.json`);

    const beforeGit = captureGitState(opts.cwd);
    const beforeFs = beforeGit ? null : captureFsSnapshot(opts.cwd);

    const args = this._buildArgs({
      invokeMode: opts.invokeMode,
      threadId: opts.targetThreadId,
      cwd: opts.cwd,
      model: opts.model,
      reasoningEffort: opts.reasoningEffort,
      sandbox: opts.sandbox,
      writableDirs: opts.writableDirs,
      images: opts.images,
      lastMessagePath,
      useSilentWorkerPrompt: opts.useSilentWorkerPrompt,
      enforceStructuredOutput: opts.enforceStructuredOutput,
      outputSchemaPath: opts.outputSchemaPath,
      leanMode: opts.leanMode,
      serviceTier: opts.serviceTier,
    });

    const promptText = this._wrapPrompt(opts.task, {
      invokeMode: opts.invokeMode,
      enforceStructuredOutput: opts.enforceStructuredOutput,
      allowedPaths: opts.guardConfig.allowedPaths,
      forbiddenPaths: opts.guardConfig.forbiddenPaths,
      readonlyPaths: opts.guardConfig.readonlyPaths,
    });

    const job = {
      id: jobId,
      parentJobId: opts.parentJobId || null,
      mode: opts.invokeMode,
      laneName: opts.laneName,
      laneKey: opts.laneKey,
      threadReused: opts.threadReused,
      autoRotatedReason: opts.autoRotatedReason,
      cwd: opts.cwd,
      cwdKey: normalizeCwdKey(opts.cwd),
      model: opts.model,
      reasoningEffort: opts.reasoningEffort,
      sandbox: opts.sandbox,
      binary,
      logPath,
      lastMessagePath,
      metaPath,
      threadId: opts.targetThreadId || null,
      status: 'running',
      startedAt: Date.now(),
      lastEventAt: Date.now(),
      finishedAt: null,
      exitCode: null,
      signal: null,
      beforeGit,
      beforeFs,
      afterGit: null,
      afterFs: null,
      gitRepo: Boolean(beforeGit),
      fsSnapshotTruncated: Boolean(beforeFs?.truncated),
      finalFilesChanged: null,
      finalGitDelta: [],
      finalGitDiffStat: null,
      observedCommands: [],
      observedFileEvents: [],
      activeCommand: null,
      eventCount: 0,
      lastAgentMessage: null,
      usage: null,
      rolloutStats: null,
      errors: [],
      stderrTail: '',
      child: null,
      timeoutTimer: null,
      done: false,
      waiters: [],
      enforceStructuredOutput: opts.enforceStructuredOutput,
      trackLane: opts.requestedMode === 'exec',
      guardConfig: opts.guardConfig,
      guardState: {
        passed: true,
        blockedReason: null,
        offendingCommand: null,
        scopeViolations: [],
        autoRevertedFiles: [],
        ignoredSiblingPaths: [],
        ignoredTransientFiles: [],
        maxFilesExceeded: false,
        loopDetected: false,
        lastFailedCmd: null,
        identicalFailStreak: 0,
      },
      loopGuard: new LoopGuard({ repeatLimit:Number(RUNTIME_CONFIG.CODEX_MAX_REPEAT_ACTIONS||3) }),
      progressWatchdog: new ZeroProgressWatchdog({ maxNoProgressMs:MAX_NO_PROGRESS_MS }),
      commandSequence: 0,
      noProgressTimer: null,
      heartbeatTimer: null,
      noProgressChecks: 0,
      failureActions: [],
      lastGitDiffAt: null,
    };
    this.stateStore.heartbeat(jobId,{status:'running',lane:opts.laneName,cwd:opts.cwd,started_at:new Date().toISOString()});

    if (job.trackLane) {
      this.activeLanes.set(opts.laneKey, jobId);
    }
    if (job.threadId) {
      this.activeThreads.set(job.threadId, jobId);
    }

    const logStream = fs.createWriteStream(logPath, { flags: 'a', encoding: 'utf8' });

    const child = spawn(binary, args, {
      cwd: opts.cwd,
      env: workerEnvironment(opts),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    job.child = child;
    this.jobs.set(jobId, job);

    child.stdin.on('error', () => {});
    child.stdin.end(promptText, 'utf8');

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    let progressFingerprint=worktreeFingerprint(opts.cwd);
    rl.on('line', (line) => {
      if (!line.trim()) return;
      job.eventCount++;
      job.lastEventAt = Date.now();
      let safeLine=line;
      try {
        const evt=JSON.parse(line);
        if(evt?.type==='item.completed'&&evt.item?.type==='command_execution'){
          job.commandSequence++;
          const output=String(evt.item.aggregated_output||'');
          const archived=archiveAndSummarize(output,{cwd:opts.cwd,rootDir:PORTABLE_PATHS.portableRoot||opts.cwd,jobId,sequence:job.commandSequence,maxChars:Number(RUNTIME_CONFIG.CODEX_MAX_OUTPUT_CHARS||4000)});
          evt.item.aggregated_output=archived.output;
          if(archived.archived_path)evt.item.output_archive=archived.archived_path;
          const fingerprint=worktreeFingerprint(opts.cwd);
          if(fingerprint!==progressFingerprint){progressFingerprint=fingerprint;job.lastGitDiffAt=new Date().toISOString();this.stateStore.heartbeat(jobId,{status:'running',last_git_diff_at:job.lastGitDiffAt});}
          job.progressWatchdog.observe(fingerprint);
        }
        safeLine=JSON.stringify(redactObject(evt));
      }catch{safeLine=redactSecrets(line);}
      logStream.write(safeLine+'\n');
      this._handleJsonlLine(job,safeLine,onProgress);
    });

    child.stderr.on('data', (chunk) => {
      const s = chunk.toString('utf8');
      job.stderrTail = (job.stderrTail + s).slice(-8192);
    });

    const finalize = (status, exitCode, signal) => {
      if (job.done) return;
      job.done = true;
      job.finishedAt = Date.now();
      job.exitCode = exitCode;
      job.signal = signal || null;
      job.activeCommand = null;

      if (job.timeoutTimer) {
        clearTimeout(job.timeoutTimer);
        job.timeoutTimer = null;
      }
      if(job.noProgressTimer){clearInterval(job.noProgressTimer);job.noProgressTimer=null;}
      if(job.heartbeatTimer){clearInterval(job.heartbeatTimer);job.heartbeatTimer=null;}

      if (job.trackLane && this.activeLanes.get(job.laneKey) === jobId) {
        this.activeLanes.delete(job.laneKey);
      }
      if (job.threadId && this.activeThreads.get(job.threadId) === jobId) {
        this.activeThreads.delete(job.threadId);
      }

      if (job.status === 'running') {
        job.status = status;
      }
      this.stateStore.heartbeat(jobId,{status:job.status,finished_at:new Date().toISOString(),last_git_diff_at:job.lastGitDiffAt});

      job.afterGit = captureGitState(opts.cwd);
      job.afterFs = job.afterGit ? null : captureFsSnapshot(opts.cwd);
      if (job.afterFs?.truncated) {
        job.fsSnapshotTruncated = true;
      }

      // Run post-execution scope cage audit & auto-revert unauthorized mutations
      this._auditAndEnforcePostRunScope(job);

      try {
        if (fs.existsSync(lastMessagePath)) {
          const fileMsg = fs.readFileSync(lastMessagePath, 'utf8').trim();
          if (fileMsg) job.lastAgentMessage = fileMsg;
        }
      } catch {}

      if (job.threadId) {
        job.rolloutStats = readRolloutCacheStats(
          job.threadId,
          this._getModelContextWindow(job.model)
        );
      }

      this._updateLaneAfterJob(job);
      this._prunePersistedJobs(DEFAULT_MAX_PERSISTED_JOBS);

      try {
        logStream.end();
      } catch {}

      const report = redactObject(this.buildJobReport(job));
      try {
        fs.writeFileSync(metaPath, JSON.stringify(report, null, 2), 'utf8');
      } catch {}
      job.persistedReport = report;

      for (const resolve of job.waiters) {
        resolve(report);
      }
      job.waiters = [];
    };

    job.noProgressTimer=setInterval(()=>{
      if(job.done)return;
      const current=worktreeFingerprint(opts.cwd);
      if(current!==progressFingerprint){progressFingerprint=current;job.lastGitDiffAt=new Date().toISOString();this.stateStore.heartbeat(jobId,{status:'running',active_command:job.activeCommand,last_git_diff_at:job.lastGitDiffAt});job.progressWatchdog.observe(current);return;}
      if(job.activeCommand&&/\b(?:npm|pnpm|yarn|bun|cargo|gradle|mvn|docker|git\s+clone)\b.*\b(?:install|build|compile|download|pull)\b/i.test(job.activeCommand))return;
      job.noProgressChecks++;
      if(job.noProgressChecks%15!==0&&Date.now()-job.progressWatchdog.changedAt<MAX_NO_PROGRESS_MS)return;
      const failure=job.progressWatchdog.observe(current);
      if(failure&&Date.now()-job.progressWatchdog.changedAt>=MAX_NO_PROGRESS_MS){job.guardState.loopDetected=true;job.status='failed_no_progress';job.errors.push(JSON.stringify(failure));terminateProcessGroup(child.pid,'SIGTERM');setTimeout(()=>terminateProcessGroup(child.pid,'SIGKILL'),1500).unref();}
    },Math.max(1000,Math.min(15_000,Number(RUNTIME_CONFIG.CODEX_PROGRESS_CHECK_INTERVAL_SEC||300)*1000)));
    job.noProgressTimer.unref();
    job.heartbeatTimer=setInterval(()=>this.stateStore.heartbeat(jobId,{status:job.status,lane:job.laneName,cwd:job.cwd}),Number(RUNTIME_CONFIG.NEON_HEARTBEAT_SEC||60)*1000);
    job.heartbeatTimer.unref();

    job.timeoutTimer = setTimeout(() => {
      if (!job.done) {
        job.status = 'timed_out';
        job.errors.push(`Timed out after ${opts.timeoutSec}s; worker process tree terminated.`);
        killProcessTree(child.pid);
        finalize('timed_out', -1, 'TIMEOUT');
      }
    }, opts.timeoutSec * 1000);
    job.timeoutTimer.unref();

    child.on('error', (err) => {
      job.errors.push(`Failed to spawn Codex binary: ${err.message}`);
      finalize('failed', -1, null);
    });

    child.on('close', (code, signal) => {
      const ok = code === 0 && job.errors.length === 0;
      finalize(ok ? 'completed' : 'failed', code, signal);
    });

    if (opts.isAsync) {
      return {
        job_id: jobId,
        thread_id: job.threadId,
        lane: job.laneName,
        thread_reused: job.threadReused,
        auto_rotated_reason: job.autoRotatedReason,
        status: 'running',
        model: job.model,
        reasoning_effort: job.reasoningEffort,
        sandbox: job.sandbox,
        cwd: job.cwd,
        guard_config: {
          strict_guard: opts.guardConfig.strictGuard,
          allowed_paths: opts.guardConfig.allowedPaths,
          forbidden_paths: opts.guardConfig.forbiddenPaths,
          max_commands: opts.guardConfig.maxCommands,
        },
        log_path: logPath,
      };
    }

    return await this.waitForJob(jobId, opts.timeoutSec + 5);
  }
}
