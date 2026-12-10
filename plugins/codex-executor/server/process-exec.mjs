import fs from 'node:fs';
import path from 'node:path';

export function redactSecrets(text, env = process.env) {
  let out = String(text);
  for (const [key, value] of Object.entries(env)) {
    if (!value || !/(?:TOKEN|PASSWORD|SECRET|PRIVATE|CREDENTIAL|DATABASE_URL|DB_URL|DSN|COOKIE|AUTHORIZATION|AUTH_TOKEN|BEARER|JWT|API_KEY|EMAIL|(?:^|_)KEY$|(?:^|_)(?:URL|URI)$)/i.test(key)) continue;
    out = out.split(value).join('[REDACTED]');
  }
  return out.replace(/((?:[A-Z0-9_]*(?:PASSWORD|SECRET|PRIVATE|CREDENTIAL|DATABASE_URL|DB_URL|DSN|COOKIE|AUTHORIZATION|AUTH_TOKEN|BEARER|JWT|API_KEY|ACCESS_TOKEN|EMAIL)|[A-Z0-9_]+_(?:KEY|TOKEN|URL|URI))["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, '$1[REDACTED]');
}

function pruneArchivedLogs(rootDir, maxBytes, maxFiles = 500) {
  const root = path.join(rootDir, '.neon', 'logs');
  const files = [];
  const walk = (directory) => {
    let entries;
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const file = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile() && entry.name.endsWith('.log')) {
        try { const stat = fs.statSync(file); files.push({ file, size: stat.size, mtime: stat.mtimeMs }); } catch {}
      }
    }
  };
  walk(root);
  files.sort((a, b) => a.mtime - b.mtime);
  let bytes = files.reduce((sum, item) => sum + item.size, 0);
  let count = files.length;
  for (const item of files) {
    if (bytes <= maxBytes && count <= maxFiles) break;
    try { fs.rmSync(item.file, { force: true }); bytes -= item.size; count--; } catch {}
  }
}

export function archiveAndSummarize(output, { cwd, rootDir = cwd, jobId, sequence, maxChars = 4000, maxArchiveBytes = 500_000_000, env = process.env } = {}) {
  const safe = redactSecrets(output, env);
  if (safe.length <= maxChars) return { output: safe, archived_path: null, omitted_lines: 0 };
  const dir = path.join(rootDir, '.neon', 'logs', String(jobId));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sequence}.log`);
  const perFileLimit = Math.max(1_000_000, Math.min(50_000_000, Number(maxArchiveBytes) || 500_000_000));
  const archived = Buffer.byteLength(safe, 'utf8') > perFileLimit
    ? `[archive tail retained; earlier output omitted]\n${Buffer.from(safe).subarray(-perFileLimit).toString('utf8')}`
    : safe;
  fs.writeFileSync(file, archived, { mode: 0o600 });
  pruneArchivedLogs(rootDir, Math.max(perFileLimit, Number(maxArchiveBytes) || 500_000_000));
  const lines = safe.split(/\r?\n/);
  const selected = [...lines.slice(0, 30), ...lines.slice(-50)];
  const summary = selected.join('\n');
  const omitted = Math.max(0, lines.length - selected.length);
  const suffix = `\n[${omitted} lines omitted; archived output may be tail-truncated; full log: ${file}]`;
  return { output: `${summary.slice(0, Math.max(0, maxChars - suffix.length))}${suffix}`.slice(0, maxChars), archived_path: file, omitted_lines: omitted };
}

export function terminateProcessGroup(pid, signal = 'SIGTERM') {
  if (!pid) return false;
  try { process.kill(process.platform === 'win32' ? pid : -pid, signal); return true; }
  catch { try { process.kill(pid, signal); return true; } catch { return false; } }
}
