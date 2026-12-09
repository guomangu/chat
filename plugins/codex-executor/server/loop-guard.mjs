import crypto from 'node:crypto';

export function normalizeAction(value = '') {
  return String(value)
    .replace(/\b\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?Z?\b/g, '<TIME>')
    .replace(/\b(?:pid[=: ]*)\d+\b/gi, 'pid=<PID>')
    .replace(/\b\d{5,}\b/g, '<ID>')
    .replace(/(?:\/tmp\/|\\Temp\\)[^\s"']+/g, '<TMP>')
    .replace(/\b(?:localhost|127\.0\.0\.1):(\d{4,5})\b/g, 'localhost:<PORT>')
    .replace(/\s+/g, ' ').trim().toLowerCase();
}

export function fingerprintAction(command, exitCode, stderr = '') {
  const content = `${normalizeAction(command)}|${exitCode ?? '?'}|${normalizeAction(String(stderr).slice(0, 200))}`;
  return crypto.createHash('sha256').update(content).digest('hex');
}

export class LoopGuard {
  constructor({ repeatLimit = 3, windowSize = 12 } = {}) {
    this.repeatLimit = repeatLimit; this.windowSize = windowSize; this.actions = [];
  }
  record({ command, exitCode, stderr = '' }) {
    const fingerprint = fingerprintAction(command, exitCode, stderr);
    this.actions.push({ fingerprint, command: normalizeAction(command), exitCode, stderr: String(stderr).slice(0, 200) });
    this.actions = this.actions.slice(-this.windowSize);
    const repeated = this.actions.filter((x) => x.fingerprint === fingerprint).length;
    const cycle = detectCycle(this.actions.map((x) => x.fingerprint));
    if (repeated >= this.repeatLimit || cycle) return {
      warning: false, stop: true, status: 'failed_loop_detected',
      loop_pattern: cycle?.pattern || [normalizeAction(command)], occurrences: repeated || cycle?.occurrences || 3,
      last_error_excerpt: String(stderr).slice(0, 200), recommended_action: 'escalate_to_orchestrator',
    };
    return { warning: repeated === 2, stop: false, fingerprint, occurrences: repeated };
  }
}

export function detectCycle(items) {
  for (const period of [2, 3]) {
    // The individual three-strike rule normally terminates first. Recognize an
    // alternating prefix before reporting that single action as the loop shape.
    const needed = period * 2 + 1;
    if (items.length < needed) continue;
    const tail = items.slice(-needed);
    if (tail.every((v, i) => v === tail[i % period])) {
      return { pattern: tail.slice(0, period), occurrences: 2 };
    }
  }
  return null;
}

export class ZeroProgressWatchdog {
  constructor({ maxNoProgressMs = 480_000, now = Date.now } = {}) {
    this.maxNoProgressMs = maxNoProgressMs; this.now = now; this.fingerprint = null; this.changedAt = now();
  }
  observe(stateFingerprint, { longOperationActive = false } = {}) {
    if (stateFingerprint !== this.fingerprint) { this.fingerprint = stateFingerprint; this.changedAt = this.now(); }
    if (longOperationActive || this.now() - this.changedAt < this.maxNoProgressMs) return null;
    return { status: 'failed_no_progress', idle_ms: this.now() - this.changedAt, recommended_action: 'escalate_to_orchestrator' };
  }
}
