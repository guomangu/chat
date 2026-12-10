import fs from 'node:fs';

export function captureProcessIdentity(pid) {
  if (process.platform !== 'linux' || !Number.isInteger(Number(pid)) || Number(pid) <= 0) return null;
  try {
    const raw = fs.readFileSync(`/proc/${Number(pid)}/stat`, 'utf8');
    const end = raw.lastIndexOf(')');
    if (end < 0) return null;
    const fields = raw.slice(end + 1).trim().split(/\s+/);
    const startTicks = fields[19];
    const bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    if (!/^\d+$/.test(startTicks || '') || !bootId) return null;
    return { boot_id: bootId, start_ticks: startTicks };
  } catch { return null; }
}

export function processIdentityMatches(pid, expected) {
  if (!expected || typeof expected.boot_id !== 'string' || typeof expected.start_ticks !== 'string') return false;
  const actual = captureProcessIdentity(Number(pid));
  return Boolean(actual && actual.boot_id === expected.boot_id && actual.start_ticks === expected.start_ticks);
}

export function processIsAlive(pid) {
  const numeric = Number(pid);
  if (!Number.isInteger(numeric) || numeric <= 0) return false;
  try { process.kill(numeric, 0); }
  catch (error) { return error?.code === 'EPERM'; }
  if (process.platform === 'linux') {
    try {
      const raw = fs.readFileSync(`/proc/${numeric}/stat`, 'utf8');
      const end = raw.lastIndexOf(')');
      if (end >= 0 && raw.slice(end + 1).trim().split(/\s+/)[0] === 'Z') return false;
    } catch { return false; }
  }
  return true;
}
