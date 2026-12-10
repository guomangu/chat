import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code === 'EPERM'; }
}

export function tryAcquireFileLock(lockPath, metadata = {}, { invalidLockStaleMs = 30_000 } = {}) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const lockId = crypto.randomUUID();
  try {
    const fd = fs.openSync(lockPath, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify({ ...metadata, pid: process.pid, lock_id: lockId, acquired_at: new Date().toISOString() }) + '\n');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    let released = false;
    return {
      acquired: true,
      release() {
        if (released) return;
        released = true;
        try {
          const owner = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
          if (owner.pid === process.pid && owner.lock_id === lockId) fs.unlinkSync(lockPath);
        } catch {}
      },
    };
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    let owner = null;
    try { owner = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch {}
    const ownerPid = Number(owner?.pid);
    const hasValidOwner = Number.isInteger(ownerPid) && ownerPid > 0;
    if (hasValidOwner && !pidAlive(ownerPid)) {
      try { fs.unlinkSync(lockPath); }
      catch { return { acquired: false, owner }; }
      return tryAcquireFileLock(lockPath, metadata, { invalidLockStaleMs });
    }
    if (!hasValidOwner) {
      try {
        const ageMs = Date.now() - fs.statSync(lockPath).mtimeMs;
        if (ageMs >= invalidLockStaleMs) {
          fs.unlinkSync(lockPath);
          return tryAcquireFileLock(lockPath, metadata, { invalidLockStaleMs });
        }
      } catch {}
    }
    return { acquired: false, owner };
  }
}

export function acquireFileLockSync(lockPath, metadata = {}, { timeoutMs = 10_000, pollMs = 25 } = {}) {
  const deadline = Date.now() + timeoutMs;
  do {
    const lock = tryAcquireFileLock(lockPath, metadata);
    if (lock.acquired) return lock;
    if (Date.now() >= deadline) {
      const error = new Error(`Lock is held: ${lockPath}`);
      error.code = 'LOCK_HELD'; error.owner = lock.owner;
      throw error;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pollMs);
  } while (true);
}

export async function acquireFileLock(lockPath, metadata = {}, { timeoutMs = 10_000, pollMs = 100 } = {}) {
  const deadline = Date.now() + timeoutMs;
  do {
    const lock = tryAcquireFileLock(lockPath, metadata);
    if (lock.acquired) return lock;
    if (Date.now() >= deadline) {
      const error = new Error(`Lock is held: ${lockPath}`);
      error.code = 'LOCK_HELD'; error.owner = lock.owner;
      throw error;
    }
    await sleep(pollMs);
  } while (true);
}
