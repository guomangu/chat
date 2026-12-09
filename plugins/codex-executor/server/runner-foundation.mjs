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

export class RunnerFoundation {
  constructor({ pluginRoot, dataDir }) {
    this.pluginRoot = pluginRoot;
    let resolvedDataDir = path.resolve(dataDir);
    fs.mkdirSync(resolvedDataDir, { recursive: true });
    try {
      resolvedDataDir = fs.realpathSync(resolvedDataDir);
    } catch {}
    this.dataDir = resolvedDataDir;
    const stateRoot = this.dataDir === PORTABLE_PATHS.portableDataDir && PORTABLE_PATHS.portableRoot
      ? path.join(PORTABLE_PATHS.portableRoot, '.neon')
      : path.join(this.dataDir, '.neon');
    this.stateStore = new StateStore(stateRoot);
    this.jobsDir = path.join(this.dataDir, 'jobs');
    this.lanesFile = path.join(this.dataDir, 'lanes.json');
    fs.mkdirSync(this.jobsDir, { recursive: true });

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
      const files = fs.readdirSync(this.jobsDir).filter((f) => f.endsWith('.meta.json'));
      for (const file of files) {
        const meta = safeReadJson(path.join(this.jobsDir, file));
        if (meta && meta.job_id) {
          if (meta.status === 'running') {
            meta.status = 'interrupted';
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
