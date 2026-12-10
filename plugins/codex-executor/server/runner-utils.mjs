import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { IGNORED_FS_DIRS, PORTABLE_PATHS, RUNTIME_CONFIG } from './runner-config.mjs';
import { redactSecrets } from './process-exec.mjs';

export function isTransientTempPath(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/');
  if (!norm) return false;
  const segments = norm.split('/');
  const base = segments[segments.length - 1];
  if (!base) return false;
  if (segments[0] === '.neon') return true;
  if (segments.some((s) => s === '__pycache__')) return true;
  if (base.startsWith('~$') || base.startsWith('.~lock.')) return true;
  if (/^ST_[0-9a-f]+_\d+\.tmp$/i.test(base)) return true;
  if (/\.(?:tmp|temp|swp|swo|pyc|pyo)$/i.test(base)) return true;
  const lower = base.toLowerCase();
  if (lower === '.ds_store' || lower === 'thumbs.db' || lower === 'desktop.ini') return true;
  return false;
}

export function toTomlPath(p) {
  return String(p).replace(/\\/g, '/');
}

export function normalizeCwdKey(cwd) {
  const norm = path.resolve(cwd).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

export function normalizeRelPath(p, cwd) {
  let raw = String(p || '').trim();
  if (!raw) return '';
  if (cwd && path.isAbsolute(raw)) {
    const rel = path.relative(cwd, raw);
    raw = rel;
  }
  raw = raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  return raw;
}

export function comparePathStr(p) {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

export function globToRegex(pattern) {
  const norm = comparePathStr(String(pattern).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, ''));
  const escaped = norm.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const rx = escaped
    .replace(/\*\*\//g, '(?:.+/)?')
    .replace(/\*\*/g, '.*')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]');
  return new RegExp(`^${rx}$`);
}

export function pathMatchesPattern(relPath, pattern, cwd) {
  const target = comparePathStr(normalizeRelPath(relPath, cwd));
  const pat = comparePathStr(normalizeRelPath(pattern, cwd));
  if (!target || !pat) return false;
  if (pat === '.' || pat === '*' || pat === '**') return true;
  if (pat.includes('*') || pat.includes('?')) {
    return globToRegex(pat).test(target);
  }
  return target === pat || target.startsWith(`${pat}/`);
}

export function pathMatchesAny(relPath, patterns, cwd) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  return patterns.some((pat) => pathMatchesPattern(relPath, pat, cwd));
}

export function patternsOverlap(patA, patB, cwd) {
  const a = comparePathStr(normalizeRelPath(patA, cwd));
  const b = comparePathStr(normalizeRelPath(patB, cwd));
  if (!a || !b) return false;
  if (a === '.' || b === '.' || a === '**' || b === '**') return true;
  if (a === b) return true;
  if (!a.includes('*') && !b.includes('*')) {
    return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  }
  return pathMatchesPattern(a, b, cwd) || pathMatchesPattern(b, a, cwd);
}

export function sha256Short(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, 12);
}

