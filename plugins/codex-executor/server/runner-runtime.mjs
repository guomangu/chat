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

import { RunnerFoundation } from './runner-foundation.mjs';

export class RunnerRuntime extends RunnerFoundation {
  resolveCodexBinary(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && this.cachedBinary && now - this.cachedBinaryAt < 60_000) {
      if (fs.existsSync(this.cachedBinary)) {
        return this.cachedBinary;
      }
    }

    const candidates = [];
    if (process.env.CODEX_BIN) {
      candidates.push(process.env.CODEX_BIN);
    }
    if (PORTABLE_PATHS.portableCodexBin) {
      candidates.push(PORTABLE_PATHS.portableCodexBin);
    }

    const pathLookup =
      process.platform === 'win32'
        ? execQuick('where.exe', ['codex'])
        : execQuick('which', ['codex']);
    if (pathLookup) {
      for (const line of pathLookup.split(/\r?\n/)) {
        if (line.trim()) candidates.push(line.trim());
      }
    }

    if (process.platform === 'win32') {
      const psCmd =
        '(Get-AppxPackage -Name "OpenAI.Codex" | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation';
      const installLoc =
        execQuick('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCmd]) ||
        execQuick('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', psCmd]);
      if (installLoc) {
        candidates.push(path.join(installLoc, 'app', 'resources', 'codex.exe'));
        candidates.push(path.join(installLoc, 'codex.exe'));
      }

      const cfgPath = path.join(os.homedir(), '.codex', 'config.toml');
      try {
        const cfg = fs.readFileSync(cfgPath, 'utf8');
        const m = cfg.match(/CODEX_CLI_PATH\s*=\s*['"]([^'"]+)['"]/);
        if (m && m[1]) candidates.push(m[1]);
      } catch {}

      if (process.env.APPDATA) {
        candidates.push(path.join(process.env.APPDATA, 'npm', 'codex.cmd'));
      }
      candidates.push(path.join(os.homedir(), '.cargo', 'bin', 'codex.exe'));
    }

    for (const candidate of candidates) {
      try {
        if (candidate && fs.existsSync(candidate)) {
          this.cachedBinary = candidate;
          this.cachedBinaryAt = now;
          return candidate;
        }
      } catch {}
    }

