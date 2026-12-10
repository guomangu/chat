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

import { RunnerRuntime } from './runner-runtime.mjs';

export class RunnerTools extends RunnerRuntime {
  _buildArgs({
    invokeMode,
    threadId,
    cwd,
    model,
    reasoningEffort,
    sandbox,
    writableDirs,
    images,
    lastMessagePath,
    useSilentWorkerPrompt,
    enforceStructuredOutput,
    outputSchemaPath,
    leanMode,
    serviceTier,
  }) {
    const args = invokeMode === 'resume' ? ['exec', 'resume'] : ['exec'];

    // Keep ALL model/sandbox/feature/instruction flags 100% IDENTICAL between exec & exec resume
    args.push('-m', model);
    args.push('-c', `model_reasoning_effort="${reasoningEffort}"`);
    args.push('-c', 'model_reasoning_summary="none"');
    args.push('-c', 'hide_agent_reasoning=true');
    args.push('-c', 'suppress_unstable_features_warning=true');
    args.push('-c', 'notify=[]');
    args.push('-c', `approval_policy="${DEFAULT_APPROVAL_POLICY}"`);
    const permissionProfile = sandbox === 'read-only'
      ? 'neon-readonly'
      : sandbox === 'danger-full-access' ? ':danger-full-access' : 'neon-worker';
    if (permissionProfile !== ':danger-full-access') {
      const codexHome = process.env.CODEX_HOME || '';
      const configPath = codexHome ? path.join(codexHome, 'config.toml') : '';
      let configText = '';
      try { configText = fs.readFileSync(configPath, 'utf8'); } catch {}
      if (!configText || /^\s*sandbox_mode\s*=/m.test(configText) || /^\s*\[sandbox_workspace_write(?:\.|\])/m.test(configText)) {
        throw new Error('Codex permission profile configuration is missing or overridden by legacy sandbox settings. Run ./install.sh --sync-config.');
      }
      if (!new RegExp(`^\\s*\\[permissions\\.${permissionProfile}\\]`, 'm').test(configText)) {
        throw new Error(`Codex permission profile ${permissionProfile} is missing from ${configPath}. Run ./install.sh --sync-config.`);
      }
      if (permissionProfile === 'neon-worker' && (!/^\s*network_proxy\s*=\s*true\s*$/m.test(configText) || /^\s*network_proxy\s*=\s*false\s*$/m.test(configText))) {
        throw new Error('Neon worker network policy requires the Codex network proxy. Run ./install.sh --sync-config.');
      }
    }
    args.push('-c', `default_permissions="${permissionProfile}"`);

    if (serviceTier) {
      args.push('-c', `service_tier="${serviceTier}"`);
    }

    if (leanMode) {
      for (const srv of this._getConfiguredMcpServers()) {
        if (srv === 'browseros-neo' && sandbox === 'danger-full-access') continue;
        args.push('-c', `mcp_servers.${srv}.enabled=false`);
      }
      for (const feat of DISABLED_BLOAT_FEATURES) {
        args.push('--disable', feat);
      }
      for (const feat of ENABLED_LEAN_FEATURES) {
        args.push('--enable', feat);
      }
    }

    if (useSilentWorkerPrompt && fs.existsSync(this.workerInstructionsPath)) {
      args.push('-c', `model_instructions_file="${toTomlPath(this.workerInstructionsPath)}"`);
    }

    if (invokeMode === 'exec') {
      args.push('-C', cwd);
      for (const dir of writableDirs || []) {
        if (dir) args.push('--add-dir', path.resolve(dir));
      }
    }

    args.push('--skip-git-repo-check');
    args.push('--json');
    args.push('-o', lastMessagePath);

    const effectiveSchemaPath = outputSchemaPath || this.outputSchemaPath;
    if (enforceStructuredOutput && fs.existsSync(effectiveSchemaPath)) {
      args.push('--output-schema', effectiveSchemaPath);
    }

    for (const img of images || []) {
      if (img) args.push('-i', path.resolve(img));
    }

    if (invokeMode === 'resume') {
      args.push(threadId);
    }
    args.push('-');
    return args;
  }

