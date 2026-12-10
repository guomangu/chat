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

export function archiveAndSummarize(output, { cwd, rootDir = cwd, jobId, sequence, maxChars = 4000, env = process.env } = {}) {
  const safe = redactSecrets(output, env);
  if (safe.length <= maxChars) return { output: safe, archived_path: null, omitted_lines: 0 };
  const dir = path.join(rootDir, '.neon', 'logs', String(jobId));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sequence}.log`);
  fs.writeFileSync(file, safe, { mode: 0o600 });
  const lines = safe.split(/\r?\n/);
  const selected = [...lines.slice(0, 30), ...lines.slice(-50)];
  const summary = selected.join('\n');
  const omitted = Math.max(0, lines.length - selected.length);
  const suffix = `\n[${omitted} lines omitted; full log: ${file}]`;
  return { output: `${summary.slice(0, Math.max(0, maxChars - suffix.length))}${suffix}`.slice(0, maxChars), archived_path: file, omitted_lines: omitted };
}

export function terminateProcessGroup(pid, signal = 'SIGTERM') {
  if (!pid) return false;
  try { process.kill(process.platform === 'win32' ? pid : -pid, signal); return true; }
  catch { try { process.kill(pid, signal); return true; } catch { return false; } }
}
