#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { CodexRunner, DEFAULT_CONFIG, resolvePortablePaths } from './codex-runner.mjs';
import { TOOLS } from './tool-definitions.mjs';

const portablePaths = resolvePortablePaths();
const PLUGIN_ROOT = portablePaths.pluginRoot;

if (!process.env.CODEX_HOME) {
  if (process.env.PORTABLE_CODEX_HOME) {
    process.env.CODEX_HOME = process.env.PORTABLE_CODEX_HOME;
  } else if (portablePaths.portableCodexHome) {
    process.env.CODEX_HOME = portablePaths.portableCodexHome;
  }
}
if (!process.env.CODEX_BIN && portablePaths.portableCodexBin) {
  process.env.CODEX_BIN = portablePaths.portableCodexBin;
}

function resolveDataDir() {
  let chosen = null;
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith('--data-dir=')) {
      const val = arg.slice('--data-dir='.length).trim();
      if (val && !val.includes('${PLUGIN_DATA}') && !val.includes('${PLUGIN_ROOT}')) {
        chosen = path.resolve(val);
        break;
      }
    }
  }
  if (!chosen) {
    if (portablePaths.portableDataDir) {
      chosen = portablePaths.portableDataDir;
    } else if (process.env.PLUGIN_DATA && !process.env.PLUGIN_DATA.includes('${PLUGIN_DATA}')) {
      chosen = path.resolve(process.env.PLUGIN_DATA);
    } else {
      chosen = path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'codex-executor');
    }
  }
  fs.mkdirSync(chosen, { recursive: true });
  try {
    return fs.realpathSync(chosen);
  } catch {
    return chosen;
  }
}

const DATA_DIR = resolveDataDir();
fs.mkdirSync(DATA_DIR, { recursive: true });

const runner = new CodexRunner({
  pluginRoot: PLUGIN_ROOT,
  dataDir: DATA_DIR,
});


function sendMessage(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function sendResult(id, result) {
  sendMessage({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  sendMessage({ jsonrpc: '2.0', id, error });
}

function sendProgress(progressToken, progress, message) {
  if (progressToken === undefined || progressToken === null) return;
  sendMessage({
    jsonrpc: '2.0',
    method: 'notifications/progress',
    params: { progressToken, progress, message },
  });
}

function findThreadMeta(threadId) {
  for (const lane of runner.lanes.values()) {
    if (lane.thread_id === threadId) {
      return {
        cwd: lane.cwd,
        model: lane.model,
        reasoning_effort: lane.reasoning_effort,
        sandbox: lane.sandbox,
      };
    }
  }
  for (const job of runner.jobs.values()) {
    const tid = job.threadId || job.persistedReport?.thread_id;
    if (tid === threadId) {
      return {
        cwd: job.cwd || job.persistedReport?.cwd,
        model: job.model || job.persistedReport?.model,
        reasoning_effort: job.reasoningEffort || job.persistedReport?.reasoning_effort,
        sandbox: job.sandbox || job.persistedReport?.sandbox,
      };
    }
  }
  return null;
}

async function handleToolCall(params) {
  const name = params?.name;
  const args = params?.arguments || {};
  const progressToken = params?._meta?.progressToken;

  const progressCb =
    progressToken !== undefined && progressToken !== null
      ? (step, msg) => sendProgress(progressToken, step, msg)
      : undefined;

  let output;
  switch (name) {
    case 'codex_health': {
      output = runner.checkHealth();
      break;
    }
    case 'codex_cache_manage': {
      output = runner.manageCache({
        action: args.action || 'status',
        cwd: args.cwd || null,
        lane: args.lane || null,
        max_idle_minutes: args.max_idle_minutes,
      });
      break;
    }
    case 'codex_batch_exec': {
      output = await runner.runBatch(args, progressCb);
      break;
    }
    case 'codex_wave_pipeline': {
      output = await runner.runWavePipeline(args, progressCb);
      break;
    }
    case 'codex_exec': {
      output = await runner.runTask(
        {
          mode: 'exec',
          task: args.task,
          cwd: args.cwd,
          model: args.model,
          profile: args.profile,
          reasoning_effort: args.reasoning_effort,
          service_tier: args.service_tier,
          lane: args.lane,
          session_mode: args.session_mode,
          fresh_session: args.fresh_session,
          sandbox: args.sandbox,
          writable_dirs: args.writable_dirs,
          images: args.images,
          timeout_sec: args.timeout_sec,
          async: args.async,
          auto_rotate_tokens: args.auto_rotate_tokens,
          lean_mode: args.lean_mode,
          use_silent_worker_prompt: args.use_silent_worker_prompt,
          enforce_structured_output: args.enforce_structured_output,
          strict_guard: args.strict_guard,
          allow_destructive: args.allow_destructive,
          allowed_paths: args.allowed_paths,
          forbidden_paths: args.forbidden_paths,
          readonly_paths: args.readonly_paths,
          auto_revert_violations: args.auto_revert_violations,
          kill_on_scope_violation: args.kill_on_scope_violation,
          max_commands: args.max_commands,
          max_files_changed: args.max_files_changed,
        },
        progressCb
      );
      break;
    }
    case 'codex_resume': {
      const meta = findThreadMeta(args.thread_id);
      output = await runner.runTask(
        {
          mode: 'resume',
          thread_id: args.thread_id,
          task: args.instruction,
          cwd: args.cwd || meta?.cwd || process.cwd(),
          model: args.model || meta?.model,
          profile: args.profile,
          reasoning_effort:
            args.reasoning_effort || (args.profile ? undefined : meta?.reasoning_effort),
          sandbox: args.sandbox || meta?.sandbox || DEFAULT_CONFIG.sandbox,
          images: args.images,
          timeout_sec: args.timeout_sec,
          async: args.async,
          lean_mode: args.lean_mode,
          use_silent_worker_prompt: args.use_silent_worker_prompt,
          enforce_structured_output: args.enforce_structured_output,
          strict_guard: args.strict_guard,
          allow_destructive: args.allow_destructive,
          allowed_paths: args.allowed_paths,
          forbidden_paths: args.forbidden_paths,
          readonly_paths: args.readonly_paths,
          auto_revert_violations: args.auto_revert_violations,
          kill_on_scope_violation: args.kill_on_scope_violation,
          max_commands: args.max_commands,
          max_files_changed: args.max_files_changed,
        },
        progressCb
      );
      break;
    }
    case 'codex_job_status': {
      if (!args.job_id) {
        output = { jobs: runner.listJobs(args.limit || 15) };
      } else {
        const waitSec = Math.min(Math.max(Number(args.wait_sec) || 0, 0), 60);
        output = await runner.waitForJob(args.job_id, waitSec);
      }
      break;
    }
    case 'codex_job_cancel': {
      output = runner.cancelJob(args.job_id);
      break;
    }
    default:
      throw Object.assign(new Error(`Unknown tool: ${name}`), { rpcCode: -32602 });
  }

  const isErr = Boolean(
    output &&
      (output.status === 'failed' ||
        output.status === 'timed_out' ||
        output.status === 'guard_blocked' ||
        output.ok === false ||
        output.guard_audit?.passed === false)
  );

  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(output, null, 2),
      },
    ],
    isError: isErr,
  };
}

