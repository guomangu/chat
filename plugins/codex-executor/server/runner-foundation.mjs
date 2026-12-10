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

export class RunnerFoundation {
  constructor({ pluginRoot, dataDir }) {
    this.pluginRoot = pluginRoot;
    let resolvedDataDir = path.resolve(dataDir);
    fs.mkdirSync(resolvedDataDir, { recursive: true, mode: 0o700 });
    try {
      resolvedDataDir = fs.realpathSync(resolvedDataDir);
    } catch {}
    this.dataDir = resolvedDataDir;
    try { fs.chmodSync(this.dataDir, 0o700); } catch {}
    const stateRoot = this.dataDir === PORTABLE_PATHS.portableDataDir && PORTABLE_PATHS.portableRoot
      ? path.join(PORTABLE_PATHS.portableRoot, '.neon')
      : path.join(this.dataDir, '.neon');
    this.stateStore = new StateStore(stateRoot, { maxJobs: RUNTIME_CONFIG.NEON_STATE_MAX_JOBS, maxEventBytes: RUNTIME_CONFIG.NEON_EVENT_LOG_MAX_BYTES });
    this.jobsDir = path.join(this.dataDir, 'jobs');
    this.lanesFile = path.join(this.dataDir, 'lanes.json');
    fs.mkdirSync(this.jobsDir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(this.jobsDir, 0o700); } catch {}

    this.workerInstructionsPath = path.join(pluginRoot, 'prompts', 'codex-worker.md');
    this.outputSchemaPath = path.join(pluginRoot, 'prompts', 'worker-output-schema.json');
    this.testerOutputSchemaPath = path.join(pluginRoot, 'prompts', 'tester-output-schema.json');

    this.jobs = new Map();
    this.lanes = new Map();
    this.activeLanes = new Map();
    this.activeThreads = new Map();
    this.cachedBinary = null;
    this.cachedBinaryAt = 0;

    this._loadLanes();
    this._loadPersistedJobs();
  }

  _loadLanes() {
    const saved = safeReadJson(this.lanesFile);
    if (saved && typeof saved === 'object') {
      for (const [key, val] of Object.entries(saved)) {
        if (val && typeof val === 'object' && val.thread_id) {
          this.lanes.set(key, val);
        }
      }
    }
  }

  _saveLanes() {
    const obj = {};
    for (const [k, v] of this.lanes.entries()) {
      obj[k] = v;
    }
    writeJsonAtomic(this.lanesFile, obj);
  }

  _loadPersistedJobs() {
    try {
      const staleJobs = new Set(this.stateStore.staleJobs(Number(RUNTIME_CONFIG.NEON_JOB_LEASE_TTL_SEC || 180) * 1000));
      const files = fs.readdirSync(this.jobsDir).filter((f) => f.endsWith('.meta.json'));
      for (const file of files) {
        const meta = safeReadJson(path.join(this.jobsDir, file));
        if (meta && meta.job_id) {
          if (meta.status === 'running') {
            meta.status = 'interrupted';
            meta.lease_expired = staleJobs.has(meta.job_id);
            this.stateStore.heartbeat(meta.job_id, { status: 'interrupted', pid: null, process_group: null, process_identity: null, interrupted_at: new Date().toISOString(), lease_expired: meta.lease_expired });
            try { fs.writeFileSync(path.join(this.jobsDir, file), `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 }); } catch {}
          }
          this.jobs.set(meta.job_id, {
            id: meta.job_id,
            persistedReport: meta,
            done: true,
          });
        }
      }
    } catch {}
  }

  _computeLaneKey({
    cwd,
    lane,
    model,
    reasoningEffort,
    sandbox,
    useSilentWorkerPrompt,
    enforceStructuredOutput,
    outputSchemaPath,
    leanMode,
    serviceTier,
  }) {
    const effectiveSchemaPath = outputSchemaPath || this.outputSchemaPath;
    const payload = {
      cwdKey: normalizeCwdKey(cwd),
      lane: String(lane || 'default').trim() || 'default',
      model,
      reasoningEffort,
      sandbox,
      promptHash: useSilentWorkerPrompt ? fileHashShort(this.workerInstructionsPath) : 'user',
      schemaHash: enforceStructuredOutput ? fileHashShort(effectiveSchemaPath) : 'none',
      leanMode: Boolean(leanMode),
      serviceTier: serviceTier || 'default',
    };
    return sha256Short(JSON.stringify(payload));
  }

  resolveEffort(params) {
    if (params.reasoning_effort) {
      const e = String(params.reasoning_effort).trim().toLowerCase();
      if (!VALID_EFFORTS.has(e)) {
        throw new Error(
          `Invalid reasoning_effort "${e}". Allowed: ${[...VALID_EFFORTS].join(', ')}`
        );
      }
      return e;
    }
    if (params.profile) {
      const p = String(params.profile).trim().toLowerCase();
      if (!PROFILE_TO_EFFORT[p]) {
        throw new Error(
          `Invalid profile "${p}". Allowed: ${Object.keys(PROFILE_TO_EFFORT).join(', ')}`
        );
      }
      return PROFILE_TO_EFFORT[p];
    }
    return VALID_EFFORTS.has(DEFAULT_REASONING_EFFORT) ? DEFAULT_REASONING_EFFORT : 'medium';
  }

  _readModelCatalog() {
    const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    const catalogCandidates = [];
    try {
      const cfg = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
      const m = cfg.match(/^\s*model_catalog_json\s*=\s*['"]([^'"]+)['"]/m);
      if (m && m[1]) catalogCandidates.push(m[1]);
    } catch {}
    catalogCandidates.push(
      path.join(codexHome, 'models_cache.json'),
      path.join(codexHome, 'cc-switch-model-catalog.json')
    );

    for (const candidate of catalogCandidates) {
      const parsed = safeReadJson(candidate);
      if (parsed && Array.isArray(parsed.models)) {
        return { catalogPath: candidate, catalog: parsed };
      }
    }
    return { catalogPath: null, catalog: null };
  }

  _getModelContextWindow(modelSlug) {
    const slug = String(modelSlug || DEFAULT_MODEL).trim();
    const { catalog } = this._readModelCatalog();
    const found = catalog?.models?.find((m) => m.slug === slug);
    if (found && Number(found.context_window) > 0) {
      return Number(found.context_window);
    }
    return KNOWN_MODEL_SPECS[slug]?.context_window || DEFAULT_CONTEXT_WINDOW;
  }

  _prunePersistedJobs(maxKeep = DEFAULT_MAX_PERSISTED_JOBS) {
    try {
      const entries = [...this.jobs.values()]
        .filter((j) => j.done)
        .map((j) => ({
          id: j.id,
          ts: j.finishedAt || j.startedAt || 0,
        }))
        .sort((a, b) => b.ts - a.ts);
      if (entries.length <= maxKeep) return 0;
      let removed = 0;
      for (const stale of entries.slice(maxKeep)) {
        this.jobs.delete(stale.id);
        for (const ext of ['.jsonl', '.last.txt', '.meta.json']) {
          try {
            fs.rmSync(path.join(this.jobsDir, `${stale.id}${ext}`), { force: true });
          } catch {}
        }
        removed++;
      }
      return removed;
    } catch {
      return 0;
    }
  }
}