export function fileHashShort(filePath) {
  try {
    return sha256Short(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return 'none';
  }
}

export function truncateText(text, maxLen = 400) {
  if (typeof text !== 'string') return '';
  if (text.length <= maxLen) return text;
  const half = Math.max(40, Math.floor(maxLen / 2) - 18);
  return `${text.slice(0, half)}\n...[+${text.length - maxLen}c]...\n${text.slice(-half)}`;
}

export function round1(n) {
  return Math.round(n * 10) / 10;
}

export function safeReadJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

export function writeJsonAtomic(filePath, data) {
  try {
    const tmp = `${filePath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
  } catch {
    try {
      fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
    } catch {}
  }
}

export function killProcessTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 5000,
      });
    } else {
      // Kill entire process group first so subshells/dev-servers spawned by Codex do not leak
      try {
        process.kill(-pid, 'SIGTERM');
      } catch {
        process.kill(pid, 'SIGTERM');
      }
      setTimeout(() => {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {}
        }
      }, 1500).unref();
    }
  } catch {
    try {
      process.kill(process.platform === 'win32' ? pid : -pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
  }
}

export function execQuick(cmd, args, opts = {}) {
  try {
    const out = execFileSync(cmd, args, {
      encoding: 'utf8',
      windowsHide: true,
      timeout: opts.timeout ?? 8000,
      cwd: opts.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 2 * 1024 * 1024,
    });
    return opts.preserveLeadingSpace ? out.replace(/[\r\n]+$/, '') : out.trim();
  } catch {
    return null;
  }
}

export function workerEnvironment(opts) {
  const systemKeys = new Set(['PATH','HOME','USER','LOGNAME','SHELL','TMPDIR','TMP','TEMP','LANG','LC_ALL','TERM','SYSTEMROOT','WINDIR','COMSPEC','PATHEXT','CI','NO_COLOR','FORCE_COLOR','ZDOTDIR','XDG_RUNTIME_DIR']);
  const customKeys = new Set(String(process.env.NEON_WORKER_ENV_ALLOWLIST || '').split(',').map((x) => x.trim()).filter(Boolean));
  const secretName = /(?:PASSWORD|SECRET|PRIVATE|CREDENTIAL|DATABASE_URL|DB_URL|DSN|COOKIE|AUTHORIZATION|AUTH_TOKEN|BEARER|JWT|ACCESS_TOKEN|EMAIL|(?:^|_)KEY$|(?:^|_)TOKEN$|(?:^|_)(?:URL|URI)$)/i;
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    const ordinaryRuntimeKey = /^(?:CODEX|NEON)_[A-Z0-9_]+$/.test(key) && !/^NEON_TESTER_ADMIN_/i.test(key);
    if (!(systemKeys.has(key) || customKeys.has(key) || ordinaryRuntimeKey) || secretName.test(key)) continue;
    env[key] = value;
  }
  delete env.NEON_BROWSER_ALLOWED_ORIGIN;
  delete env.NEON_BROWSER_GUARD_STATE;
  delete env.NEON_CONTAINER_BACKEND;
  delete env.NEON_CONTAINER_BACKEND_BIN;
  delete env.NEON_BROWSEROS_MCP_URL;
  if (opts.codexHome) env.CODEX_HOME = opts.codexHome;
  if (opts.browserOrigin) env.NEON_BROWSER_ALLOWED_ORIGIN = String(opts.browserOrigin);
  if (opts.browserMcpEndpoint && opts.browserOrigin) env.NEON_BROWSEROS_MCP_URL = String(opts.browserMcpEndpoint);
  if (opts.containerBackend === 'docker' || opts.containerBackend === 'podman') env.NEON_CONTAINER_BACKEND = opts.containerBackend;
  if ((opts.containerBackend === 'docker' || opts.containerBackend === 'podman') && path.isAbsolute(String(opts.containerBackendBin || ''))) env.NEON_CONTAINER_BACKEND_BIN = String(opts.containerBackendBin);
  if (opts.cacheDir) {
    env.TMPDIR = path.join(opts.cacheDir, 'tmp');
    if (opts.browserOrigin) env.NEON_BROWSER_GUARD_STATE = path.join(opts.cacheDir, 'browser-origin.json');
    env.TEMP = env.TMPDIR;
    env.TMP = env.TMPDIR;
    env.npm_config_cache = path.join(opts.cacheDir, 'npm');
    env.NPM_CONFIG_USERCONFIG = process.platform === 'win32' ? 'NUL' : '/dev/null';
    env.YARN_CACHE_FOLDER = path.join(opts.cacheDir, 'yarn');
    env.PIP_CACHE_DIR = path.join(opts.cacheDir, 'pip');
    env.PIP_CONFIG_FILE = process.platform === 'win32' ? 'NUL' : '/dev/null';
    env.CARGO_HOME = path.join(opts.cacheDir, 'cargo');
    env.GOPATH = path.join(opts.cacheDir, 'go');
    env.GOCACHE = path.join(opts.cacheDir, 'go-build');
    env.GRADLE_USER_HOME = path.join(opts.cacheDir, 'gradle');
    env.COREPACK_HOME = path.join(opts.cacheDir, 'corepack');
    env.XDG_CONFIG_HOME = path.join(opts.cacheDir, 'xdg-config');
    env.XDG_DATA_HOME = path.join(opts.cacheDir, 'xdg-data');
    env.XDG_CACHE_HOME = path.join(opts.cacheDir, 'xdg-cache');
    for (const dir of [env.TMPDIR, env.XDG_CONFIG_HOME, env.XDG_DATA_HOME, env.XDG_CACHE_HOME]) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      try { fs.chmodSync(dir, 0o700); } catch {}
    }
    env.ZDOTDIR = path.join(opts.cacheDir, 'shell');
    fs.mkdirSync(env.ZDOTDIR, { recursive: true, mode: 0o700 });
    const portableBinDir = PORTABLE_PATHS.portableRoot ? path.join(PORTABLE_PATHS.portableRoot, 'bin') : '';
    const shellQuote = (value) => "'" + String(value).replaceAll("'", "'\\''") + "'";
    fs.writeFileSync(path.join(env.ZDOTDIR, '.zshenv'), portableBinDir ? `export PATH=${shellQuote(portableBinDir)}:"$PATH"\n` : '', { mode: 0o600 });
    env.MAVEN_OPTS = `${env.MAVEN_OPTS || ''} -Dmaven.repo.local=${path.join(opts.cacheDir, 'maven')}`.trim();
  }
  if (opts.secretProfile === 'tester') {
    for (const key of ['NEON_TESTER_ADMIN_EMAIL', 'NEON_TESTER_ADMIN_PASSWORD']) {
      if (process.env[key]) env[key] = process.env[key];
    }
  }
  return env;
}

export function redactObject(value) {
  if (typeof value === 'string') return redactSecrets(value);
  if (Array.isArray(value)) return value.map(redactObject);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,/(?:password|secret|private|credential|database_url|db_url|dsn|cookie|authorization|auth_token|bearer|jwt|email|token|api_key|(?:^|_)key(?:_|$)|(?:^|_)(?:url|uri)$)/i.test(k)?'[REDACTED]':redactObject(v)]));
  return value;
}

export function worktreeFingerprint(cwd) {
  const status=(execQuick('git',['status','--porcelain=v1','-uall'],{cwd,timeout:5000})||'').split(/\r?\n/).filter((line)=>!line.slice(3).replace(/\\/g,'/').startsWith('.neon/')).join('\n');
  const diff=execQuick('git',['diff','--binary'],{cwd,timeout:8000})||'';
  return crypto.createHash('sha256').update(`${status}\n${diff}`).digest('hex');
}

export function isGitRepo(cwd) {
  return execQuick('git', ['rev-parse', '--is-inside-work-tree'], { cwd }) === 'true';
}

export function captureGitState(cwd) {
  if (!isGitRepo(cwd)) return null;
  const statusRaw = execQuick('git', ['status', '--porcelain=v1', '-uall'], {
    cwd,
    preserveLeadingSpace: true,
  });
  const statusMap = new Map();
  if (statusRaw) {
    for (const line of statusRaw.split(/\r?\n/)) {
      if (line.length < 4) continue;
      let p = line.slice(3).trim();
      if (p.includes(' -> ')) p = p.split(' -> ').pop().trim();
      p = p.replace(/^"(.*)"$/, '$1');
      if (p.replace(/\\/g,'/').startsWith('.neon/')) continue;
      statusMap.set(p, line.slice(0, 2));
    }
  }
  return { statusMap };
}

export function captureFsSnapshot(rootDir, maxEntries = 6000, maxDepth = 8) {
  const snapshot = new Map();
  let count = 0;

  function walk(dir, depth) {
    if (depth > maxDepth || count >= maxEntries) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (count >= maxEntries) break;
      if (entry.isDirectory()) {
        if (IGNORED_FS_DIRS.has(entry.name)) continue;
        walk(path.join(dir, entry.name), depth + 1);
      } else if (entry.isFile()) {
        const full = path.join(dir, entry.name);
        try {
          const rel = path.relative(rootDir, full).replace(/\\/g, '/');
          if (isTransientTempPath(rel)) continue;
          const st = fs.statSync(full);
          snapshot.set(rel, `${st.size}:${Math.trunc(st.mtimeMs)}`);
          count++;
        } catch {}
      }
    }
  }

  walk(rootDir, 0);
  return { snapshot, truncated: count >= maxEntries };
}

export function diffFsSnapshots(before, after) {
  const changes = [];
  if (!before || !after) return changes;
  for (const [rel, sig] of after.snapshot.entries()) {
    if (!before.snapshot.has(rel)) {
      changes.push({ path: rel, kind: 'created' });
    } else if (before.snapshot.get(rel) !== sig) {
      changes.push({ path: rel, kind: 'modified' });
    }
  }
  for (const rel of before.snapshot.keys()) {
    if (!after.snapshot.has(rel)) {
      changes.push({ path: rel, kind: 'deleted' });
    }
  }
  return changes;
}

export function diffGitStates(before, after, cwd) {
  if (!after) return { delta: [], diffStat: null };
  const delta = [];
  const beforeMap = before ? before.statusMap : new Map();
  for (const [filePath, code] of after.statusMap.entries()) {
    if (!beforeMap.has(filePath) || beforeMap.get(filePath) !== code) {
      delta.push(`${code} ${filePath}`);
    }
  }
  for (const [filePath] of beforeMap.entries()) {
    if (!after.statusMap.has(filePath)) {
      delta.push(`CLEARED ${filePath}`);
    }
  }
  const diffStat = execQuick('git', ['diff', '--stat'], { cwd });
  return { delta, diffStat: diffStat || null };
}


