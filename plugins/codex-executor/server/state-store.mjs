import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { redactSecrets } from './process-exec.mjs';
import { acquireFileLockSync } from './runtime-lock.mjs';
import { readRuntimeConfig } from './config-runtime.mjs';

function sanitize(value){
  if(typeof value==='string')return redactSecrets(value);
  if(Array.isArray(value))return value.map(sanitize);
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([key,item])=>[key,/(?:password|secret|private|credential|database_url|db_url|dsn|cookie|authorization|auth_token|bearer|jwt|email|token|api_key|(?:^|_)key(?:_|$)|(?:^|_)(?:url|uri)$)/i.test(key)?'[REDACTED]':sanitize(item)]));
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
  constructor(dir, options = {}) {
    this.dir = dir; this.statePath = path.join(dir, 'state.json'); this.eventsPath = path.join(dir, 'events.jsonl'); this.lockPath = path.join(dir, 'state.lock');
    const config = readRuntimeConfig(path.dirname(dir));
    this.maxJobs = Math.max(100, Number(options.maxJobs || config.NEON_STATE_MAX_JOBS) || 500);
    this.maxEventBytes = Math.max(1_000_000, Number(options.maxEventBytes || config.NEON_EVENT_LOG_MAX_BYTES) || 50_000_000);
    this.maxEventArchives = Math.max(1, Number(options.maxEventArchives) || 5);
    this.markerPath = path.join(dir, 'state.initialized');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`Framework state directory must be a real directory: ${dir}`);
    try { fs.chmodSync(dir, 0o700); } catch {}
    const lock = acquireFileLockSync(this.lockPath, { purpose: 'state-bootstrap' });
    try {
      let stateExists = true;
      try { const stateStat = fs.lstatSync(this.statePath); if (stateStat.isSymbolicLink() || !stateStat.isFile()) throw new Error('state.json is not a regular file.'); }
      catch (error) { if (error?.code === 'ENOENT') stateExists = false; else throw error; }
      let markerExists = true;
      try {
        const markerStat = fs.lstatSync(this.markerPath);
        if (markerStat.isSymbolicLink() || !markerStat.isFile()) throw new Error('state.initialized is not a regular file.');
        const marker = JSON.parse(fs.readFileSync(this.markerPath, 'utf8'));
        if (marker?.version !== 1) throw new Error('state.initialized has an unsupported format.');
        try { fs.chmodSync(this.markerPath, 0o600); } catch {}
      } catch (error) { if (error?.code === 'ENOENT') markerExists = false; else throw error; }
      if (!stateExists && markerExists) throw new Error('state.json disappeared after initialization; refusing to reset the autonomous budget. Restore the state file or explicitly repair the framework state.');
      if (!stateExists) this._writeUnlocked({ state: 'IDLE', jobs: {}, session_started_at: null });
      if (!markerExists) {
        const fd = fs.openSync(this.markerPath, 'wx', 0o600);
        try { fs.writeFileSync(fd, `${JSON.stringify({ version: 1, initialized_at: new Date().toISOString() })}\n`); fs.fsyncSync(fd); }
        finally { fs.closeSync(fd); }
        this._syncDirectory();
      }
    } finally { lock.release(); }
  }
  _syncDirectory() {
    try { const fd = fs.openSync(this.dir, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } } catch {}
  }
  read() {
    try {
      const stat = fs.lstatSync(this.statePath);
      if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('state.json is not a regular file.');
      const state = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
      if (!state || typeof state !== 'object' || Array.isArray(state) || (state.state !== undefined && typeof state.state !== 'string') || (state.jobs !== undefined && (!state.jobs || typeof state.jobs !== 'object' || Array.isArray(state.jobs)))) throw new Error('state.json does not match the state object contract.');
      return state;
    }
    catch (error) {
      if (error?.code === 'ENOENT') throw new Error('state.json is missing after state initialization.');
      throw new Error(`Framework state is unreadable; refusing to initialize a new session: ${error.message}`);
    }
  }
  _writeUnlocked(state) {
    state.jobs = this._boundedJobs(state.jobs || {});
    const tmp = `${this.statePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    state=sanitize(state);
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try { fs.writeFileSync(fd, `${JSON.stringify(state, null, 2)}\n`); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    fs.renameSync(tmp, this.statePath);
    this._syncDirectory();
    return state;
  }
  write(state) {
    const lock = acquireFileLockSync(this.lockPath, { purpose: 'state-write' });
    try {
      const current = this.read();
      return this._writeUnlocked({ ...current, ...state, jobs: { ...(current.jobs || {}), ...(state.jobs || {}) } });
    } finally { lock.release(); }
  }
  update(mutator) {
    const lock = acquireFileLockSync(this.lockPath, { purpose: 'state-update' });
    try {
      const current = this.read();
      const next = mutator(current) || current;
      return this._writeUnlocked(next);
    } finally { lock.release(); }
  }
  transition(next, details = {}) {
    if (!FSM_STATES.has(next)) throw new Error(`Unknown FSM state: ${next}`);
    const lock = acquireFileLockSync(this.lockPath, { purpose: 'state-transition' });
    try {
      const state = this.read(); const from = state.state || 'IDLE';
      if (!(FSM_TRANSITIONS[from] || []).includes(next)) throw new Error(`Invalid FSM transition ${from} -> ${next}`);
      const now = new Date().toISOString();
      const durationSec = state.updated_at ? Math.max(0, Math.round((Date.parse(now) - Date.parse(state.updated_at)) / 1000)) : 0;
      const updated = this._writeUnlocked({ ...state, ...details, state: next, updated_at: now });
      this._rotateEventsIfNeeded();
      const eventFlags = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW || 0);
      const eventFd = fs.openSync(this.eventsPath, eventFlags, 0o600);
      try { fs.fchmodSync(eventFd, 0o600); fs.writeFileSync(eventFd, `${JSON.stringify(sanitize({ timestamp_utc: now, wave_id: details.wave_id || state.wave_id || null, state_from: from, state_to: next, duration_sec: durationSec, tokens_used: details.tokens_used || 0, commands_count: details.commands_count || 0, reason: details.reason || null }))}\n`); fs.fsyncSync(eventFd); }
      finally { fs.closeSync(eventFd); }
      try { fs.chmodSync(this.eventsPath, 0o600); } catch {}
      return updated;
    } finally { lock.release(); }
  }
  heartbeat(jobId, patch = {}) {
    return this.update((state) => {
      state.jobs ||= {};
      state.jobs[jobId] = { ...state.jobs[jobId], ...patch, heartbeat_at: new Date().toISOString() };
      return state;
    });
  }
  staleJobs(ttlMs, now = Date.now()) {
    return Object.entries(this.read().jobs || {}).filter(([, job]) => job.status === 'running' && now - Date.parse(job.heartbeat_at || 0) > ttlMs).map(([id]) => id);
  }
  _boundedJobs(jobs) {
    const entries = Object.entries(jobs || {});
    if (entries.length <= this.maxJobs) return jobs;
    const active = entries.filter(([, job]) => job?.status === 'running');
    const terminal = entries.filter(([, job]) => job?.status !== 'running').sort((a, b) => {
      const aTime = Date.parse(a[1]?.finished_at || a[1]?.updated_at || a[1]?.started_at || 0) || 0;
      const bTime = Date.parse(b[1]?.finished_at || b[1]?.updated_at || b[1]?.started_at || 0) || 0;
      return bTime - aTime;
    });
    const keep = [...active, ...terminal.slice(0, Math.max(0, this.maxJobs - active.length))];
    return Object.fromEntries(keep);
  }
  _rotateEventsIfNeeded() {
    let size = 0;
    try { size = fs.statSync(this.eventsPath).size; } catch {}
    if (size < this.maxEventBytes) return;
    const archive = path.join(this.dir, `events.${new Date().toISOString().replaceAll(':', '-')}.${process.pid}.jsonl`);
    try { fs.renameSync(this.eventsPath, archive); } catch { return; }
    const archives = fs.readdirSync(this.dir).filter((name) => /^events\.\d{4}-\d{2}-\d{2}T.*\.jsonl$/.test(name)).map((name) => {
      const file = path.join(this.dir, name); let mtime = 0; try { mtime = fs.statSync(file).mtimeMs; } catch {} return { file, mtime };
    }).sort((a, b) => b.mtime - a.mtime);
    for (const stale of archives.slice(this.maxEventArchives)) try { fs.rmSync(stale.file, { force: true }); } catch {}
  }
}
