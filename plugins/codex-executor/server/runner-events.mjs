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

export class RunnerEvents extends RunnerProcess {
  _handleJsonlLine(job, line, onProgress) {
    let evt;
    try {
      evt = JSON.parse(line);
    } catch {
      return;
    }

    if (evt.type === 'thread.started' && evt.thread_id) {
      job.threadId = evt.thread_id;
      this.activeThreads.set(job.threadId, job.id);
      onProgress?.(
        job.eventCount,
        `Thread ${job.threadReused ? 'resumed' : 'started'} (${evt.thread_id})`
      );
      return;
    }

    if (evt.type === 'turn.completed' && evt.usage) {
      job.usage = evt.usage;
      return;
    }

    if (evt.type === 'turn.failed') {
      job.errors.push(evt.error?.message || JSON.stringify(evt));
      return;
    }

    if (evt.type === 'error') {
      job.errors.push(evt.message || evt.error?.message || JSON.stringify(evt));
      return;
    }

    const item = evt.item;
    if (!item) return;

    const gc = job.guardConfig;
    const gs = job.guardState;

    if (evt.type === 'item.started' && item.type === 'command_execution') {
      const cmdStr = item.command || '';
      job.activeCommand = truncateText(cmdStr, 200);

      // Real-time dangerous command watchdog
      if (gc.strictGuard && !gc.allowDestructive) {
        const hitRule = checkDangerousCommand(cmdStr);
        if (hitRule) {
          this._triggerGuardKill(job, `Forbidden destructive command rule "${hitRule}"`, cmdStr);
          return;
        }
      }

      // Real-time command ceiling watchdog
      if (gc.strictGuard && job.observedCommands.length + 1 > gc.maxCommands) {
        this._triggerGuardKill(
          job,
          `Exceeded max_commands ceiling (${gc.maxCommands})`,
          cmdStr
        );
        return;
      }

      onProgress?.(job.eventCount, `Exec: ${job.activeCommand}`);
      return;
    }

    if (evt.type === 'item.completed') {
      if (item.type === 'command_execution') {
        job.activeCommand = null;
        const cmdStr = item.command || '';
        const exitCode = item.exit_code ?? null;
        const maxOut = exitCode === 0 ? 350 : 1200;
        job.observedCommands.push({
          command: truncateText(cmdStr, 400),
          exit_code: exitCode,
          output_preview: truncateText(item.aggregated_output || '', maxOut),
        });

        if (gc.strictGuard) {
          const output=String(item.aggregated_output||'');
          const action=job.loopGuard.record({command:cmdStr,exitCode,stderr:output.slice(0,200)});
          if(action.warning){gs.loopWarning='[LOOP_WARNING] Action identique répétée 2 fois dans les 12 dernières actions. Changez d’hypothèse; ne relancez pas cette commande à l’identique.';onProgress?.(job.eventCount,gs.loopWarning);}
          if(action.stop){
            gs.loopDetected=true;job.status=action.status;job.loopResult=action;job.errors.push(JSON.stringify(action));
            terminateProcessGroup(job.child?.pid,'SIGTERM');setTimeout(()=>terminateProcessGroup(job.child?.pid,'SIGKILL'),1500).unref();return;
          }
          if(typeof exitCode==='number'&&exitCode!==0){
            const signature=`${exitCode}:${output.toLowerCase().replace(/\b\d+\b/g,'<n>').replace(/\s+/g,' ').slice(0,160)}`;
            job.failureActions.push(signature);job.failureActions=job.failureActions.slice(-4);
            if(job.failureActions.length===4&&job.failureActions.every((x)=>x===signature)){
              gs.loopDetected=true;job.status='failed_loop_detected';
              job.loopResult={status:'failed_loop_detected',loop_pattern:job.failureActions,occurrences:4,last_error_excerpt:output.slice(0,200),recommended_action:'escalate_to_orchestrator'};
              job.errors.push(JSON.stringify(job.loopResult));terminateProcessGroup(job.child?.pid,'SIGTERM');
              setTimeout(()=>terminateProcessGroup(job.child?.pid,'SIGKILL'),1500).unref();return;
            }
          }else{
            job.failureActions=[];
          }
        }

        onProgress?.(
          job.eventCount,
          `Done (exit=${exitCode ?? '?'}): ${truncateText(cmdStr, 100)}`
        );
      } else if (item.type === 'file_change') {
        // File edits reset command fail-loop streak
        gs.lastFailedCmd = null;
        gs.identicalFailStreak = 0;

        const changes = Array.isArray(item.changes)
          ? item.changes
          : item.path || item.file_path
            ? [{ path: item.path || item.file_path, kind: item.kind || 'modified' }]
            : [];

        for (const ch of changes) {
          const rel = normalizeRelPath(ch.path || ch.file_path || '', job.cwd);
          const kind = ch.kind || ch.type || 'modified';
          job.observedFileEvents.push({ path: rel || 'unknown', kind });

          if (gc.killOnScopeViolation && rel) {
            const v = this._checkPathViolation(rel, gc, job.cwd);
            if (v) {
              this._triggerGuardKill(
                job,
                `Live file-scope violation on "${rel}" (${v.reason})`
              );
              return;
            }
          }
        }
      } else if (item.type === 'agent_message' && typeof item.text === 'string') {
        job.lastAgentMessage = item.text;
      }
    }
  }

  async waitForJob(jobId, waitSec = 0) {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new Error(`Unknown job_id: ${jobId}`);
    }
    if (job.done) {
      return job.persistedReport || this.buildJobReport(job);
    }
    if (!waitSec || waitSec <= 0) {
      return this.buildJobReport(job);
    }

    return await new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          job.waiters = job.waiters.filter((w) => w !== onDone);
          resolve(this.buildJobReport(job));
        }
      }, waitSec * 1000);
      timer.unref();

      const onDone = (report) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(report);
        }
      };
      job.waiters.push(onDone);
    });
  }
}
