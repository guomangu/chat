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

export class RunnerProcess extends RunnerScopes {
  _updateLaneAfterJob(job) {
    if (!job.threadId) return;
    // Never poison a hot lane with a guard-blocked rogue thread
    if (job.status === 'guard_blocked') return;

    let targetKey = job.trackLane ? job.laneKey : null;
    if (!targetKey) {
      for (const [k, rec] of this.lanes.entries()) {
        if (rec.thread_id === job.threadId) {
          targetKey = k;
          break;
        }
      }
    }
    if (!targetKey) return;

    const prev = this.lanes.get(targetKey);
    const sameThread = prev && prev.thread_id === job.threadId;
    const rs = job.rolloutStats;
    const ok = job.status === 'completed';
    const preserveHotOnInterrupt =
      (job.status === 'timed_out' || job.status === 'cancelled') &&
      (job.observedCommands?.length || 0) > 0;

    const nextRec = {
      lane_key: targetKey,
      lane: sameThread ? prev.lane : job.laneName,
      cwd: job.cwd,
      model: job.model,
      reasoning_effort: job.reasoningEffort,
      sandbox: job.sandbox,
      thread_id: job.threadId,
      turns: (sameThread ? prev.turns || 0 : 0) + 1,
      last_context_tokens:
        rs?.last_context_tokens ?? (sameThread ? prev.last_context_tokens || 0 : 0),
      last_call_cache_hit_pct:
        rs?.last_call_cache_hit_pct ?? (sameThread ? prev.last_call_cache_hit_pct ?? null : null),
      total_input_tokens:
        rs?.thread_total_input_tokens ??
        (sameThread ? prev.total_input_tokens || 0 : 0) + (job.usage?.input_tokens || 0),
      total_cached_tokens:
        rs?.thread_total_cached_tokens ??
        (sameThread ? prev.total_cached_tokens || 0 : 0) + (job.usage?.cached_input_tokens || 0),
      created_at: sameThread ? prev.created_at : job.startedAt,
      last_used_at: job.finishedAt || Date.now(),
      last_status: job.status,
      consecutive_failures:
        ok || preserveHotOnInterrupt
          ? 0
          : (sameThread ? prev.consecutive_failures || 0 : 0) + 1,
    };

    this.lanes.set(targetKey, nextRec);
    this._saveLanes();
  }
}
