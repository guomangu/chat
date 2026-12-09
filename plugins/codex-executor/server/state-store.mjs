import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets } from './process-exec.mjs';

function sanitize(value){
  if(typeof value==='string')return redactSecrets(value);
  if(Array.isArray(value))return value.map(sanitize);
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([key,item])=>[key,/(?:password|secret|email|(?:^|_)token$|api_key|(?:^|_)key$)/i.test(key)?'[REDACTED]':sanitize(item)]));
  return value;
}

export const FSM_STATES = new Set(['IDLE','PREFLIGHT','ORCHESTRATOR_PLAN','WORKERS_RUNNING','INTEGRATING','TESTING','FIXING','DOC_CURATION','CHECKPOINT','COMPLETED','HALTED_BUDGET','HALTED_ERROR']);
export const FSM_TRANSITIONS = {
  IDLE: ['PREFLIGHT','HALTED_BUDGET'], PREFLIGHT: ['ORCHESTRATOR_PLAN','HALTED_ERROR'],
  ORCHESTRATOR_PLAN: ['WORKERS_RUNNING','CHECKPOINT','HALTED_ERROR'], WORKERS_RUNNING: ['INTEGRATING','HALTED_ERROR'],
  INTEGRATING: ['TESTING','HALTED_ERROR'], TESTING: ['FIXING','DOC_CURATION','CHECKPOINT','HALTED_ERROR'],
  FIXING: ['WORKERS_RUNNING','TESTING','DOC_CURATION','HALTED_ERROR'], DOC_CURATION: ['CHECKPOINT','HALTED_ERROR'],
  CHECKPOINT: ['PREFLIGHT','ORCHESTRATOR_PLAN','COMPLETED','HALTED_BUDGET','HALTED_ERROR'],
  COMPLETED: [], HALTED_BUDGET: [], HALTED_ERROR: [],
};

export class StateStore {
  constructor(dir) { this.dir = dir; this.statePath = path.join(dir, 'state.json'); this.eventsPath = path.join(dir, 'events.jsonl'); fs.mkdirSync(dir, { recursive: true }); }
  read() { try { return JSON.parse(fs.readFileSync(this.statePath, 'utf8')); } catch { return { state: 'IDLE', jobs: {}, session_started_at: null }; } }
  write(state) {
    const tmp = `${this.statePath}.${process.pid}.tmp`;
    state=sanitize(state);
    fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 }); fs.renameSync(tmp, this.statePath); return state;
  }
  transition(next, details = {}) {
    if (!FSM_STATES.has(next)) throw new Error(`Unknown FSM state: ${next}`);
    const state = this.read(); const from = state.state || 'IDLE';
    if (!(FSM_TRANSITIONS[from] || []).includes(next)) throw new Error(`Invalid FSM transition ${from} -> ${next}`);
    const now = new Date().toISOString();
    const durationSec = state.updated_at ? Math.max(0, Math.round((Date.parse(now) - Date.parse(state.updated_at)) / 1000)) : 0;
    const updated = this.write({ ...state, ...details, state: next, updated_at: now });
    fs.appendFileSync(this.eventsPath, `${JSON.stringify(sanitize({ timestamp_utc: now, wave_id: details.wave_id || state.wave_id || null, state_from: from, state_to: next, duration_sec: durationSec, tokens_used: details.tokens_used || 0, commands_count: details.commands_count || 0, reason: details.reason || null }))}\n`, { mode: 0o600 });
    return updated;
  }
  heartbeat(jobId, patch = {}) {
    const state = this.read(); state.jobs ||= {};
    state.jobs[jobId] = { ...state.jobs[jobId], ...patch, heartbeat_at: new Date().toISOString() };
    return this.write(state);
  }
  staleJobs(ttlMs, now = Date.now()) {
    return Object.entries(this.read().jobs || {}).filter(([, job]) => job.status === 'running' && now - Date.parse(job.heartbeat_at || 0) > ttlMs).map(([id]) => id);
  }
}