  _wrapPrompt(task, { invokeMode, enforceStructuredOutput, allowedPaths, forbiddenPaths, readonlyPaths }) {
    const lines = [invokeMode === 'resume' ? '[NEXT]' : '[WORK]'];
    if (allowedPaths?.length) {
      lines.push(`ALLOWED_PATHS (STRICT WHITELIST — TOUCH NOTHING ELSE): ${allowedPaths.join(', ')}`);
    }
    if (forbiddenPaths?.length) {
      lines.push(`FORBIDDEN_PATHS (DO NOT TOUCH): ${forbiddenPaths.join(', ')}`);
    }
    if (readonlyPaths?.length) lines.push(`READONLY_PATHS (NO WRITES): ${readonlyPaths.join(', ')}`);
    lines.push(String(task).trim());
    lines.push(
      enforceStructuredOutput
        ? 'Execute directly without commentary. Obey path boundaries strictly. Final output: schema JSON only.'
        : 'Execute directly without commentary. Obey path boundaries strictly. Output ONLY OK or ERR:<reason>.'
    );
    return lines.join('\n') + '\n';
  }

  normalizeAndValidateBatch(params) {
    const tasks = params?.tasks;
    if (!Array.isArray(tasks) || tasks.length === 0) {
      throw new Error('tasks must be a non-empty array.');
    }
    if (tasks.length > 6) {
      throw new Error('Batch size capped at 6 tasks per call to protect workspace stability.');
    }

    const defaultCwd = params.cwd ? path.resolve(params.cwd) : null;
    const normalized = tasks.map((t, idx) => {
      const cwd = path.resolve(t.cwd || defaultCwd || process.cwd());
      const allowedPaths = Array.isArray(t.allowed_paths) ? t.allowed_paths.filter(Boolean) : [];
      const forbiddenPaths = Array.isArray(t.forbidden_paths)
        ? t.forbidden_paths.filter(Boolean)
        : [];
      const readonlyPaths = Array.isArray(t.readonly_paths) ? t.readonly_paths.filter(Boolean) : [];
      return {
        id: String(t.id || `task_${idx + 1}`),
        lane: String(t.lane || `batch-${idx + 1}`),
        cwd,
        cwdKey: normalizeCwdKey(cwd),
        task: t.task,
        allowed_paths: allowedPaths,
        forbidden_paths: forbiddenPaths,
        readonly_paths: readonlyPaths,
        profile: t.profile || params.profile,
        reasoning_effort: t.reasoning_effort || params.reasoning_effort,
        model: t.model || params.model,
        sandbox: t.sandbox || params.sandbox || DEFAULT_SANDBOX,
        timeout_sec: t.timeout_sec || params.timeout_sec || DEFAULT_WORKER_TIMEOUT_SEC,
        strict_guard: t.strict_guard ?? params.strict_guard ?? true,
        allow_destructive: t.allow_destructive ?? params.allow_destructive ?? false,
        auto_revert_violations: t.auto_revert_violations ?? params.auto_revert_violations,
        max_commands: t.max_commands || params.max_commands,
        max_files_changed: t.max_files_changed || params.max_files_changed,
        session_mode: t.session_mode || params.session_mode || 'auto',
        service_tier: t.service_tier || params.service_tier,
      };
    });

    // Enforce disjoint lane names & disjoint allowed_paths for tasks sharing the same cwd
    for (let i = 0; i < normalized.length; i++) {
      for (let j = i + 1; j < normalized.length; j++) {
        const a = normalized[i];
        const b = normalized[j];
        if (a.cwdKey !== b.cwdKey) continue;
        if (a.lane === b.lane) {
          throw new Error(
            `Batch conflict: tasks "${a.id}" and "${b.id}" share cwd and lane "${a.lane}". Assign distinct lane names.`
          );
        }
        if (a.sandbox !== 'read-only' && b.sandbox !== 'read-only') {
          if (a.allowed_paths.length === 0 || b.allowed_paths.length === 0) {
            throw new Error(
              `Batch safety block: parallel write tasks "${a.id}" and "${b.id}" in the same cwd MUST each declare disjoint allowed_paths.`
            );
          }
          for (const pa of a.allowed_paths) {
            for (const pb of b.allowed_paths) {
              if (patternsOverlap(pa, pb, a.cwd)) {
                throw new Error(
                  `Batch scope overlap between "${a.id}" (${pa}) and "${b.id}" (${pb}). Parallel write lanes must have strictly disjoint allowed_paths.`
                );
              }
            }
          }
        }
      }
    }

    return normalized;
  }

  async runWavePipeline(params, onProgress) {
    return runWavePipelineImpl(this, params, onProgress);
  }
}
