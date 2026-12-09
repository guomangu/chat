import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { runWavePipelineImpl } from './wave-pipeline.mjs';

const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const VALID_SANDBOXES = new Set(['read-only', 'workspace-write', 'danger-full-access']);
const VALID_APPROVAL_POLICIES = new Set(['never', 'on-request', 'untrusted', 'on-failure']);
const PROFILE_TO_EFFORT = {
  max: 'max',
  heavy: 'high',
  logic: 'medium',
  worker: 'low',
  fast: 'low',
};
const EFFORT_TO_PROFILE = {
  max: 'max',
  xhigh: 'heavy',
  high: 'heavy',
  medium: 'logic',
  low: 'worker',
};

const KNOWN_MODEL_SPECS = {
  'gpt-6-luna': {
    context_window: 272_000,
    supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  'gpt-6.2-sol': {
    context_window: 500_000,
    supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  },
};

function loadPortableDotEnv(envFilePath) {
  if (!envFilePath || !fs.existsSync(envFilePath)) return false;
  try {
    const raw = fs.readFileSync(envFilePath, 'utf8');
    for (const rawLine of raw.split(/\r?\n/)) {
      let line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      if (line.startsWith('export ')) {
        line = line.slice(7).trim();
      }
      const eqIdx = line.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = line.slice(0, eqIdx).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
      let val = line.slice(eqIdx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
        (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
      ) {
        val = val.slice(1, -1);
      } else {
        const hashIdx = val.indexOf('#');
        if (hashIdx >= 0) val = val.slice(0, hashIdx).trim();
      }
      if ((!process.env[key] || process.env[key] === '') && val !== '') {
        process.env[key] = val;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function resolvePortablePaths(startFile = fileURLToPath(import.meta.url)) {
  let realFile = startFile;
  try {
    realFile = fs.realpathSync(startFile);
  } catch {}
  const pluginRoot = path.resolve(path.dirname(realFile), '..');
  const candidatePortableRoot = path.resolve(pluginRoot, '..', '..');
  const hasPortableLayout =
    fs.existsSync(path.join(candidatePortableRoot, 'codex-home')) &&
    (fs.existsSync(path.join(candidatePortableRoot, 'runtime')) ||
      fs.existsSync(path.join(candidatePortableRoot, 'env.sh')));
  const portableRoot = process.env.PORTABLE_ROOT || (hasPortableLayout ? candidatePortableRoot : null);
  const envFilePath = portableRoot ? path.join(portableRoot, '.env') : null;
  const codexHome = portableRoot ? path.join(portableRoot, 'codex-home') : null;
  const codexBin = portableRoot
    ? path.join(
        portableRoot,
        'runtime',
        'node_modules',
        '.bin',
        process.platform === 'win32' ? 'codex.cmd' : 'codex'
      )
    : null;
  const portableDataDir = portableRoot ? path.join(pluginRoot, 'data') : null;
  return {
    pluginRoot,
    portableRoot,
    envFilePath: envFilePath && fs.existsSync(envFilePath) ? envFilePath : null,
    portableCodexHome: codexHome && fs.existsSync(codexHome) ? codexHome : null,
    portableCodexBin: codexBin && fs.existsSync(codexBin) ? codexBin : null,
    portableDataDir,
  };
}

const PORTABLE_PATHS = resolvePortablePaths();
loadPortableDotEnv(PORTABLE_PATHS.envFilePath);
if (!process.env.CODEX_HOME) {
  if (process.env.PORTABLE_CODEX_HOME) {
    process.env.CODEX_HOME = process.env.PORTABLE_CODEX_HOME;
  } else if (PORTABLE_PATHS.portableCodexHome) {
    process.env.CODEX_HOME = PORTABLE_PATHS.portableCodexHome;
  }
}

const DEFAULT_MODEL = process.env.CODEX_DEFAULT_MODEL || 'gpt-6-luna';
const rawDefaultEffort = String(process.env.CODEX_DEFAULT_REASONING_EFFORT || 'medium')
  .trim()
  .toLowerCase();
const DEFAULT_REASONING_EFFORT = VALID_EFFORTS.has(rawDefaultEffort) ? rawDefaultEffort : 'medium';
const DEFAULT_PROFILE = EFFORT_TO_PROFILE[DEFAULT_REASONING_EFFORT] || 'logic';
const rawApprovalPolicy = String(process.env.CODEX_APPROVAL_POLICY || 'never').trim().toLowerCase();
const DEFAULT_APPROVAL_POLICY = VALID_APPROVAL_POLICIES.has(rawApprovalPolicy)
  ? rawApprovalPolicy
  : 'never';
const rawDefaultSandbox = String(process.env.CODEX_SANDBOX_MODE || 'workspace-write').trim();
const DEFAULT_SANDBOX = VALID_SANDBOXES.has(rawDefaultSandbox)
  ? rawDefaultSandbox
  : 'workspace-write';
const DEFAULT_MAX_CONCURRENCY = Math.min(
  4,
  Math.max(1, Number(process.env.CODEX_MAX_CONCURRENCY) || 3)
);
const DEFAULT_AUTO_ROTATE_TOKENS = Math.max(
  32_000,
  Number(process.env.CODEX_AUTO_ROTATE_TOKENS) || 185_000
);
const DEFAULT_LANE_IDLE_MINUTES = Math.max(
  5,
  Number(process.env.CODEX_LANE_IDLE_MINUTES) || 90
);
const DEFAULT_MAX_COMMANDS = Math.min(
  500,
  Math.max(5, Number(process.env.CODEX_DEFAULT_MAX_COMMANDS) || 250)
);
const DEFAULT_MAX_PERSISTED_JOBS = Math.max(
  50,
  Number(process.env.CODEX_MAX_PERSISTED_JOBS) || 250
);
const DEFAULT_DEV_HOURS = Math.max(0.25, Number(process.env.NEON_DEV_HOURS) || 5);
const DEFAULT_CHECK_INTERVAL_MINUTES = Math.max(
  1,
  Number(process.env.NEON_CHECK_INTERVAL_MINUTES) || 30
);
const DEFAULT_DEV_MINUTES = Math.max(
  1,
  Number(process.env.NEON_DEV_MINUTES) || Math.round(DEFAULT_DEV_HOURS * 60)
);
const DEFAULT_CHECK_INTERVAL_SEC = Math.max(
  60,
  Number(process.env.NEON_CHECK_INTERVAL_SEC) || DEFAULT_CHECK_INTERVAL_MINUTES * 60
);
const DEFAULT_MAX_CONTROL_CYCLES = Math.max(
  1,
  Number(process.env.NEON_MAX_CONTROL_CYCLES) ||
    Math.ceil(DEFAULT_DEV_MINUTES / DEFAULT_CHECK_INTERVAL_MINUTES)
);
const DEFAULT_WORKER_TIMEOUT_SEC = Math.min(
  3600,
  Math.max(15, Number(process.env.NEON_WORKER_TIMEOUT_SEC) || DEFAULT_CHECK_INTERVAL_SEC)
);
const DEFAULT_MAX_IDENTICAL_FAILS = 4;
const DEFAULT_CONTEXT_WINDOW = KNOWN_MODEL_SPECS[DEFAULT_MODEL]?.context_window || 272_000;

export const DEFAULT_CONFIG = {
  model: DEFAULT_MODEL,
  profile: DEFAULT_PROFILE,
  reasoning_effort: DEFAULT_REASONING_EFFORT,
  approval_policy: DEFAULT_APPROVAL_POLICY,
  sandbox: DEFAULT_SANDBOX,
  max_concurrency: DEFAULT_MAX_CONCURRENCY,
  auto_rotate_tokens: DEFAULT_AUTO_ROTATE_TOKENS,
  lane_idle_minutes: DEFAULT_LANE_IDLE_MINUTES,
  max_commands: DEFAULT_MAX_COMMANDS,
  worker_timeout_sec: DEFAULT_WORKER_TIMEOUT_SEC,
  context_window: DEFAULT_CONTEXT_WINDOW,
  supervision: {
    env_file: PORTABLE_PATHS.envFilePath,
    dev_hours: DEFAULT_DEV_HOURS,
    dev_minutes: DEFAULT_DEV_MINUTES,
    check_interval_minutes: DEFAULT_CHECK_INTERVAL_MINUTES,
    check_interval_sec: DEFAULT_CHECK_INTERVAL_SEC,
    max_control_cycles: DEFAULT_MAX_CONTROL_CYCLES,
    worker_timeout_sec: DEFAULT_WORKER_TIMEOUT_SEC,
  },
};

// Strip Codex desktop plugins/UI features (cuts cold input tokens on worker runs)
const DISABLED_BLOAT_FEATURES = [
  'plugins',
  'apps',
  'browser_use',
  'computer_use',
  'goals',
  'image_generation',
  'multi_agent',
  'tool_suggest',
  'remote_plugin',
  'in_app_browser',
  'in_app_chat',
  'in_app_dictation',
  'in_app_local_automation',
  'in_app_voice',
];

const ENABLED_LEAN_FEATURES = [
  'skip_host_skill_discovery',
  'omit_skill_descriptions',
];

const IGNORED_FS_DIRS = new Set([
  '.git',
  'node_modules',
  '.next',
  'dist',
  'build',
  '.venv',
  'venv',
  '__pycache__',
  '.cache',
  'target',
]);

// Real-time command circuit-breaker patterns (blocked unless allow_destructive=true)
const DANGEROUS_COMMAND_RULES = [
  { name: 'git_reset_hard', re: /\bgit\s+reset\s+--hard\b/i },
  { name: 'git_clean_force', re: /\bgit\s+clean\b[^\n]*-[a-z]*f/i },
  { name: 'git_push_force', re: /\bgit\s+push\b[^\n]*(?:--force(?:-with-lease)?|\s-f\b)/i },
  { name: 'git_wipe_worktree', re: /\bgit\s+(?:checkout\s+--\s*\.|restore\s+(?:--staged\s+)?\.)(?:\s|$)/i },
  { name: 'git_branch_force_delete', re: /\bgit\s+branch\s+-D\b/ },
  { name: 'rm_rf_dangerous_root', re: /(?:^|[;&|]\s*)(?:sudo\s+)?rm\s+(?:-[a-z]*r[a-z]*f[a-z]*|-[a-z]*f[a-z]*r[a-z]*|-r\s+-f|-f\s+-r)\s+(?:\/|~|\$HOME|\.\.(?:\/|\s|$)|['"]?\.['"]?(?:\s|$))/i },
  { name: 'ps_remove_item_root', re: /\bRemove-Item\b[^\n]*-Recurse[^\n]*-Force[^\n]*\s+['"]?(?:\.|\\|\/|~|\.\.|[A-Za-z]:\\)['"]?(?:\s|$)/i },
  { name: 'win_rd_root', re: /(?:^|[;&|]\s*)(?:rd|rmdir)\s+\/s\s+\/q\s+['"]?(?:\.|\\|\.\.|[A-Za-z]:\\)['"]?(?:\s|$)/i },
  { name: 'sensitive_dotfile_mutation', re: /(?:Set-Content|Add-Content|Out-File|Remove-Item|Move-Item|\brm\s|\bdel\s|\bmv\s|\bcp\s|\btee\s|\bsed\s+-i|>\s*)[^\n]*(?:\.codex|\.ssh|\.aws)[\\/]/i },
  { name: 'remote_pipe_exec', re: /\b(?:curl|wget|iwr|Invoke-WebRequest|Invoke-RestMethod)\b[^\n]*\|\s*(?:sh|bash|pwsh|powershell|iex|Invoke-Expression)\b/i },
  { name: 'package_publish', re: /\b(?:npm|pnpm|yarn)\s+publish\b/i },
  { name: 'windows_registry_edit', re: /\breg\s+(?:add|delete)\b/i },
  { name: 'linux_disk_format', re: /(?:^|[;&|]\s*)(?:sudo\s+)?(?:mkfs(?:\.[a-z0-9]+)?\b|dd\b[^\n]*\bof=\/dev\/(?:sd|nvme|vd|hd|loop|mmcblk)\w*)/i },
  { name: 'chmod_root_dangerous', re: /(?:^|[;&|]\s*)(?:sudo\s+)?chmod\s+-[a-z]*R[a-z]*\s+(?:0?777|a\+rwx)\s+(?:\/|~|\$HOME)(?:\s|$)/i },
  { name: 'fork_bomb', re: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/ },
  {
    name: 'system_destructive_cmd',
    re: /(?:^|[;&|\r\n'"]\s*)(?:sudo\s+)?(?:shutdown(?:\.exe)?(?=\s+(?:\/[srhatf]|-[srhtP]|now|\+?\d+)|\s*(?:$|['";&|\r\n]))|(?:restart-computer|stop-computer|format-volume|diskpart(?:\.exe)?)(?=\s|$|['";&|\r\n]))/im,
  },
];

function checkDangerousCommand(command) {
  if (!command || typeof command !== 'string') return null;
  for (const rule of DANGEROUS_COMMAND_RULES) {
    if (rule.re.test(command)) {
      return rule.name;
    }
  }
  return null;
}

function isTransientTempPath(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/');
  if (!norm) return false;
  const segments = norm.split('/');
  const base = segments[segments.length - 1];
  if (!base) return false;
  if (segments.some((s) => s === '__pycache__')) return true;
  if (base.startsWith('~$') || base.startsWith('.~lock.')) return true;
  if (/^ST_[0-9a-f]+_\d+\.tmp$/i.test(base)) return true;
  if (/\.(?:tmp|temp|swp|swo|pyc|pyo)$/i.test(base)) return true;
  const lower = base.toLowerCase();
  if (lower === '.ds_store' || lower === 'thumbs.db' || lower === 'desktop.ini') return true;
  return false;
}

function toTomlPath(p) {
  return String(p).replace(/\\/g, '/');
}

function normalizeCwdKey(cwd) {
  const norm = path.resolve(cwd).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

function normalizeRelPath(p, cwd) {
  let raw = String(p || '').trim();
  if (!raw) return '';
  if (cwd && path.isAbsolute(raw)) {
    const rel = path.relative(cwd, raw);
    raw = rel;
  }
  raw = raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  return raw;
}

function comparePathStr(p) {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function globToRegex(pattern) {
  const norm = comparePathStr(String(pattern).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, ''));
  const escaped = norm.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const rx = escaped
    .replace(/\*\*\//g, '(?:.+/)?')
    .replace(/\*\*/g, '.*')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]');
  return new RegExp(`^${rx}$`);
}

function pathMatchesPattern(relPath, pattern, cwd) {
  const target = comparePathStr(normalizeRelPath(relPath, cwd));
  const pat = comparePathStr(normalizeRelPath(pattern, cwd));
  if (!target || !pat) return false;
  if (pat === '.' || pat === '*' || pat === '**') return true;
  if (pat.includes('*') || pat.includes('?')) {
    return globToRegex(pat).test(target);
  }
  return target === pat || target.startsWith(`${pat}/`);
}

function pathMatchesAny(relPath, patterns, cwd) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  return patterns.some((pat) => pathMatchesPattern(relPath, pat, cwd));
}

function patternsOverlap(patA, patB, cwd) {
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

function sha256Short(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, 12);
}

function fileHashShort(filePath) {
  try {
    return sha256Short(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return 'none';
  }
}

function truncateText(text, maxLen = 400) {
  if (typeof text !== 'string') return '';
  if (text.length <= maxLen) return text;
  const half = Math.max(40, Math.floor(maxLen / 2) - 18);
  return `${text.slice(0, half)}\n...[+${text.length - maxLen}c]...\n${text.slice(-half)}`;
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

function safeReadJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, data) {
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

function killProcessTree(pid) {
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

function execQuick(cmd, args, opts = {}) {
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

function isGitRepo(cwd) {
  return execQuick('git', ['rev-parse', '--is-inside-work-tree'], { cwd }) === 'true';
}

function captureGitState(cwd) {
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
      statusMap.set(p, line.slice(0, 2));
    }
  }
  return { statusMap };
}

function captureFsSnapshot(rootDir, maxEntries = 6000, maxDepth = 8) {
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

function diffFsSnapshots(before, after) {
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

function diffGitStates(before, after, cwd) {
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

function findRolloutFile(threadId) {
  if (!threadId) return null;
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const sessionsRoot = path.join(codexHome, 'sessions');
  if (!fs.existsSync(sessionsRoot)) return null;

  const now = new Date();
  const dateDirs = [];
  for (const offsetDays of [0, -1, 1]) {
    const d = new Date(now.getTime() + offsetDays * 86_400_000);
    const yyyy = String(d.getFullYear());
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    dateDirs.push(path.join(sessionsRoot, yyyy, mm, dd));
  }

  for (const dir of dateDirs) {
    try {
      const files = fs.readdirSync(dir);
      const hit = files.find((f) => f.includes(threadId) && f.endsWith('.jsonl'));
      if (hit) return path.join(dir, hit);
    } catch {}
  }

  function walk(dir, depth) {
    if (depth > 3) return null;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isFile() && e.name.includes(threadId) && e.name.endsWith('.jsonl')) {
        return full;
      }
      if (e.isDirectory() && depth < 3) {
        const found = walk(full, depth + 1);
        if (found) return found;
      }
    }
    return null;
  }

  return walk(sessionsRoot, 0);
}

function readRolloutCacheStats(threadId, contextWindow = DEFAULT_CONTEXT_WINDOW) {
  const rolloutPath = findRolloutFile(threadId);
  if (!rolloutPath) return null;

  try {
    const raw = fs.readFileSync(rolloutPath, 'utf8');
    const lines = raw.split(/\r?\n/);

    let lastTurnStartIdx = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].includes('"task_started"')) {
        lastTurnStartIdx = i;
        break;
      }
    }

    let lastCall = null;
    let threadTotal = null;
    let turnApiCalls = 0;
    let turnInput = 0;
    let turnCached = 0;
    let turnOutput = 0;
    let turnReasoning = 0;
    let prevSeenTotalKey = null;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.includes('"token_count"')) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (obj.type !== 'event_msg' || obj.payload?.type !== 'token_count') continue;
      const info = obj.payload?.info;
      if (!info) continue;

      const lu = info.last_token_usage;
      const tu = info.total_token_usage;
      if (tu) threadTotal = tu;
      if (!lu) continue;

      const dedupKey = tu
        ? `${tu.input_tokens}:${tu.cached_input_tokens}:${tu.output_tokens}:${tu.reasoning_output_tokens}`
        : null;
      if (dedupKey && dedupKey === prevSeenTotalKey) continue;
      prevSeenTotalKey = dedupKey;

      lastCall = lu;
      if (i >= lastTurnStartIdx) {
        turnApiCalls++;
        turnInput += Number(lu.input_tokens || 0);
        turnCached += Number(lu.cached_input_tokens || 0);
        turnOutput += Number(lu.output_tokens || 0);
        turnReasoning += Number(lu.reasoning_output_tokens || 0);
      }
    }

    if (!lastCall) return null;

    const lastIn = Number(lastCall.input_tokens || 0);
    const lastCached = Number(lastCall.cached_input_tokens || 0);
    return {
      rollout_path: rolloutPath,
      turn_api_calls: turnApiCalls,
      turn_input_tokens: turnInput,
      turn_cached_tokens: turnCached,
      turn_cache_hit_pct: turnInput > 0 ? round1((100 * turnCached) / turnInput) : 0,
      turn_output_tokens: turnOutput,
      turn_reasoning_tokens: turnReasoning,
      last_context_tokens: lastIn,
      last_call_cached_tokens: lastCached,
      last_call_cache_hit_pct: lastIn > 0 ? round1((100 * lastCached) / lastIn) : 0,
      context_window: contextWindow,
      context_used_pct: contextWindow > 0 ? round1((100 * lastIn) / contextWindow) : 0,
      thread_total_input_tokens: Number(threadTotal?.input_tokens || 0),
      thread_total_cached_tokens: Number(threadTotal?.cached_input_tokens || 0),
    };
  } catch {
    return null;
  }
}

export class CodexRunner {
  constructor({ pluginRoot, dataDir }) {
    this.pluginRoot = pluginRoot;
    let resolvedDataDir = path.resolve(dataDir);
    fs.mkdirSync(resolvedDataDir, { recursive: true });
    try {
      resolvedDataDir = fs.realpathSync(resolvedDataDir);
    } catch {}
    this.dataDir = resolvedDataDir;
    this.jobsDir = path.join(this.dataDir, 'jobs');
    this.lanesFile = path.join(this.dataDir, 'lanes.json');
    fs.mkdirSync(this.jobsDir, { recursive: true });

    this.workerInstructionsPath = path.join(pluginRoot, 'prompts', 'codex-worker.md');
    this.outputSchemaPath = path.join(pluginRoot, 'prompts', 'worker-output-schema.json');
    this.testerOutputSchemaPath = path.join(pluginRoot, 'prompts', 'tester-output-schema.json');

    this.jobs = new Map();
    this.lanes = new Map();
    this.activeLanes = new Map();
    this.activeThreads = new Map();
    this.cachedBinary = null;
    this.cachedBinaryAt = 0;

    this._loadLanes();
    this._loadPersistedJobs();
  }

  _loadLanes() {
    const saved = safeReadJson(this.lanesFile);
    if (saved && typeof saved === 'object') {
      for (const [key, val] of Object.entries(saved)) {
        if (val && typeof val === 'object' && val.thread_id) {
          this.lanes.set(key, val);
        }
      }
    }
  }

  _saveLanes() {
    const obj = {};
    for (const [k, v] of this.lanes.entries()) {
      obj[k] = v;
    }
    writeJsonAtomic(this.lanesFile, obj);
  }

  _loadPersistedJobs() {
    try {
      const files = fs.readdirSync(this.jobsDir).filter((f) => f.endsWith('.meta.json'));
      for (const file of files) {
        const meta = safeReadJson(path.join(this.jobsDir, file));
        if (meta && meta.job_id) {
          if (meta.status === 'running') {
            meta.status = 'interrupted';
          }
          this.jobs.set(meta.job_id, {
            id: meta.job_id,
            persistedReport: meta,
            done: true,
          });
        }
      }
    } catch {}
  }

  _computeLaneKey({
    cwd,
    lane,
    model,
    reasoningEffort,
    sandbox,
    useSilentWorkerPrompt,
    enforceStructuredOutput,
    outputSchemaPath,
    leanMode,
    serviceTier,
  }) {
    const effectiveSchemaPath = outputSchemaPath || this.outputSchemaPath;
    const payload = {
      cwdKey: normalizeCwdKey(cwd),
      lane: String(lane || 'default').trim() || 'default',
      model,
      reasoningEffort,
      sandbox,
      promptHash: useSilentWorkerPrompt ? fileHashShort(this.workerInstructionsPath) : 'user',
      schemaHash: enforceStructuredOutput ? fileHashShort(effectiveSchemaPath) : 'none',
      leanMode: Boolean(leanMode),
      serviceTier: serviceTier || 'default',
    };
    return sha256Short(JSON.stringify(payload));
  }

  resolveEffort(params) {
    if (params.reasoning_effort) {
      const e = String(params.reasoning_effort).trim().toLowerCase();
      if (!VALID_EFFORTS.has(e)) {
        throw new Error(
          `Invalid reasoning_effort "${e}". Allowed: ${[...VALID_EFFORTS].join(', ')}`
        );
      }
      return e;
    }
    if (params.profile) {
      const p = String(params.profile).trim().toLowerCase();
      if (!PROFILE_TO_EFFORT[p]) {
        throw new Error(
          `Invalid profile "${p}". Allowed: ${Object.keys(PROFILE_TO_EFFORT).join(', ')}`
        );
      }
      return PROFILE_TO_EFFORT[p];
    }
    return VALID_EFFORTS.has(DEFAULT_REASONING_EFFORT) ? DEFAULT_REASONING_EFFORT : 'medium';
  }

  _readModelCatalog() {
    const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    const catalogCandidates = [];
    try {
      const cfg = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
      const m = cfg.match(/^\s*model_catalog_json\s*=\s*['"]([^'"]+)['"]/m);
      if (m && m[1]) catalogCandidates.push(m[1]);
    } catch {}
    catalogCandidates.push(
      path.join(codexHome, 'models_cache.json'),
      path.join(codexHome, 'cc-switch-model-catalog.json')
    );

    for (const candidate of catalogCandidates) {
      const parsed = safeReadJson(candidate);
      if (parsed && Array.isArray(parsed.models)) {
        return { catalogPath: candidate, catalog: parsed };
      }
    }
    return { catalogPath: null, catalog: null };
  }

  _getModelContextWindow(modelSlug) {
    const slug = String(modelSlug || DEFAULT_MODEL).trim();
    const { catalog } = this._readModelCatalog();
    const found = catalog?.models?.find((m) => m.slug === slug);
    if (found && Number(found.context_window) > 0) {
      return Number(found.context_window);
    }
    return KNOWN_MODEL_SPECS[slug]?.context_window || DEFAULT_CONTEXT_WINDOW;
  }

  _prunePersistedJobs(maxKeep = DEFAULT_MAX_PERSISTED_JOBS) {
    try {
      const entries = [...this.jobs.values()]
        .filter((j) => j.done)
        .map((j) => ({
          id: j.id,
          ts: j.finishedAt || j.startedAt || 0,
        }))
        .sort((a, b) => b.ts - a.ts);
      if (entries.length <= maxKeep) return 0;
      let removed = 0;
      for (const stale of entries.slice(maxKeep)) {
        this.jobs.delete(stale.id);
        for (const ext of ['.jsonl', '.last.txt', '.meta.json']) {
          try {
            fs.rmSync(path.join(this.jobsDir, `${stale.id}${ext}`), { force: true });
          } catch {}
        }
        removed++;
      }
      return removed;
    } catch {
      return 0;
    }
  }

  resolveCodexBinary(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && this.cachedBinary && now - this.cachedBinaryAt < 60_000) {
      if (fs.existsSync(this.cachedBinary)) {
        return this.cachedBinary;
      }
    }

    const candidates = [];
    if (process.env.CODEX_BIN) {
      candidates.push(process.env.CODEX_BIN);
    }
    if (PORTABLE_PATHS.portableCodexBin) {
      candidates.push(PORTABLE_PATHS.portableCodexBin);
    }

    const pathLookup =
      process.platform === 'win32'
        ? execQuick('where.exe', ['codex'])
        : execQuick('which', ['codex']);
    if (pathLookup) {
      for (const line of pathLookup.split(/\r?\n/)) {
        if (line.trim()) candidates.push(line.trim());
      }
    }

    if (process.platform === 'win32') {
      const psCmd =
        '(Get-AppxPackage -Name "OpenAI.Codex" | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation';
      const installLoc =
        execQuick('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCmd]) ||
        execQuick('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', psCmd]);
      if (installLoc) {
        candidates.push(path.join(installLoc, 'app', 'resources', 'codex.exe'));
        candidates.push(path.join(installLoc, 'codex.exe'));
      }

      const cfgPath = path.join(os.homedir(), '.codex', 'config.toml');
      try {
        const cfg = fs.readFileSync(cfgPath, 'utf8');
        const m = cfg.match(/CODEX_CLI_PATH\s*=\s*['"]([^'"]+)['"]/);
        if (m && m[1]) candidates.push(m[1]);
      } catch {}

      if (process.env.APPDATA) {
        candidates.push(path.join(process.env.APPDATA, 'npm', 'codex.cmd'));
      }
      candidates.push(path.join(os.homedir(), '.cargo', 'bin', 'codex.exe'));
    }

    for (const candidate of candidates) {
      try {
        if (candidate && fs.existsSync(candidate)) {
          this.cachedBinary = candidate;
          this.cachedBinaryAt = now;
          return candidate;
        }
      } catch {}
    }

    throw new Error(
      'Unable to locate codex binary. Checked CODEX_BIN, portable runtime, PATH, WindowsApps OpenAI.Codex package, and ~/.codex/config.toml.'
    );
  }

  checkHealth() {
    let binary = null;
    let version = null;
    let binaryError = null;
    try {
      binary = this.resolveCodexBinary(true);
      version = execQuick(binary, ['--version']);
    } catch (err) {
      binaryError = err.message;
    }

    const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    const authExists = fs.existsSync(path.join(codexHome, 'auth.json'));
    const { catalogPath, catalog } = this._readModelCatalog();

    let defaultModelEntry = null;
    if (catalog && Array.isArray(catalog.models)) {
      const found = catalog.models.find((m) => m.slug === DEFAULT_MODEL);
      if (found) {
        defaultModelEntry = {
          slug: found.slug,
          context_window: found.context_window,
          auto_compact_token_limit: found.auto_compact_token_limit,
          supported_reasoning_levels: (found.supported_reasoning_levels || []).map((r) => r.effort),
        };
      }
    }
    if (!defaultModelEntry && KNOWN_MODEL_SPECS[DEFAULT_MODEL]) {
      defaultModelEntry = {
        slug: DEFAULT_MODEL,
        context_window: KNOWN_MODEL_SPECS[DEFAULT_MODEL].context_window,
        auto_compact_token_limit: null,
        supported_reasoning_levels: KNOWN_MODEL_SPECS[DEFAULT_MODEL].supported_reasoning_levels,
        source: 'builtin_fallback_until_first_login',
      };
    }

    const recentJobs = this.listJobs(10);
    return {
      ok: Boolean(binary && version),
      version: '1.1.0-luna',
      portable_root: PORTABLE_PATHS.portableRoot,
      codex_home: codexHome,
      auth_configured: authExists,
      codex_binary: binary,
      codex_version: version,
      binary_error: binaryError,
      defaults: {
        model: DEFAULT_MODEL,
        profile: DEFAULT_PROFILE,
        reasoning_effort: DEFAULT_REASONING_EFFORT,
        reasoning_summary: 'none',
        approval_policy: DEFAULT_APPROVAL_POLICY,
        sandbox: DEFAULT_SANDBOX,
        max_concurrency: DEFAULT_MAX_CONCURRENCY,
        session_mode: 'auto',
        lean_mode: true,
        strict_guard: true,
        allow_destructive: false,
        auto_revert_violations: true,
        max_commands: DEFAULT_MAX_COMMANDS,
        worker_timeout_sec: DEFAULT_WORKER_TIMEOUT_SEC,
        max_identical_fail_retries: DEFAULT_MAX_IDENTICAL_FAILS,
        auto_rotate_tokens: DEFAULT_AUTO_ROTATE_TOKENS,
        lane_idle_minutes: DEFAULT_LANE_IDLE_MINUTES,
      },
      supervision: {
        env_file: PORTABLE_PATHS.envFilePath,
        dev_hours: DEFAULT_DEV_HOURS,
        dev_minutes: DEFAULT_DEV_MINUTES,
        check_interval_minutes: DEFAULT_CHECK_INTERVAL_MINUTES,
        check_interval_sec: DEFAULT_CHECK_INTERVAL_SEC,
        max_control_cycles: DEFAULT_MAX_CONTROL_CYCLES,
        worker_timeout_sec: DEFAULT_WORKER_TIMEOUT_SEC,
      },
      catalog_check: {
        catalog_path: catalogPath,
        default_model_available: Boolean(defaultModelEntry),
        model_info: defaultModelEntry,
      },
      prompt_assets: {
        worker_instructions_exists: fs.existsSync(this.workerInstructionsPath),
        worker_instructions_hash: fileHashShort(this.workerInstructionsPath),
        output_schema_exists: fs.existsSync(this.outputSchemaPath),
        output_schema_hash: fileHashShort(this.outputSchemaPath),
      },
      data_dir: this.dataDir,
      cached_lanes: this.listLanes(),
      active_jobs: recentJobs.filter((j) => j.status === 'running').length,
      recent_jobs: recentJobs,
    };
  }

  listLanes(cwdFilter = null) {
    const normFilter = cwdFilter ? normalizeCwdKey(cwdFilter) : null;
    const now = Date.now();
    const out = [];
    for (const lane of this.lanes.values()) {
      if (normFilter && normalizeCwdKey(lane.cwd) !== normFilter) continue;
      const ctxWin = KNOWN_MODEL_SPECS[lane.model]?.context_window || DEFAULT_CONTEXT_WINDOW;
      out.push({
        lane_key: lane.lane_key,
        lane: lane.lane,
        cwd: lane.cwd,
        model: lane.model,
        reasoning_effort: lane.reasoning_effort,
        sandbox: lane.sandbox,
        thread_id: lane.thread_id,
        turns: lane.turns || 0,
        last_context_tokens: lane.last_context_tokens || 0,
        context_used_pct: round1((100 * (lane.last_context_tokens || 0)) / ctxWin),
        last_call_cache_hit_pct: lane.last_call_cache_hit_pct ?? null,
        idle_minutes: round1((now - (lane.last_used_at || now)) / 60_000),
        busy: this.activeLanes.has(lane.lane_key),
        last_status: lane.last_status || null,
      });
    }
    return out.sort((a, b) => a.idle_minutes - b.idle_minutes);
  }

  manageCache({ action = 'status', cwd = null, lane = null, max_idle_minutes = null }) {
    if (action === 'status') {
      return {
        action: 'status',
        auto_rotate_tokens: DEFAULT_AUTO_ROTATE_TOKENS,
        lane_idle_minutes: DEFAULT_LANE_IDLE_MINUTES,
        lanes: this.listLanes(cwd),
      };
    }

    if (action === 'reset') {
      const normCwd = cwd ? normalizeCwdKey(cwd) : null;
      let removed = 0;
      const skippedBusy = [];
      for (const [key, rec] of [...this.lanes.entries()]) {
        if (normCwd && normalizeCwdKey(rec.cwd) !== normCwd) continue;
        if (lane && rec.lane !== lane) continue;
        if (this.activeLanes.has(key)) {
          skippedBusy.push({ lane_key: key, lane: rec.lane, cwd: rec.cwd });
          continue;
        }
        this.lanes.delete(key);
        removed++;
      }
      this._saveLanes();
      return { action: 'reset', removed, skipped_busy: skippedBusy, remaining: this.lanes.size };
    }

    if (action === 'prune') {
      const idleMin = Number(max_idle_minutes) || DEFAULT_LANE_IDLE_MINUTES;
      const cutoff = Date.now() - idleMin * 60_000;
      let removed = 0;
      for (const [key, rec] of [...this.lanes.entries()]) {
        if (this.activeLanes.has(key)) continue;
        if ((rec.last_used_at || 0) < cutoff || (rec.consecutive_failures || 0) >= 2) {
          this.lanes.delete(key);
          removed++;
        }
      }
      this._saveLanes();
      const jobsPruned = this._prunePersistedJobs(DEFAULT_MAX_PERSISTED_JOBS);
      return {
        action: 'prune',
        removed,
        jobs_pruned: jobsPruned,
        remaining: this.lanes.size,
      };
    }

    throw new Error(`Unknown cache action "${action}". Allowed: status, reset, prune.`);
  }

  _getConfiguredMcpServers() {
    const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    try {
      const cfg = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
      const names = new Set();
      for (const line of cfg.split(/\r?\n/)) {
        const m = line.match(/^\s*\[mcp_servers\.["']?([A-Za-z0-9_-]+)["']?\]/);
        if (m && m[1]) names.add(m[1]);
      }
      return [...names];
    } catch {
      return [];
    }
  }

  _buildArgs({
    invokeMode,
    threadId,
    cwd,
    model,
    reasoningEffort,
    sandbox,
    writableDirs,
    images,
    lastMessagePath,
    useSilentWorkerPrompt,
    enforceStructuredOutput,
    outputSchemaPath,
    leanMode,
    serviceTier,
  }) {
    const args = invokeMode === 'resume' ? ['exec', 'resume'] : ['exec'];

    // Keep ALL model/sandbox/feature/instruction flags 100% IDENTICAL between exec & exec resume
    args.push('-m', model);
    args.push('-c', `model_reasoning_effort="${reasoningEffort}"`);
    args.push('-c', 'model_reasoning_summary="none"');
    args.push('-c', 'hide_agent_reasoning=true');
    args.push('-c', 'suppress_unstable_features_warning=true');
    args.push('-c', 'notify=[]');
    args.push('-c', `approval_policy="${DEFAULT_APPROVAL_POLICY}"`);
    args.push('-c', `sandbox_mode="${sandbox}"`);

    if (serviceTier) {
      args.push('-c', `service_tier="${serviceTier}"`);
    }

    if (leanMode) {
      for (const srv of this._getConfiguredMcpServers()) {
        if (srv === 'browseros-neo' && sandbox === 'danger-full-access') continue;
        args.push('-c', `mcp_servers.${srv}.enabled=false`);
      }
      for (const feat of DISABLED_BLOAT_FEATURES) {
        args.push('--disable', feat);
      }
      for (const feat of ENABLED_LEAN_FEATURES) {
        args.push('--enable', feat);
      }
    }

    if (useSilentWorkerPrompt && fs.existsSync(this.workerInstructionsPath)) {
      args.push('-c', `model_instructions_file="${toTomlPath(this.workerInstructionsPath)}"`);
    }

    if (invokeMode === 'exec') {
      args.push('-C', cwd);
      for (const dir of writableDirs || []) {
        if (dir) args.push('--add-dir', path.resolve(dir));
      }
    }

    args.push('--skip-git-repo-check');
    args.push('--json');
    args.push('-o', lastMessagePath);

    const effectiveSchemaPath = outputSchemaPath || this.outputSchemaPath;
    if (enforceStructuredOutput && fs.existsSync(effectiveSchemaPath)) {
      args.push('--output-schema', effectiveSchemaPath);
    }

    for (const img of images || []) {
      if (img) args.push('-i', path.resolve(img));
    }

    if (invokeMode === 'resume') {
      args.push(threadId);
    }
    args.push('-');
    return args;
  }

  _wrapPrompt(task, { invokeMode, enforceStructuredOutput, allowedPaths, forbiddenPaths }) {
    const lines = [invokeMode === 'resume' ? '[NEXT]' : '[WORK]'];
    if (allowedPaths?.length) {
      lines.push(`ALLOWED_PATHS (STRICT WHITELIST — TOUCH NOTHING ELSE): ${allowedPaths.join(', ')}`);
    }
    if (forbiddenPaths?.length) {
      lines.push(`FORBIDDEN_PATHS (DO NOT TOUCH): ${forbiddenPaths.join(', ')}`);
    }
    lines.push(String(task).trim());
    lines.push(
      enforceStructuredOutput
        ? 'Execute directly without commentary. Obey path boundaries strictly. Final output: schema JSON only.'
        : 'Execute directly without commentary. Obey path boundaries strictly. Output ONLY OK or ERR:<reason>.'
    );
    return lines.join('\n') + '\n';
  }

  normalizeAndValidateBatch(params) {
    const tasks = params?.tasks;
    if (!Array.isArray(tasks) || tasks.length === 0) {
      throw new Error('tasks must be a non-empty array.');
    }
    if (tasks.length > 6) {
      throw new Error('Batch size capped at 6 tasks per call to protect workspace stability.');
    }

    const defaultCwd = params.cwd ? path.resolve(params.cwd) : null;
    const normalized = tasks.map((t, idx) => {
      const cwd = path.resolve(t.cwd || defaultCwd || process.cwd());
      const allowedPaths = Array.isArray(t.allowed_paths) ? t.allowed_paths.filter(Boolean) : [];
      const forbiddenPaths = Array.isArray(t.forbidden_paths)
        ? t.forbidden_paths.filter(Boolean)
        : [];
      return {
        id: String(t.id || `task_${idx + 1}`),
        lane: String(t.lane || `batch-${idx + 1}`),
        cwd,
        cwdKey: normalizeCwdKey(cwd),
        task: t.task,
        allowed_paths: allowedPaths,
        forbidden_paths: forbiddenPaths,
        profile: t.profile || params.profile,
        reasoning_effort: t.reasoning_effort || params.reasoning_effort,
        model: t.model || params.model,
        sandbox: t.sandbox || params.sandbox || DEFAULT_SANDBOX,
        timeout_sec: t.timeout_sec || params.timeout_sec || DEFAULT_WORKER_TIMEOUT_SEC,
        strict_guard: t.strict_guard ?? params.strict_guard ?? true,
        allow_destructive: t.allow_destructive ?? params.allow_destructive ?? false,
        auto_revert_violations: t.auto_revert_violations ?? params.auto_revert_violations,
        max_commands: t.max_commands || params.max_commands,
        max_files_changed: t.max_files_changed || params.max_files_changed,
        session_mode: t.session_mode || params.session_mode || 'auto',
        service_tier: t.service_tier || params.service_tier,
      };
    });

    // Enforce disjoint lane names & disjoint allowed_paths for tasks sharing the same cwd
    for (let i = 0; i < normalized.length; i++) {
      for (let j = i + 1; j < normalized.length; j++) {
        const a = normalized[i];
        const b = normalized[j];
        if (a.cwdKey !== b.cwdKey) continue;
        if (a.lane === b.lane) {
          throw new Error(
            `Batch conflict: tasks "${a.id}" and "${b.id}" share cwd and lane "${a.lane}". Assign distinct lane names.`
          );
        }
        if (a.sandbox !== 'read-only' && b.sandbox !== 'read-only') {
          if (a.allowed_paths.length === 0 || b.allowed_paths.length === 0) {
            throw new Error(
              `Batch safety block: parallel write tasks "${a.id}" and "${b.id}" in the same cwd MUST each declare disjoint allowed_paths.`
            );
          }
          for (const pa of a.allowed_paths) {
            for (const pb of b.allowed_paths) {
              if (patternsOverlap(pa, pb, a.cwd)) {
                throw new Error(
                  `Batch scope overlap between "${a.id}" (${pa}) and "${b.id}" (${pb}). Parallel write lanes must have strictly disjoint allowed_paths.`
                );
              }
            }
          }
        }
      }
    }

    return normalized;
  }

  async runWavePipeline(params, onProgress) {
    return runWavePipelineImpl(this, params, onProgress);
  }

  async runBatch(params, onProgress) {
    const normalized = this.normalizeAndValidateBatch(params);
    const maxConcurrency = Math.min(
      Math.max(Number(params.max_concurrency) || DEFAULT_MAX_CONCURRENCY, 1),
      4
    );
    const batchStartedAt = Date.now();

    const results = new Array(normalized.length);
    let cursor = 0;

    const workerLoop = async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= normalized.length) break;
        const item = normalized[idx];
        // Collect disjoint allowed_paths owned by sibling parallel workers in the same cwd
        const siblingAllowedPaths = normalized
          .filter((other, oIdx) => oIdx !== idx && other.cwdKey === item.cwdKey)
          .flatMap((other) => other.allowed_paths);
        try {
          const report = await this.runTask(
            {
              mode: 'exec',
              cwd: item.cwd,
              task: item.task,
              lane: item.lane,
              model: item.model,
              profile: item.profile,
              reasoning_effort: item.reasoning_effort,
              sandbox: item.sandbox,
              timeout_sec: item.timeout_sec,
              strict_guard: item.strict_guard,
              allow_destructive: item.allow_destructive,
              allowed_paths: item.allowed_paths,
              forbidden_paths: item.forbidden_paths,
              sibling_allowed_paths: siblingAllowedPaths,
              auto_revert_violations: item.auto_revert_violations,
              max_commands: item.max_commands,
              max_files_changed: item.max_files_changed,
              session_mode: item.session_mode,
              service_tier: item.service_tier,
              parent_job_id: params.parent_job_id || null,
              async: false,
            },
            onProgress
              ? (step, msg) => onProgress(step, `[${item.id}] ${msg}`)
              : undefined
          );
          results[idx] = { id: item.id, lane: item.lane, report };
        } catch (err) {
          results[idx] = {
            id: item.id,
            lane: item.lane,
            report: { status: 'failed', errors: [err?.message || String(err)] },
          };
        }
      }
    };

    const workers = [];
    const poolSize = Math.min(maxConcurrency, normalized.length);
    for (let i = 0; i < poolSize; i++) {
      workers.push(workerLoop());
    }
    await Promise.all(workers);

    let completed = 0;
    let failed = 0;
    let guardBlocked = 0;
    let allGuardsPassed = true;
    let totalFilesChanged = 0;

    for (const r of results) {
      const st = r.report?.status;
      if (st === 'completed') completed++;
      else if (st === 'guard_blocked') guardBlocked++;
      else failed++;
      if (r.report?.guard_audit && !r.report.guard_audit.passed) {
        allGuardsPassed = false;
      }
      totalFilesChanged += r.report?.observed_evidence?.files_changed?.length || 0;
    }

    return {
      status: failed === 0 && guardBlocked === 0 && allGuardsPassed ? 'completed' : 'failed',
      summary: {
        total: results.length,
        completed,
        failed,
        guard_blocked: guardBlocked,
        all_guards_passed: allGuardsPassed,
        total_files_changed: totalFilesChanged,
        total_duration_ms: Date.now() - batchStartedAt,
        max_concurrency: poolSize,
      },
      results,
    };
  }

  async runTask(params, onProgress) {
    const requestedMode = params.mode === 'resume' ? 'resume' : 'exec';
    const cwd = path.resolve(params.cwd || process.cwd());
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
      throw new Error(`Working directory does not exist or is not a directory: ${cwd}`);
    }

    const model = String(params.model || DEFAULT_MODEL).trim();
    const reasoningEffort = this.resolveEffort(params);
    const sandbox = String(params.sandbox || DEFAULT_SANDBOX).trim();
    if (!VALID_SANDBOXES.has(sandbox)) {
      throw new Error(
        `Invalid sandbox "${sandbox}". Allowed: ${[...VALID_SANDBOXES].join(', ')}`
      );
    }

    const timeoutSec = Math.min(
      Math.max(Number(params.timeout_sec) || DEFAULT_WORKER_TIMEOUT_SEC, 15),
      3600
    );
    const useSilentWorkerPrompt = params.use_silent_worker_prompt !== false;
    const enforceStructuredOutput = params.enforce_structured_output !== false;
    const outputSchemaPath = params.output_schema_path
      ? path.resolve(params.output_schema_path)
      : this.outputSchemaPath;
    const leanMode = params.lean_mode !== false;
    const strictGuard = params.strict_guard !== false;
    const allowDestructive = Boolean(params.allow_destructive);
    const allowedPaths = Array.isArray(params.allowed_paths)
      ? params.allowed_paths.map((p) => normalizeRelPath(p, cwd)).filter(Boolean)
      : [];
    const forbiddenPaths = Array.isArray(params.forbidden_paths)
      ? params.forbidden_paths.map((p) => normalizeRelPath(p, cwd)).filter(Boolean)
      : [];
    const siblingAllowedPaths = Array.isArray(params.sibling_allowed_paths)
      ? params.sibling_allowed_paths.map((p) => normalizeRelPath(p, cwd)).filter(Boolean)
      : [];
    const hasScopeRules = allowedPaths.length > 0 || forbiddenPaths.length > 0;
    const autoRevertViolations =
      params.auto_revert_violations !== undefined
        ? Boolean(params.auto_revert_violations)
        : hasScopeRules;
    const killOnScopeViolation =
      params.kill_on_scope_violation !== undefined
        ? Boolean(params.kill_on_scope_violation)
        : strictGuard && hasScopeRules;
    const maxCommands = Math.min(
      500,
      Math.max(1, Number(params.max_commands) || DEFAULT_MAX_COMMANDS)
    );
    const maxFilesChanged =
      params.max_files_changed !== undefined && params.max_files_changed !== null
        ? Math.max(1, Number(params.max_files_changed))
        : null;
    const serviceTier = params.service_tier ? String(params.service_tier).trim() : null;

    const isAsync = Boolean(params.async);
    const laneName = String(params.lane || 'default').trim() || 'default';
    const sessionMode = params.fresh_session
      ? 'fresh'
      : String(params.session_mode || 'auto').trim().toLowerCase();
    const autoRotateTokens = Math.max(
      32_000,
      Number(params.auto_rotate_tokens) || DEFAULT_AUTO_ROTATE_TOKENS
    );

    const laneKey = this._computeLaneKey({
      cwd,
      lane: laneName,
      model,
      reasoningEffort,
      sandbox,
      useSilentWorkerPrompt,
      enforceStructuredOutput,
      outputSchemaPath,
      leanMode,
      serviceTier,
    });

    let invokeMode = requestedMode;
    let targetThreadId = params.thread_id || null;
    let threadReused = false;
    let autoRotatedReason = null;

    if (requestedMode === 'resume') {
      if (!targetThreadId) {
        throw new Error('thread_id is required for codex_resume.');
      }
      threadReused = true;
    } else {
      if (this.activeLanes.has(laneKey)) {
        const busyId = this.activeLanes.get(laneKey);
        throw new Error(
          `Cache lane "${laneName}" for ${cwd} is busy with running job ${busyId}. Poll with codex_job_status(job_id="${busyId}") or pass a distinct lane (e.g. lane="worker-2") for parallel execution.`
        );
      }

      const existingLane = this.lanes.get(laneKey);
      if (sessionMode === 'auto' && existingLane?.thread_id) {
        const idleMs = Date.now() - (existingLane.last_used_at || 0);
        const maxIdleMs = DEFAULT_LANE_IDLE_MINUTES * 60_000;
        if ((existingLane.consecutive_failures || 0) >= 2) {
          autoRotatedReason = 'error_recovery';
        } else if ((existingLane.last_context_tokens || 0) >= autoRotateTokens) {
          autoRotatedReason = `context_limit(${existingLane.last_context_tokens}>=${autoRotateTokens})`;
        } else if (idleMs > maxIdleMs) {
          autoRotatedReason = `idle_expired(${Math.round(idleMs / 60_000)}m>${DEFAULT_LANE_IDLE_MINUTES}m)`;
        } else {
          invokeMode = 'resume';
          targetThreadId = existingLane.thread_id;
          threadReused = true;
        }
      } else if (sessionMode === 'fresh' && existingLane?.thread_id) {
        autoRotatedReason = 'explicit_fresh';
      }
    }

    if (targetThreadId && this.activeThreads.has(targetThreadId)) {
      const busyId = this.activeThreads.get(targetThreadId);
      throw new Error(
        `Thread ${targetThreadId} is already busy with running job ${busyId}. Wait for completion before resuming.`
      );
    }

    const spawnOpts = {
      requestedMode,
      invokeMode,
      targetThreadId,
      threadReused,
      autoRotatedReason,
      laneName,
      laneKey,
      cwd,
      model,
      reasoningEffort,
      sandbox,
      writableDirs: params.writable_dirs,
      images: params.images,
      task: params.task,
      timeoutSec,
      isAsync,
      parentJobId: params.parent_job_id || null,
      useSilentWorkerPrompt,
      enforceStructuredOutput,
      outputSchemaPath,
      leanMode,
      serviceTier,
      guardConfig: {
        strictGuard,
        allowDestructive,
        allowedPaths,
        forbiddenPaths,
        siblingAllowedPaths,
        autoRevertViolations,
        killOnScopeViolation,
        maxCommands,
        maxFilesChanged,
      },
    };

    const report = await this._spawnAndRun(spawnOpts, onProgress);

    // Transparent recovery if a persisted auto-reused thread no longer exists on disk
    if (
      !isAsync &&
      requestedMode === 'exec' &&
      threadReused &&
      report.status === 'failed' &&
      report.observed_evidence?.commands_executed?.length === 0 &&
      /not found|no recorded session|invalid thread|corrupt|rollout/i.test(
        `${report.errors.join(' ')} ${report.stderr_tail || ''}`
      )
    ) {
      this.lanes.delete(laneKey);
      this._saveLanes();
      return await this._spawnAndRun(
        {
          ...spawnOpts,
          invokeMode: 'exec',
          targetThreadId: null,
          threadReused: false,
          autoRotatedReason: 'stale_thread_recovered',
        },
        onProgress
      );
    }

    return report;
  }

  _triggerGuardKill(job, reason, offendingCommand = null) {
    if (job.done || job.guardState.blockedReason) return;
    job.guardState.blockedReason = reason;
    job.guardState.offendingCommand = offendingCommand
      ? truncateText(offendingCommand, 300)
      : null;
    job.status = 'guard_blocked';
    job.errors.push(`GUARD BLOCKED: ${reason}`);
    if (job.child?.pid) {
      killProcessTree(job.child.pid);
    }
  }

  _checkPathViolation(relPath, guardConfig, cwd) {
    const norm = normalizeRelPath(relPath, cwd);
    if (!norm) return null;
    if (norm.startsWith('..')) {
      return { path: norm, reason: 'outside_workspace_root' };
    }
    if (guardConfig.forbiddenPaths.length > 0 && pathMatchesAny(norm, guardConfig.forbiddenPaths, cwd)) {
      return { path: norm, reason: 'matches_forbidden_paths' };
    }
    if (guardConfig.allowedPaths.length > 0 && !pathMatchesAny(norm, guardConfig.allowedPaths, cwd)) {
      return { path: norm, reason: 'outside_allowed_paths' };
    }
    return null;
  }

  _collectOverlappingSiblingPaths(job) {
    const patterns = new Set(job.guardConfig?.siblingAllowedPaths || []);
    const myStart = job.startedAt || 0;
    const myEnd = job.finishedAt || Date.now();
    const myCwdKey = job.cwdKey || normalizeCwdKey(job.cwd);

    for (const other of this.jobs.values()) {
      if (other.id === job.id) continue;
      const otherCwd = other.cwd || other.persistedReport?.cwd;
      if (!otherCwd || normalizeCwdKey(otherCwd) !== myCwdKey) continue;

      const otherStart = other.startedAt ?? 0;
      const otherEnd = other.done ? (other.finishedAt ?? 0) : Date.now();
      if (!otherStart || !otherEnd) continue;

      // Include any job overlapping in time (with 1.5s slack for filesystem mtime skew)
      if (otherStart <= myEnd + 1500 && otherEnd + 1500 >= myStart) {
        const otherAllowed =
          other.guardConfig?.allowedPaths ||
          other.persistedReport?.guard_audit?.allowed_paths ||
          [];
        for (const p of otherAllowed) {
          if (p) patterns.add(p);
        }
        for (const ev of other.observedFileEvents || []) {
          const rel = normalizeRelPath(ev.path, job.cwd);
          if (rel) patterns.add(rel);
        }
      }
    }

    return [...patterns];
  }

  _auditAndEnforcePostRunScope(job) {
    const gc = job.guardConfig;
    const gs = job.guardState;

    // Collect all observed file mutations from git/fs snapshot + JSONL file_change events
    const changedEntries = new Map();
    for (const ev of job.observedFileEvents || []) {
      const rel = normalizeRelPath(ev.path, job.cwd);
      if (rel) changedEntries.set(rel, { path: rel, kind: ev.kind, source: 'event' });
    }

    let gitDelta = [];
    let gitDiffStat = null;
    if (job.afterGit) {
      const g = diffGitStates(job.beforeGit, job.afterGit, job.cwd);
      gitDelta = g.delta;
      gitDiffStat = g.diffStat;
      for (const entry of gitDelta) {
        const code = entry.slice(0, 2).trim();
        const p = normalizeRelPath(entry.replace(/^[A-Z? ]+\s+/, '').trim(), job.cwd);
        if (p) {
          changedEntries.set(p, {
            path: p,
            kind: code === '??' ? 'created' : code || 'changed',
            source: 'git',
            gitCode: code,
          });
        }
      }
    } else if (job.beforeFs && job.afterFs) {
      for (const ch of diffFsSnapshots(job.beforeFs, job.afterFs)) {
        const rel = normalizeRelPath(ch.path, job.cwd);
        if (rel) {
          changedEntries.set(rel, { path: rel, kind: ch.kind, source: 'fs' });
        }
      }
    }

    const violations = [];
    const autoReverted = [];
    const ignoredSiblingPaths = [];
    const ignoredTransientFiles = [];
    const ownEventPaths = new Set(
      (job.observedFileEvents || []).map((ev) => comparePathStr(normalizeRelPath(ev.path, job.cwd)))
    );
    const effectiveSiblingPaths = this._collectOverlappingSiblingPaths(job);

    for (const [key, item] of [...changedEntries.entries()]) {
      const isOwnEvent = ownEventPaths.has(comparePathStr(item.path));
      const inOwnAllowed =
        gc.allowedPaths.length > 0 && pathMatchesAny(item.path, gc.allowedPaths, job.cwd);

      // Ignore OS/Office/runtime transient lock & temp files unless explicitly allowed
      if (!isOwnEvent && !inOwnAllowed && isTransientTempPath(item.path)) {
        changedEntries.delete(key);
        ignoredTransientFiles.push(item.path);
        continue;
      }

      // Ignore concurrent git/fs deltas owned by an overlapping sibling lane (batch or async exec)
      if (
        item.source !== 'event' &&
        !isOwnEvent &&
        !inOwnAllowed &&
        effectiveSiblingPaths.length > 0 &&
        pathMatchesAny(item.path, effectiveSiblingPaths, job.cwd)
      ) {
        changedEntries.delete(key);
        ignoredSiblingPaths.push(item.path);
        continue;
      }

      const v = this._checkPathViolation(item.path, gc, job.cwd);
      if (!v) continue;
      violations.push({ path: item.path, kind: item.kind, reason: v.reason });

      if (gc.autoRevertViolations) {
        const abs = path.resolve(job.cwd, item.path);
        const insideWorkspace = !path.relative(job.cwd, abs).startsWith('..');
        if (!insideWorkspace) continue;

        if (job.afterGit) {
          const wasDirtyBefore = job.beforeGit?.statusMap?.has(item.path);
          if (!wasDirtyBefore) {
            if (item.gitCode === '??' || item.kind === 'created') {
              try {
                fs.rmSync(abs, { recursive: true, force: true });
                autoReverted.push({ path: item.path, action: 'deleted_untracked' });
              } catch {}
            } else {
              const res = execQuick('git', ['checkout', '--', item.path], { cwd: job.cwd });
              if (res !== null) {
                autoReverted.push({ path: item.path, action: 'git_checkout_restored' });
              }
            }
          }
        } else if (item.kind === 'created') {
          try {
            fs.rmSync(abs, { recursive: true, force: true });
            autoReverted.push({ path: item.path, action: 'deleted_created' });
          } catch {}
        }
      }
    }

    // Re-capture post-revert git/fs state if we reverted anything so observed_evidence reflects true final disk state
    if (autoReverted.length > 0) {
      if (job.afterGit) {
        job.afterGit = captureGitState(job.cwd);
        const g = diffGitStates(job.beforeGit, job.afterGit, job.cwd);
        gitDelta = g.delta;
        gitDiffStat = g.diffStat;
      } else if (job.beforeFs) {
        job.afterFs = captureFsSnapshot(job.cwd);
      }
      for (const rev of autoReverted) {
        changedEntries.delete(rev.path);
      }
    }

    let maxFilesExceeded = false;
    if (gc.maxFilesChanged && changedEntries.size > gc.maxFilesChanged) {
      maxFilesExceeded = true;
      violations.push({
        path: '*',
        kind: 'count',
        reason: `max_files_changed_exceeded(${changedEntries.size}>${gc.maxFilesChanged})`,
      });
    }

    gs.scopeViolations = violations;
    gs.autoRevertedFiles = autoReverted;
    gs.ignoredSiblingPaths = ignoredSiblingPaths;
    gs.ignoredTransientFiles = ignoredTransientFiles;
    gs.maxFilesExceeded = maxFilesExceeded;
    gs.passed =
      !gs.blockedReason && !gs.loopDetected && violations.length === 0 && !maxFilesExceeded;

    if (!gs.passed && job.status === 'completed') {
      job.status = 'guard_blocked';
      if (!gs.blockedReason && violations.length > 0) {
        gs.blockedReason = `Scope violation on ${violations.length} path(s): ${violations
          .map((v) => `${v.path} (${v.reason})`)
          .join(', ')}`;
        job.errors.push(`GUARD BLOCKED: ${gs.blockedReason}`);
      }
    }

    job.finalFilesChanged = [...changedEntries.values()].map(({ path: p, kind }) => ({
      path: p,
      kind,
    }));
    job.finalGitDelta = gitDelta;
    job.finalGitDiffStat = gitDiffStat;
  }

  async _spawnAndRun(opts, onProgress) {
    const binary = this.resolveCodexBinary();
    const jobId = `cx_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const logPath = path.join(this.jobsDir, `${jobId}.jsonl`);
    const lastMessagePath = path.join(this.jobsDir, `${jobId}.last.txt`);
    const metaPath = path.join(this.jobsDir, `${jobId}.meta.json`);

    const beforeGit = captureGitState(opts.cwd);
    const beforeFs = beforeGit ? null : captureFsSnapshot(opts.cwd);

    const args = this._buildArgs({
      invokeMode: opts.invokeMode,
      threadId: opts.targetThreadId,
      cwd: opts.cwd,
      model: opts.model,
      reasoningEffort: opts.reasoningEffort,
      sandbox: opts.sandbox,
      writableDirs: opts.writableDirs,
      images: opts.images,
      lastMessagePath,
      useSilentWorkerPrompt: opts.useSilentWorkerPrompt,
      enforceStructuredOutput: opts.enforceStructuredOutput,
      outputSchemaPath: opts.outputSchemaPath,
      leanMode: opts.leanMode,
      serviceTier: opts.serviceTier,
    });

    const promptText = this._wrapPrompt(opts.task, {
      invokeMode: opts.invokeMode,
      enforceStructuredOutput: opts.enforceStructuredOutput,
      allowedPaths: opts.guardConfig.allowedPaths,
      forbiddenPaths: opts.guardConfig.forbiddenPaths,
    });

    const job = {
      id: jobId,
      parentJobId: opts.parentJobId || null,
      mode: opts.invokeMode,
      laneName: opts.laneName,
      laneKey: opts.laneKey,
      threadReused: opts.threadReused,
      autoRotatedReason: opts.autoRotatedReason,
      cwd: opts.cwd,
      cwdKey: normalizeCwdKey(opts.cwd),
      model: opts.model,
      reasoningEffort: opts.reasoningEffort,
      sandbox: opts.sandbox,
      binary,
      logPath,
      lastMessagePath,
      metaPath,
      threadId: opts.targetThreadId || null,
      status: 'running',
      startedAt: Date.now(),
      lastEventAt: Date.now(),
      finishedAt: null,
      exitCode: null,
      signal: null,
      beforeGit,
      beforeFs,
      afterGit: null,
      afterFs: null,
      gitRepo: Boolean(beforeGit),
      fsSnapshotTruncated: Boolean(beforeFs?.truncated),
      finalFilesChanged: null,
      finalGitDelta: [],
      finalGitDiffStat: null,
      observedCommands: [],
      observedFileEvents: [],
      activeCommand: null,
      eventCount: 0,
      lastAgentMessage: null,
      usage: null,
      rolloutStats: null,
      errors: [],
      stderrTail: '',
      child: null,
      timeoutTimer: null,
      done: false,
      waiters: [],
      enforceStructuredOutput: opts.enforceStructuredOutput,
      trackLane: opts.requestedMode === 'exec',
      guardConfig: opts.guardConfig,
      guardState: {
        passed: true,
        blockedReason: null,
        offendingCommand: null,
        scopeViolations: [],
        autoRevertedFiles: [],
        ignoredSiblingPaths: [],
        ignoredTransientFiles: [],
        maxFilesExceeded: false,
        loopDetected: false,
        lastFailedCmd: null,
        identicalFailStreak: 0,
      },
    };

    if (job.trackLane) {
      this.activeLanes.set(opts.laneKey, jobId);
    }
    if (job.threadId) {
      this.activeThreads.set(job.threadId, jobId);
    }

    const logStream = fs.createWriteStream(logPath, { flags: 'a', encoding: 'utf8' });

    const child = spawn(binary, args, {
      cwd: opts.cwd,
      env: { ...process.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    job.child = child;
    this.jobs.set(jobId, job);

    child.stdin.on('error', () => {});
    child.stdin.end(promptText, 'utf8');

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      logStream.write(line + '\n');
      job.eventCount++;
      job.lastEventAt = Date.now();
      this._handleJsonlLine(job, line, onProgress);
    });

    child.stderr.on('data', (chunk) => {
      const s = chunk.toString('utf8');
      job.stderrTail = (job.stderrTail + s).slice(-8192);
    });

    const finalize = (status, exitCode, signal) => {
      if (job.done) return;
      job.done = true;
      job.finishedAt = Date.now();
      job.exitCode = exitCode;
      job.signal = signal || null;
      job.activeCommand = null;

      if (job.timeoutTimer) {
        clearTimeout(job.timeoutTimer);
        job.timeoutTimer = null;
      }

      if (job.trackLane && this.activeLanes.get(job.laneKey) === jobId) {
        this.activeLanes.delete(job.laneKey);
      }
      if (job.threadId && this.activeThreads.get(job.threadId) === jobId) {
        this.activeThreads.delete(job.threadId);
      }

      if (job.status === 'running') {
        job.status = status;
      }

      job.afterGit = captureGitState(opts.cwd);
      job.afterFs = job.afterGit ? null : captureFsSnapshot(opts.cwd);
      if (job.afterFs?.truncated) {
        job.fsSnapshotTruncated = true;
      }

      // Run post-execution scope cage audit & auto-revert unauthorized mutations
      this._auditAndEnforcePostRunScope(job);

      try {
        if (fs.existsSync(lastMessagePath)) {
          const fileMsg = fs.readFileSync(lastMessagePath, 'utf8').trim();
          if (fileMsg) job.lastAgentMessage = fileMsg;
        }
      } catch {}

      if (job.threadId) {
        job.rolloutStats = readRolloutCacheStats(
          job.threadId,
          this._getModelContextWindow(job.model)
        );
      }

      this._updateLaneAfterJob(job);
      this._prunePersistedJobs(DEFAULT_MAX_PERSISTED_JOBS);

      try {
        logStream.end();
      } catch {}

      const report = this.buildJobReport(job);
      try {
        fs.writeFileSync(metaPath, JSON.stringify(report, null, 2), 'utf8');
      } catch {}
      job.persistedReport = report;

      for (const resolve of job.waiters) {
        resolve(report);
      }
      job.waiters = [];
    };

    job.timeoutTimer = setTimeout(() => {
      if (!job.done) {
        job.status = 'timed_out';
        job.errors.push(`Timed out after ${opts.timeoutSec}s; worker process tree terminated.`);
        killProcessTree(child.pid);
        finalize('timed_out', -1, 'TIMEOUT');
      }
    }, opts.timeoutSec * 1000);
    job.timeoutTimer.unref();

    child.on('error', (err) => {
      job.errors.push(`Failed to spawn Codex binary: ${err.message}`);
      finalize('failed', -1, null);
    });

    child.on('close', (code, signal) => {
      const ok = code === 0 && job.errors.length === 0;
      finalize(ok ? 'completed' : 'failed', code, signal);
    });

    if (opts.isAsync) {
      return {
        job_id: jobId,
        thread_id: job.threadId,
        lane: job.laneName,
        thread_reused: job.threadReused,
        auto_rotated_reason: job.autoRotatedReason,
        status: 'running',
        model: job.model,
        reasoning_effort: job.reasoningEffort,
        sandbox: job.sandbox,
        cwd: job.cwd,
        guard_config: {
          strict_guard: opts.guardConfig.strictGuard,
          allowed_paths: opts.guardConfig.allowedPaths,
          forbidden_paths: opts.guardConfig.forbiddenPaths,
          max_commands: opts.guardConfig.maxCommands,
        },
        log_path: logPath,
      };
    }

    return await this.waitForJob(jobId, opts.timeoutSec + 5);
  }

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

        // Consecutive identical failing command spin-loop breaker
        if (gc.strictGuard) {
          const normCmd = cmdStr.replace(/\s+/g, ' ').trim();
          if (typeof exitCode === 'number' && exitCode !== 0) {
            if (gs.lastFailedCmd === normCmd) {
              gs.identicalFailStreak++;
            } else {
              gs.lastFailedCmd = normCmd;
              gs.identicalFailStreak = 1;
            }
            if (gs.identicalFailStreak >= DEFAULT_MAX_IDENTICAL_FAILS) {
              gs.loopDetected = true;
              this._triggerGuardKill(
                job,
                `Spin-loop detected: identical failing command repeated ${gs.identicalFailStreak} times without progress`,
                cmdStr
              );
              return;
            }
          } else {
            gs.lastFailedCmd = null;
            gs.identicalFailStreak = 0;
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

  cancelJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new Error(`Unknown job_id: ${jobId}`);
    }
    if (job.done) {
      return {
        job_id: jobId,
        cancelled: false,
        reason: `Already finished (${job.persistedReport?.status || job.status}).`,
      };
    }
    if (job.isPipeline) {
      job.cancelled = true;
      job.status = 'cancelled';
      job.errors.push('Cancelled by Master Controller.');
      for (const childJob of this.jobs.values()) {
        if (!childJob.done && childJob.parentJobId === jobId) {
          try {
            this.cancelJob(childJob.id);
          } catch {}
        }
      }
      return {
        job_id: jobId,
        thread_id: job.threadId,
        lane: job.laneName,
        cancelled: true,
        status: 'cancelled',
      };
    }
    job.status = 'cancelled';
    job.errors.push('Cancelled by Master Controller.');
    if (job.child?.pid) {
      killProcessTree(job.child.pid);
    }
    return {
      job_id: jobId,
      thread_id: job.threadId,
      lane: job.laneName,
      cancelled: true,
      status: 'cancelled',
    };
  }

  listJobs(limit = 20) {
    const items = [];
    for (const job of this.jobs.values()) {
      const r = job.persistedReport || this.buildJobReport(job);
      items.push({
        job_id: r.job_id,
        thread_id: r.thread_id,
        lane: r.cache_metrics?.lane || 'default',
        status: r.status,
        model: r.model,
        reasoning_effort: r.reasoning_effort,
        cwd: r.cwd,
        exit_code: r.exit_code,
        duration_ms: r.duration_ms,
        guard_passed: r.guard_audit?.passed ?? true,
        cache_hit_pct: r.cache_metrics?.last_call_cache_hit_pct ?? null,
        commands: r.observed_evidence?.commands_executed?.length ?? 0,
        files_changed: r.observed_evidence?.files_changed?.length ?? 0,
      });
    }
    return items.slice(-limit).reverse();
  }

  buildJobReport(job) {
    if (job.done && job.persistedReport && !job.child) {
      return job.persistedReport;
    }

    const now = Date.now();
    const durationMs = (job.finishedAt || now) - job.startedAt;
    const idleSeconds = round1(Math.max(0, (now - (job.lastEventAt || job.startedAt)) / 1000));
    const filesChanged =
      job.finalFilesChanged ||
      (job.observedFileEvents || []).map(({ path: p, kind }) => ({ path: p, kind }));

    const failedCommandsCount = (job.observedCommands || []).filter(
      (c) => typeof c.exit_code === 'number' && c.exit_code !== 0
    ).length;

    let workerAck = null;
    let structuredOutput = null;
    if (job.lastAgentMessage) {
      try {
        const parsed = JSON.parse(job.lastAgentMessage);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.ok === 'boolean') {
          workerAck = {
            ok: Boolean(parsed.ok),
            err: typeof parsed.err === 'string' ? parsed.err : '',
          };
        } else if (parsed && typeof parsed === 'object') {
          structuredOutput = parsed;
          workerAck = {
            ok: parsed.status === 'COMPLETE',
            err: typeof parsed.summary === 'string' ? parsed.summary : '',
          };
        } else {
          workerAck = { raw: truncateText(job.lastAgentMessage, 300) };
        }
      } catch {
        workerAck = { raw: truncateText(job.lastAgentMessage, 300) };
      }
    }

    const rs = job.rolloutStats;
    const laneRec = job.laneKey ? this.lanes.get(job.laneKey) : null;
    const turnIn = rs ? rs.turn_input_tokens : job.usage?.input_tokens || 0;
    const turnCached = rs ? rs.turn_cached_tokens : job.usage?.cached_input_tokens || 0;
    const turnOut = rs ? rs.turn_output_tokens : job.usage?.output_tokens || 0;
    const turnReason = rs ? rs.turn_reasoning_tokens : job.usage?.reasoning_output_tokens || 0;

    return {
      job_id: job.id,
      thread_id: job.threadId,
      status: job.status,
      model: job.model,
      reasoning_effort: job.reasoningEffort,
      sandbox: job.sandbox,
      cwd: job.cwd,
      exit_code: job.exitCode,
      duration_ms: durationMs,
      events_count: job.eventCount || 0,
      idle_seconds: job.done ? 0 : idleSeconds,
      guard_audit: {
        strict_guard: Boolean(job.guardConfig?.strictGuard),
        passed: Boolean(job.guardState?.passed),
        git_repo: Boolean(job.gitRepo),
        fs_snapshot_truncated: Boolean(job.fsSnapshotTruncated),
        blocked_reason: job.guardState?.blockedReason || null,
        offending_command: job.guardState?.offendingCommand || null,
        allowed_paths: job.guardConfig?.allowedPaths || [],
        forbidden_paths: job.guardConfig?.forbiddenPaths || [],
        scope_violations: job.guardState?.scopeViolations || [],
        auto_reverted_files: job.guardState?.autoRevertedFiles || [],
        ignored_sibling_paths: job.guardState?.ignoredSiblingPaths || [],
        ignored_transient_files: job.guardState?.ignoredTransientFiles || [],
        commands_count: (job.observedCommands || []).length,
        max_commands: job.guardConfig?.maxCommands ?? DEFAULT_MAX_COMMANDS,
        loop_detected: Boolean(job.guardState?.loopDetected),
      },
      observed_evidence: {
        files_changed: filesChanged,
        git_status_delta: job.finalGitDelta || [],
        git_diff_stat: job.finalGitDiffStat || null,
        commands_executed: job.observedCommands || [],
        failed_commands_count: failedCommandsCount,
        active_command: job.activeCommand || null,
      },
      worker_ack: workerAck,
      ...(structuredOutput ? { structured_output: structuredOutput } : {}),
      cache_metrics: {
        lane: job.laneName || 'default',
        thread_reused: Boolean(job.threadReused),
        auto_rotated_reason: job.autoRotatedReason || null,
        turns_on_thread: laneRec?.turns || 1,
        turn_api_calls: rs?.turn_api_calls ?? null,
        turn_input_tokens: turnIn,
        turn_cached_tokens: turnCached,
        turn_cache_hit_pct: turnIn > 0 ? round1((100 * turnCached) / turnIn) : 0,
        last_call_cache_hit_pct: rs?.last_call_cache_hit_pct ?? null,
        last_context_tokens: rs?.last_context_tokens ?? null,
        context_used_pct: rs?.context_used_pct ?? null,
        turn_output_tokens: turnOut,
        turn_reasoning_tokens: turnReason,
      },
      errors: job.errors || [],
      stderr_tail: job.exitCode && job.exitCode !== 0 ? truncateText(job.stderrTail, 1200) : '',
      log_path: job.logPath,
    };
  }

  shutdown() {
    for (const job of this.jobs.values()) {
      if (!job.done && job.child?.pid) {
        killProcessTree(job.child.pid);
      }
    }
  }
}

export {
  checkDangerousCommand,
  isTransientTempPath,
  loadPortableDotEnv,
  pathMatchesAny,
  patternsOverlap,
  resolvePortablePaths,
};
