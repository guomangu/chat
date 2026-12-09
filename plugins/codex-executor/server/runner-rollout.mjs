import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DEFAULT_CONTEXT_WINDOW } from './runner-config.mjs';
import { round1 } from './runner-utils.mjs';

export function findRolloutFile(threadId) {
  if (!threadId) return null;
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const sessionsRoot = path.join(codexHome, 'sessions');
  if (!fs.existsSync(sessionsRoot)) return null;

  const now = new Date();
  const dateDirs = [];
  for (const offsetDays of [0, -1, 1]) {
    const d = new Date(now.getTime() + offsetDays * 86_400_000);
    const yyyy = String(d.getFullYear());
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    dateDirs.push(path.join(sessionsRoot, yyyy, mm, dd));
  }

  for (const dir of dateDirs) {
    try {
      const files = fs.readdirSync(dir);
      const hit = files.find((f) => f.includes(threadId) && f.endsWith('.jsonl'));
      if (hit) return path.join(dir, hit);
    } catch {}
  }

  function walk(dir, depth) {
    if (depth > 3) return null;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isFile() && e.name.includes(threadId) && e.name.endsWith('.jsonl')) {
        return full;
      }
      if (e.isDirectory() && depth < 3) {
        const found = walk(full, depth + 1);
        if (found) return found;
      }
    }
    return null;
  }

  return walk(sessionsRoot, 0);
}

export function readRolloutCacheStats(threadId, contextWindow = DEFAULT_CONTEXT_WINDOW) {
  const rolloutPath = findRolloutFile(threadId);
  if (!rolloutPath) return null;

  try {
    const raw = fs.readFileSync(rolloutPath, 'utf8');
    const lines = raw.split(/\r?\n/);

    let lastTurnStartIdx = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].includes('"task_started"')) {
        lastTurnStartIdx = i;
        break;
      }
    }

    let lastCall = null;
    let threadTotal = null;
    let turnApiCalls = 0;
    let turnInput = 0;
    let turnCached = 0;
    let turnOutput = 0;
    let turnReasoning = 0;
    let prevSeenTotalKey = null;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.includes('"token_count"')) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (obj.type !== 'event_msg' || obj.payload?.type !== 'token_count') continue;
      const info = obj.payload?.info;
      if (!info) continue;

      const lu = info.last_token_usage;
      const tu = info.total_token_usage;
      if (tu) threadTotal = tu;
      if (!lu) continue;

      const dedupKey = tu
        ? `${tu.input_tokens}:${tu.cached_input_tokens}:${tu.output_tokens}:${tu.reasoning_output_tokens}`
        : null;
      if (dedupKey && dedupKey === prevSeenTotalKey) continue;
      prevSeenTotalKey = dedupKey;

      lastCall = lu;
      if (i >= lastTurnStartIdx) {
        turnApiCalls++;
        turnInput += Number(lu.input_tokens || 0);
        turnCached += Number(lu.cached_input_tokens || 0);
        turnOutput += Number(lu.output_tokens || 0);
        turnReasoning += Number(lu.reasoning_output_tokens || 0);
      }
    }

    if (!lastCall) return null;

    const lastIn = Number(lastCall.input_tokens || 0);
    const lastCached = Number(lastCall.cached_input_tokens || 0);
    return {
      rollout_path: rolloutPath,
      turn_api_calls: turnApiCalls,
      turn_input_tokens: turnInput,
      turn_cached_tokens: turnCached,
      turn_cache_hit_pct: turnInput > 0 ? round1((100 * turnCached) / turnInput) : 0,
      turn_output_tokens: turnOutput,
      turn_reasoning_tokens: turnReasoning,
      last_context_tokens: lastIn,
      last_call_cached_tokens: lastCached,
      last_call_cache_hit_pct: lastIn > 0 ? round1((100 * lastCached) / lastIn) : 0,
      context_window: contextWindow,
      context_used_pct: contextWindow > 0 ? round1((100 * lastIn) / contextWindow) : 0,
      thread_total_input_tokens: Number(threadTotal?.input_tokens || 0),
      thread_total_cached_tokens: Number(threadTotal?.cached_input_tokens || 0),
    };
  } catch {
    return null;
  }
}

export class CodexRunner {

