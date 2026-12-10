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
import { captureProcessIdentity } from './process-identity.mjs';

export function pruneDeadWorkerCacheRoots(tempRoot = os.tmpdir(), now = Date.now()) {
  let names = [];
  try { names = fs.readdirSync(tempRoot); } catch { return []; }
  const removed = [];
  for (const name of names) {
    if (!name.startsWith('neon-worker-cache-')) continue;
    const candidate = path.join(tempRoot, name);
    let stat;
    try { stat = fs.lstatSync(candidate); } catch { continue; }
    if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
    let owner = null;
    try { owner = JSON.parse(fs.readFileSync(path.join(candidate, '.owner.json'), 'utf8')); } catch {}
    let alive = false;
    if (Number.isInteger(Number(owner?.pid)) && Number(owner.pid) > 0) {
      try { process.kill(Number(owner.pid), 0); alive = true; }
      catch (error) { alive = error?.code === 'EPERM'; }
    }
    const age = Math.max(0, now - stat.mtimeMs);
    if (alive || age < (owner ? 60 * 60 * 1000 : 7 * 24 * 60 * 60 * 1000)) continue;
    try { fs.rmSync(candidate, { recursive: true, force: true }); removed.push(candidate); } catch {}
  }
  return removed;
}

pruneDeadWorkerCacheRoots();
const WORKER_CACHE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'neon-worker-cache-'));
try { fs.chmodSync(WORKER_CACHE_ROOT, 0o700); } catch {}
try { fs.writeFileSync(path.join(WORKER_CACHE_ROOT, '.owner.json'), JSON.stringify({ pid: process.pid, created_at: new Date().toISOString() }), { mode: 0o600 }); } catch {}
process.once('exit', () => { try { fs.rmSync(WORKER_CACHE_ROOT, { recursive: true, force: true }); } catch {} });

const { DANGEROUS_COMMAND_RULES, checkDangerousCommand, DEFAULT_APPROVAL_POLICY, DEFAULT_AUTO_ROTATE_TOKENS, DEFAULT_CHECK_INTERVAL_MINUTES, DEFAULT_CHECK_INTERVAL_SEC, DEFAULT_CONFIG, DEFAULT_CONTEXT_WINDOW, DEFAULT_DEV_HOURS, DEFAULT_DEV_MINUTES, DEFAULT_LANE_IDLE_MINUTES, DEFAULT_MAX_COMMANDS, DEFAULT_MAX_CONCURRENCY, DEFAULT_MAX_CONTROL_CYCLES, DEFAULT_MAX_PERSISTED_JOBS, DEFAULT_MODEL, DEFAULT_PROFILE, DEFAULT_REASONING_EFFORT, DEFAULT_SANDBOX, DEFAULT_WORKER_TIMEOUT_SEC, DISABLED_BLOAT_FEATURES, EFFORT_TO_PROFILE, ENABLED_LEAN_FEATURES, IGNORED_FS_DIRS, KNOWN_MODEL_SPECS, MAX_NO_PROGRESS_MS, PORTABLE_PATHS, PROFILE_TO_EFFORT, RUNTIME_CONFIG, VALID_APPROVAL_POLICIES, VALID_EFFORTS, VALID_SANDBOXES, loadPortableDotEnv, resolvePortablePaths } = C;
const { captureFsSnapshot, captureGitState, comparePathStr, diffFsSnapshots, diffGitStates, execQuick, fileHashShort, globToRegex, isGitRepo, isTransientTempPath, killProcessTree, normalizeCwdKey, normalizeRelPath, pathMatchesAny, pathMatchesPattern, patternsOverlap, redactObject, round1, safeReadJson, sha256Short, toTomlPath, truncateText, workerEnvironment, worktreeFingerprint, writeJsonAtomic } = U;
const { findRolloutFile, readRolloutCacheStats } = L;

import { RunnerScopes } from './runner-scopes.mjs';