    throw new Error(
      'Unable to locate codex binary. Checked CODEX_BIN, portable runtime, PATH, WindowsApps OpenAI.Codex package, and ~/.codex/config.toml.'
    );
  }

  checkHealth() {
    let binary = null;
    let version = null;
    let binaryError = null;
    try {
      binary = this.resolveCodexBinary(true);
      version = execQuick(binary, ['--version']);
    } catch (err) {
      binaryError = err.message;
    }

    const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    const authExists = fs.existsSync(path.join(codexHome, 'auth.json'));
    const { catalogPath, catalog } = this._readModelCatalog();

    let defaultModelEntry = null;
    if (catalog && Array.isArray(catalog.models)) {
      const found = catalog.models.find((m) => m.slug === DEFAULT_MODEL);
      if (found) {
        defaultModelEntry = {
          slug: found.slug,
          context_window: found.context_window,
          auto_compact_token_limit: found.auto_compact_token_limit,
          supported_reasoning_levels: (found.supported_reasoning_levels || []).map((r) => r.effort),
        };
      }
    }
    if (!defaultModelEntry && KNOWN_MODEL_SPECS[DEFAULT_MODEL]) {
      defaultModelEntry = {
        slug: DEFAULT_MODEL,
        context_window: KNOWN_MODEL_SPECS[DEFAULT_MODEL].context_window,
        auto_compact_token_limit: null,
        supported_reasoning_levels: KNOWN_MODEL_SPECS[DEFAULT_MODEL].supported_reasoning_levels,
        source: 'builtin_fallback_until_first_login',
      };
    }

    const recentJobs = this.listJobs(10);
    return {
      ok: Boolean(binary && version),
      version: '1.1.0-luna',
      portable_root: PORTABLE_PATHS.portableRoot,
      codex_home: codexHome,
      auth_configured: authExists,
      codex_binary: binary,
      codex_version: version,
      binary_error: binaryError,
      defaults: {
        model: DEFAULT_MODEL,
        profile: DEFAULT_PROFILE,
        reasoning_effort: DEFAULT_REASONING_EFFORT,
        reasoning_summary: 'none',
        approval_policy: DEFAULT_APPROVAL_POLICY,
        sandbox: DEFAULT_SANDBOX,
        max_concurrency: DEFAULT_MAX_CONCURRENCY,
        session_mode: 'auto',
        lean_mode: true,
        strict_guard: true,
        allow_destructive: false,
        auto_revert_violations: true,
        max_commands: DEFAULT_MAX_COMMANDS,
        worker_timeout_sec: DEFAULT_WORKER_TIMEOUT_SEC,
        max_identical_fail_retries: Number(RUNTIME_CONFIG.CODEX_MAX_REPEAT_ACTIONS || 3),
        auto_rotate_tokens: DEFAULT_AUTO_ROTATE_TOKENS,
        lane_idle_minutes: DEFAULT_LANE_IDLE_MINUTES,
      },
      supervision: {
        env_file: PORTABLE_PATHS.envFilePath,
        dev_hours: DEFAULT_DEV_HOURS,
        dev_minutes: DEFAULT_DEV_MINUTES,
        check_interval_minutes: DEFAULT_CHECK_INTERVAL_MINUTES,
        check_interval_sec: DEFAULT_CHECK_INTERVAL_SEC,
        max_control_cycles: DEFAULT_MAX_CONTROL_CYCLES,
        worker_timeout_sec: DEFAULT_WORKER_TIMEOUT_SEC,
      },
      catalog_check: {
        catalog_path: catalogPath,
        default_model_available: Boolean(defaultModelEntry),
        model_info: defaultModelEntry,
      },
      prompt_assets: {
        worker_instructions_exists: fs.existsSync(this.workerInstructionsPath),
        worker_instructions_hash: fileHashShort(this.workerInstructionsPath),
        output_schema_exists: fs.existsSync(this.outputSchemaPath),
        output_schema_hash: fileHashShort(this.outputSchemaPath),
      },
      data_dir: this.dataDir,
      cached_lanes: this.listLanes(),
      active_jobs: recentJobs.filter((j) => j.status === 'running').length,
      stale_jobs: this.stateStore.staleJobs(Number(RUNTIME_CONFIG.NEON_JOB_LEASE_TTL_SEC || 180) * 1000),
      recent_jobs: recentJobs,
    };
  }

  listLanes(cwdFilter = null) {
    const normFilter = cwdFilter ? normalizeCwdKey(cwdFilter) : null;
    const now = Date.now();
    const out = [];
    for (const lane of this.lanes.values()) {
      if (normFilter && normalizeCwdKey(lane.cwd) !== normFilter) continue;
      const ctxWin = KNOWN_MODEL_SPECS[lane.model]?.context_window || DEFAULT_CONTEXT_WINDOW;
      out.push({
        lane_key: lane.lane_key,
        lane: lane.lane,
        cwd: lane.cwd,
        model: lane.model,
        reasoning_effort: lane.reasoning_effort,
        sandbox: lane.sandbox,
        thread_id: lane.thread_id,
        turns: lane.turns || 0,
        last_context_tokens: lane.last_context_tokens || 0,
        context_used_pct: round1((100 * (lane.last_context_tokens || 0)) / ctxWin),
        last_call_cache_hit_pct: lane.last_call_cache_hit_pct ?? null,
        idle_minutes: round1((now - (lane.last_used_at || now)) / 60_000),
        busy: this.activeLanes.has(lane.lane_key),
        last_status: lane.last_status || null,
      });
    }
    return out.sort((a, b) => a.idle_minutes - b.idle_minutes);
  }

  manageCache({ action = 'status', cwd = null, lane = null, max_idle_minutes = null }) {
    if (action === 'status') {
      return {
        action: 'status',
        auto_rotate_tokens: DEFAULT_AUTO_ROTATE_TOKENS,
        lane_idle_minutes: DEFAULT_LANE_IDLE_MINUTES,
        lanes: this.listLanes(cwd),
      };
    }

    if (action === 'reset') {
      const normCwd = cwd ? normalizeCwdKey(cwd) : null;
      let removed = 0;
      const skippedBusy = [];
      for (const [key, rec] of [...this.lanes.entries()]) {
        if (normCwd && normalizeCwdKey(rec.cwd) !== normCwd) continue;
        if (lane && rec.lane !== lane) continue;
        if (this.activeLanes.has(key)) {
          skippedBusy.push({ lane_key: key, lane: rec.lane, cwd: rec.cwd });
          continue;
        }
        this.lanes.delete(key);
        removed++;
      }
      this._saveLanes();
      return { action: 'reset', removed, skipped_busy: skippedBusy, remaining: this.lanes.size };
    }

    if (action === 'prune') {
      const idleMin = Number(max_idle_minutes) || DEFAULT_LANE_IDLE_MINUTES;
      const cutoff = Date.now() - idleMin * 60_000;
      let removed = 0;
      for (const [key, rec] of [...this.lanes.entries()]) {
        if (this.activeLanes.has(key)) continue;
        if ((rec.last_used_at || 0) < cutoff || (rec.consecutive_failures || 0) >= 2) {
          this.lanes.delete(key);
          removed++;
        }
      }
      this._saveLanes();
      const jobsPruned = this._prunePersistedJobs(DEFAULT_MAX_PERSISTED_JOBS);
      return {
        action: 'prune',
        removed,
        jobs_pruned: jobsPruned,
        remaining: this.lanes.size,
      };
    }

    throw new Error(`Unknown cache action "${action}". Allowed: status, reset, prune.`);
  }

  _getConfiguredMcpServers() {
    const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    try {
      const cfg = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
      const names = new Set();
      for (const line of cfg.split(/\r?\n/)) {
        const m = line.match(/^\s*\[mcp_servers\.["']?([A-Za-z0-9_-]+)["']?\]/);
        if (m && m[1]) names.add(m[1]);
      }
      return [...names];
    } catch {
      return [];
    }
  }
}