async function handleRequest(msg) {
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  try {
    switch (method) {
      case 'initialize': {
        const clientProto =
          typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2025-03-26';
        sendResult(id, {
          protocolVersion: clientProto,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: 'codex-worker',
            version: '1.1.0-luna',
          },
          instructions:
            `Guarded Codex CLI execution worker (default ${DEFAULT_CONFIG.model}, reasoning_effort=${DEFAULT_CONFIG.reasoning_effort}, max_commands=${DEFAULT_CONFIG.max_commands}, lane_idle_minutes=${DEFAULT_CONFIG.lane_idle_minutes}, dev_hours=${DEFAULT_CONFIG.supervision.dev_hours}, check_interval_minutes=${DEFAULT_CONFIG.supervision.check_interval_minutes}, max_control_cycles=${DEFAULT_CONFIG.supervision.max_control_cycles}). Provide allowed_paths/forbidden_paths on write orders, audit guard_audit and observed_evidence, reuse workspace cache lanes, and use codex_batch_exec for disjoint parallel tasks.`,
        });
        return;
      }
      case 'notifications/initialized':
      case 'notifications/cancelled':
      case 'initialized':
        return;
      case 'ping': {
        if (!isNotification) sendResult(id, {});
        return;
      }
      case 'tools/list': {
        sendResult(id, { tools: TOOLS });
        return;
      }
      case 'tools/call': {
        try {
          const result = await handleToolCall(params);
          sendResult(id, result);
        } catch (err) {
          if (err && typeof err.rpcCode === 'number') {
            sendError(id, err.rpcCode, err.message);
          } else {
            sendResult(id, {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({ error: err?.message || String(err) }, null, 2),
                },
              ],
              isError: true,
            });
          }
        }
        return;
      }
      default: {
        if (!isNotification) {
          sendError(id, -32601, `Method not found: ${method}`);
        }
      }
    }
  } catch (err) {
    if (!isNotification) {
      sendError(id, -32603, err?.message || String(err));
    }
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    sendError(null, -32700, `Parse error: ${err.message}`);
    return;
  }
  handleRequest(parsed).catch((err) => {
    process.stderr.write(`[codex-worker] unhandled error: ${err?.stack || err}\n`);
  });
});

function onExit() {
  runner.shutdown();
  process.exit(0);
}

rl.on('close', onExit);
process.on('SIGINT', onExit);
process.on('SIGTERM', onExit);