export class RunnerProcess extends RunnerScopes {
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
      autonomousSession: opts.autonomousSession,
      enableBrowserOS: opts.enableBrowserOS,
    });

    const promptText = this._wrapPrompt(opts.task, {
      invokeMode: opts.invokeMode,
      enforceStructuredOutput: opts.enforceStructuredOutput,
      allowedPaths: opts.guardConfig.allowedPaths,
      forbiddenPaths: opts.guardConfig.forbiddenPaths,
      readonlyPaths: opts.guardConfig.readonlyPaths,
    });
    const parentPipeline = opts.parentJobId ? this.jobs.get(String(opts.parentJobId)) : null;
    const cacheKey = crypto.createHash('sha256').update(path.resolve(parentPipeline?.cwd || opts.cwd)).digest('hex').slice(0, 16);
    const cacheDir = path.join(WORKER_CACHE_ROOT, cacheKey);
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(cacheDir, 0o700); } catch {}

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
    this.stateStore.heartbeat(jobId,{
      status:'running',
      role:opts.secretProfile==='tester'?'tester':opts.sandbox==='read-only'?'auditor':'worker',
      lane:opts.laneName,
      parent_job_id:opts.parentJobId||null,
      cwd:opts.cwd,
      started_at:new Date().toISOString(),
    });

    if (job.trackLane) {
      this.activeLanes.set(opts.laneKey, jobId);
    }
    if (job.threadId) {
      this.activeThreads.set(job.threadId, jobId);
    }

    const logStream = fs.createWriteStream(logPath, { flags: 'a', encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(logPath, 0o600); } catch {}

    const child = spawn(binary, args, {
      cwd: opts.cwd,
      env: workerEnvironment({
        ...opts,
        cacheDir,
        codexHome: C.resolveCodexHomeForProfile(
          opts.sandbox === 'read-only' ? 'neon-readonly' : opts.sandbox === 'danger-full-access' ? ':danger-full-access' : 'neon-worker',
          opts.cwd,
          {
            allowedMcpServers: opts.enableBrowserOS === true && opts.secretProfile === 'tester' ? ['browseros-neo'] : [],
            browserOrigin: opts.enableBrowserOS === true && opts.secretProfile === 'tester' ? opts.browserOrigin : null,
            browserEndpoint: opts.enableBrowserOS === true && opts.secretProfile === 'tester' ? opts.browserMcpEndpoint : null,
          },
        ),
      }),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    job.child = child;
    this.jobs.set(jobId, job);
    this.stateStore.heartbeat(jobId,{status:'running',pid:child.pid,process_group:process.platform==='win32'?null:child.pid,process_identity:captureProcessIdentity(child.pid)});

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
          const archived=archiveAndSummarize(output,{cwd:opts.cwd,rootDir:PORTABLE_PATHS.portableRoot||opts.cwd,jobId,sequence:job.commandSequence,maxChars:Number(RUNTIME_CONFIG.CODEX_MAX_OUTPUT_CHARS||4000),maxArchiveBytes:Number(RUNTIME_CONFIG.NEON_JOB_LOG_MAX_BYTES||500_000_000)});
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
      this.stateStore.heartbeat(jobId,{status:job.status,finished_at:new Date().toISOString(),last_git_diff_at:job.lastGitDiffAt,pid:null,process_group:null,process_identity:null});

      job.afterGit = captureGitState(opts.cwd);
      job.afterFs = job.afterGit ? null : captureFsSnapshot(opts.cwd);
      if (job.afterFs?.truncated) {
        job.fsSnapshotTruncated = true;
      }

      // Run post-execution scope cage audit & auto-revert unauthorized mutations
      this._auditAndEnforcePostRunScope(job);

      try {
        if (fs.existsSync(lastMessagePath)) {
          fs.chmodSync(lastMessagePath, 0o600);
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
        fs.writeFileSync(metaPath, JSON.stringify(report, null, 2), { encoding: 'utf8', mode: 0o600 });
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
      if(failure&&Date.now()-job.progressWatchdog.changedAt>=MAX_NO_PROGRESS_MS){job.guardState.loopDetected=true;job.status='failed_no_progress';job.loopResult=failure;job.errors.push(JSON.stringify(failure));terminateProcessGroup(child.pid,'SIGTERM');setTimeout(()=>terminateProcessGroup(child.pid,'SIGKILL'),1500).unref();}
    },Math.max(1000,Math.min(15_000,Number(RUNTIME_CONFIG.CODEX_PROGRESS_CHECK_INTERVAL_SEC||300)*1000)));
    job.noProgressTimer.unref();
    job.heartbeatTimer=setInterval(()=>this.stateStore.heartbeat(jobId,{status:job.status,role:opts.secretProfile==='tester'?'tester':opts.sandbox==='read-only'?'auditor':'worker',lane:job.laneName,parent_job_id:opts.parentJobId||null,cwd:job.cwd}),Number(RUNTIME_CONFIG.NEON_HEARTBEAT_SEC||60)*1000);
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
