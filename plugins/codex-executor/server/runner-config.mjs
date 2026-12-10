import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readRuntimeConfig, writeRuntimeConfig } from './config-runtime.mjs';
import { BROWSEROS_AUTONOMOUS_TOOLS, normalizeLocalBrowserEndpoint, normalizeLocalBrowserOrigin } from './browser-policy.mjs';
import { configuredMcpServerUrl } from './codex-profile-guard.mjs';

export const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
export const VALID_SANDBOXES = new Set(['read-only', 'workspace-write', 'danger-full-access']);
export const VALID_APPROVAL_POLICIES = new Set(['never', 'on-request', 'untrusted', 'on-failure']);
export const PROFILE_TO_EFFORT = {
  max: 'max',
  heavy: 'high',
  logic: 'medium',
  worker: 'low',
  fast: 'low',
};
export const EFFORT_TO_PROFILE = {
  max: 'max',
  xhigh: 'heavy',
  high: 'heavy',
  medium: 'logic',
  low: 'worker',
};

export const KNOWN_MODEL_SPECS = {
  'gpt-6-luna': {
    context_window: 272_000,
    supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  'gpt-6.2-sol': {
    context_window: 500_000,
    supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  },
};

export function loadPortableDotEnv(envFilePath) {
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

export function resolvePortablePaths(startFile = fileURLToPath(import.meta.url)) {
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

export const PORTABLE_PATHS = resolvePortablePaths(fileURLToPath(new URL('./codex-runner.mjs', import.meta.url)));
loadPortableDotEnv(PORTABLE_PATHS.envFilePath);
// CODEX_HOME may already point at a role-filtered profile when the MCP server
// starts. Keep the portable source home separate so tester profiles can derive
// their narrowly allowed BrowserOS entry from the canonical config.
const configuredCodexHome = process.env.PORTABLE_CODEX_HOME;
if (configuredCodexHome && fs.existsSync(configuredCodexHome)) {
  PORTABLE_PATHS.portableCodexHome = path.resolve(configuredCodexHome);
}
export const RUNTIME_CONFIG = PORTABLE_PATHS.portableRoot
  ? writeRuntimeConfig(PORTABLE_PATHS.portableRoot, process.env)
  : readRuntimeConfig(process.cwd());
if (!process.env.CODEX_HOME) {
  if (process.env.PORTABLE_CODEX_HOME) {
    process.env.CODEX_HOME = process.env.PORTABLE_CODEX_HOME;
  } else if (PORTABLE_PATHS.portableCodexHome) {
    process.env.CODEX_HOME = PORTABLE_PATHS.portableCodexHome;
  }
}

export function resolveCodexHomeForProfile(profileName, cwd = null, options = {}) {
  if (!['neon-worker', 'neon-readonly', ':danger-full-access'].includes(profileName)) throw new Error(`Unsupported Codex permission profile: ${profileName}`);
  const sourceHome = PORTABLE_PATHS.portableCodexHome || process.env.CODEX_HOME;
  const portableRoot = PORTABLE_PATHS.portableRoot;
  if (profileName === ':danger-full-access') return sourceHome || null;
  const allowedMcpServers = [...new Set(Array.isArray(options.allowedMcpServers) ? options.allowedMcpServers.map(String) : [])].sort();
  const supportedMcpServers = new Set(['codex-worker', 'browseros-neo']);
  if (allowedMcpServers.some((name) => !supportedMcpServers.has(name))) throw new Error('Unsupported MCP server in autonomous Codex profile.');
  const browserOrigin = allowedMcpServers.includes('browseros-neo') ? normalizeLocalBrowserOrigin(options.browserOrigin) : null;
  if (allowedMcpServers.includes('browseros-neo') && !browserOrigin) throw new Error('BrowserOS may only be exposed with an exact loopback browser_origin from the autonomy charter.');
  const browserEndpoint = allowedMcpServers.includes('browseros-neo') ? normalizeLocalBrowserEndpoint(options.browserEndpoint) : null;
  if (allowedMcpServers.includes('browseros-neo')) {
    if (!browserEndpoint) throw new Error('BrowserOS may only be exposed when its MCP endpoint is explicitly bound by preflight.');
    const sourceConfigPath = path.join(sourceHome || '', 'config.toml');
    let sourceConfig = '';
    try { sourceConfig = fs.readFileSync(sourceConfigPath, 'utf8'); } catch {}
    if (normalizeLocalBrowserEndpoint(configuredMcpServerUrl(sourceConfig, 'browseros-neo')) !== browserEndpoint) {
      throw new Error('BrowserOS profile endpoint differs from the endpoint verified by preflight.');
    }
  }
  if (!sourceHome || !portableRoot) {
    if (allowedMcpServers.length) throw new Error('Cannot isolate MCP servers without the portable CODEX_HOME.');
    return sourceHome || null;
  }
  let gitCommonDir = null;
  if (cwd) {
    const result = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd, encoding: 'utf8', timeout: 3000, windowsHide: true });
    if (result.status === 0 && result.stdout.trim()) gitCommonDir = path.resolve(cwd, result.stdout.trim());
  }
  const profileKey = crypto.createHash('sha256')
    .update([gitCommonDir || path.resolve(cwd || portableRoot), profileName, allowedMcpServers.join(','), browserOrigin || '', browserEndpoint || ''].join('\0'))
    .digest('hex').slice(0, 16);
  const targetHome = path.join(portableRoot, '.neon', 'codex-profiles', profileName, profileKey);
  fs.mkdirSync(targetHome, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(path.dirname(targetHome), 0o700); fs.chmodSync(targetHome, 0o700); } catch {}

  const configPath = path.join(sourceHome, 'config.toml');
  if (fs.existsSync(configPath)) {
    const source = fs.readFileSync(configPath, 'utf8');
    const lines = source.split(/\r?\n/);
    const filtered = [];
    let section = '';
    let excludedServer = false;
    let browserServer = false;
    for (const originalLine of lines) {
      const line = originalLine;
      const header = line.match(/^\s*\[\[?([^\]]+)\]\]?\s*(?:#.*)?$/);
      if (header) {
        section = header[1];
        const mcp = section.match(/^mcp_servers\.(?:"([^"]+)"|([^\.]+))/);
        excludedServer = Boolean(mcp && !allowedMcpServers.includes(mcp[1] || mcp[2]));
        browserServer = Boolean(mcp && (mcp[1] || mcp[2]) === 'browseros-neo');
      }
      if (excludedServer || section === 'hooks' || section.startsWith('hooks.')) continue;
      if (browserServer && /^\s*(?:enabled_tools|disabled_tools)\s*=/.test(line)) continue;
      if (header && browserServer) {
        filtered.push(line, `enabled_tools = ${JSON.stringify(BROWSEROS_AUTONOMOUS_TOOLS)}`);
        continue;
      }
      if (!section && /^\s*default_permissions\s*=/.test(line)) {
        filtered.push(`default_permissions = "${profileName}"`);
      } else {
        filtered.push(line);
      }
    }
    let nextConfig = filtered.join('\n');
    if (browserOrigin) {
      const outputLines = [];
      let sectionName = '';
      let sawFeatures = false;
      let sawHookFeature = false;
      for (const line of nextConfig.split('\n')) {
        const header = line.match(/^\s*\[([^\]]+)\]\s*(?:#.*)?$/);
        if (header) {
          if (sectionName === 'features' && !sawHookFeature) outputLines.push('hooks = true');
          sectionName = header[1];
          if (sectionName === 'features') sawFeatures = true;
        }
        if (sectionName === 'features' && /^\s*hooks\s*=/.test(line)) {
          outputLines.push('hooks = true');
          sawHookFeature = true;
        } else outputLines.push(line);
      }
      if (sectionName === 'features' && !sawHookFeature) outputLines.push('hooks = true');
      if (!sawFeatures) outputLines.push('', '[features]', 'hooks = true');
      nextConfig = outputLines.join('\n');
    }
    if (gitCommonDir) {
      const fsSection = `[permissions.${profileName}.filesystem]`;
      if (nextConfig.includes(fsSection)) nextConfig = nextConfig.replace(fsSection, `${fsSection}\n${JSON.stringify(gitCommonDir)} = "read"`);
    }
    const targetConfig = path.join(targetHome, 'config.toml');
    let currentConfig = '';
    try { currentConfig = fs.readFileSync(targetConfig, 'utf8'); } catch {}
    if (currentConfig !== nextConfig) {
      const temporary = `${targetConfig}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, nextConfig, { mode: 0o600 });
      fs.renameSync(temporary, targetConfig);
    }
    try { fs.chmodSync(targetConfig, 0o600); } catch {}
  }

  const hooksPath = path.join(targetHome, 'hooks.json');
  if (browserOrigin) {
    const hookScript = path.join(PORTABLE_PATHS.pluginRoot, 'server', 'browser-origin-hook.mjs');
    const shellQuote = (value) => "'" + String(value).replaceAll("'", "'\\''") + "'";
    const hookCommand = `${shellQuote(process.execPath)} ${shellQuote(hookScript)}`;
    const matcher = '^mcp__browseros-neo__(?:navigate|snapshot|read|grep|tabs)$';
    const hooks = { hooks: {} };
    for (const event of ['PreToolUse', 'PostToolUse']) {
      hooks.hooks[event] = [{ matcher, hooks: [{ type: 'command', command: hookCommand, timeout: 3 }] }];
    }
    fs.writeFileSync(hooksPath, `${JSON.stringify(hooks, null, 2)}\n`, { mode: 0o600 });
    try { fs.chmodSync(hooksPath, 0o600); } catch {}
  } else {
    try { fs.rmSync(hooksPath, { force: true }); } catch {}
  }

  for (const name of ['auth.json', 'models_cache.json']) {
    const source = path.join(sourceHome, name);
    const target = path.join(targetHome, name);
    if (!fs.existsSync(source)) continue;
    try {
      const current = fs.lstatSync(target);
      if (current.isSymbolicLink() && fs.readlinkSync(target) === source) continue;
      fs.rmSync(target, { recursive: true, force: true });
    } catch {}
    try { fs.symlinkSync(source, target); } catch {
      try { fs.copyFileSync(source, target, fs.constants.COPYFILE_FICLONE); fs.chmodSync(target, 0o600); } catch {}
    }
  }
  return targetHome;
}

export const DEFAULT_MODEL = process.env.CODEX_DEFAULT_MODEL || 'gpt-6-luna';
const rawDefaultEffort = String(process.env.CODEX_DEFAULT_REASONING_EFFORT || 'medium')
  .trim()
  .toLowerCase();
export const DEFAULT_REASONING_EFFORT = VALID_EFFORTS.has(rawDefaultEffort) ? rawDefaultEffort : 'medium';
export const DEFAULT_PROFILE = EFFORT_TO_PROFILE[DEFAULT_REASONING_EFFORT] || 'logic';
const rawApprovalPolicy = String(process.env.CODEX_APPROVAL_POLICY || 'never').trim().toLowerCase();
export const DEFAULT_APPROVAL_POLICY = VALID_APPROVAL_POLICIES.has(rawApprovalPolicy)
  ? rawApprovalPolicy
  : 'never';
const rawDefaultSandbox = String(process.env.CODEX_SANDBOX_MODE || 'workspace-write').trim();
export const DEFAULT_SANDBOX = VALID_SANDBOXES.has(rawDefaultSandbox)
  ? rawDefaultSandbox
  : 'workspace-write';
export const DEFAULT_MAX_CONCURRENCY = Math.min(
  4,
  Math.max(1, Number(RUNTIME_CONFIG.CODEX_MAX_CONCURRENCY) || 4)
);
export const DEFAULT_AUTO_ROTATE_TOKENS = Math.max(
  32_000,
  Number(RUNTIME_CONFIG.CODEX_AUTO_ROTATE_TOKENS) || 70_000
);
export const DEFAULT_LANE_IDLE_MINUTES = Math.max(
  5,
  Number(RUNTIME_CONFIG.CODEX_LANE_IDLE_MINUTES) || 45
);
export const DEFAULT_MAX_COMMANDS = Math.min(
  120,
  Math.max(5, Number(RUNTIME_CONFIG.CODEX_DEFAULT_MAX_COMMANDS) || 100)
);
export const DEFAULT_MAX_PERSISTED_JOBS = Math.max(
  50,
  Number(process.env.CODEX_MAX_PERSISTED_JOBS) || 250
);
export const DEFAULT_DEV_HOURS = Math.max(0.25, Number(RUNTIME_CONFIG.NEON_DEV_HOURS) || 6);
export const DEFAULT_CHECK_INTERVAL_MINUTES = Math.max(
  1,
  Number(RUNTIME_CONFIG.NEON_ORCHESTRATOR_INTERVAL_MIN) || 20
);
export const DEFAULT_DEV_MINUTES = Math.max(
  1,
  Number(process.env.NEON_DEV_MINUTES) || Math.round(DEFAULT_DEV_HOURS * 60)
);
export const DEFAULT_CHECK_INTERVAL_SEC = Math.max(
  60,
  Number(process.env.NEON_CHECK_INTERVAL_SEC) || DEFAULT_CHECK_INTERVAL_MINUTES * 60
);
export const DEFAULT_MAX_CONTROL_CYCLES = Math.max(
  1,
  Number(process.env.NEON_MAX_CONTROL_CYCLES) ||
    Math.ceil(DEFAULT_DEV_MINUTES / DEFAULT_CHECK_INTERVAL_MINUTES)
);
export const DEFAULT_WORKER_TIMEOUT_SEC = Math.min(
  1500,
  Math.max(15, Number(RUNTIME_CONFIG.NEON_WORKER_TIMEOUT_SEC) || 1200)
);
export const MAX_NO_PROGRESS_MS = Number(RUNTIME_CONFIG.CODEX_MAX_NO_PROGRESS_SEC || 480) * 1000;
export const DEFAULT_CONTEXT_WINDOW = KNOWN_MODEL_SPECS[DEFAULT_MODEL]?.context_window || 272_000;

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
  runtime_config: RUNTIME_CONFIG,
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
export const DISABLED_BLOAT_FEATURES = [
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

export function buildCodexSessionArgs({
  model = DEFAULT_MODEL,
  reasoningEffort = DEFAULT_REASONING_EFFORT,
  approvalPolicy = DEFAULT_APPROVAL_POLICY,
  autonomousSession = false,
  leanMode = false,
  bypassHookTrust = false,
} = {}) {
  const args = [
    '-m', String(model),
    '-c', 'model_reasoning_effort="' + reasoningEffort + '"',
    '-c', 'model_reasoning_summary="none"',
    '-c', 'hide_agent_reasoning=true',
    '-c', 'suppress_unstable_features_warning=true',
    '-c', 'notify=[]',
    '-c', 'approval_policy="' + approvalPolicy + '"',
  ];
  if (autonomousSession) args.push('-c', 'web_search="disabled"');
  if (bypassHookTrust) args.push('--dangerously-bypass-hook-trust');
  if (leanMode) for (const feature of DISABLED_BLOAT_FEATURES) args.push('--disable', feature);
  return args;
}

export function checkDangerousCommand(command) {
  if (!command || typeof command !== 'string') return null;
  for (const rule of DANGEROUS_COMMAND_RULES) {
    if (rule.re.test(command)) return rule.name;
  }
  return null;
}
export function isNonBypassableCommand(ruleName) {
  return DANGEROUS_COMMAND_RULES.some((rule) => rule.name === ruleName && rule.non_bypassable === true);
}
export const ENABLED_LEAN_FEATURES = [
  'skip_host_skill_discovery',
  'omit_skill_descriptions',
];

export const IGNORED_FS_DIRS = new Set([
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
export const DANGEROUS_COMMAND_RULES = [
  { name: 'git_push_force', re: /\bgit\s+push\b[^\n]*(?:--force(?:-with-lease)?|\s-f\b)/i, non_bypassable: true },
  { name: 'git_push_external', re: /\bgit\s+push\b/i, non_bypassable: true },
  { name: 'git_reset_hard', re: /\bgit\s+reset\s+--hard\b/i },
  { name: 'git_clean_force', re: /\bgit\s+clean\b[^\n]*-[a-z]*f/i },
  { name: 'git_wipe_worktree', re: /\bgit\s+(?:checkout\s+--\s*\.|restore\s+(?:--staged\s+)?\.)(?:\s|$)/i },
  { name: 'git_branch_force_delete', re: /\bgit\s+branch\s+-D\b/ },
  { name: 'rm_rf_dangerous_root', re: /(?:^|[;&|]\s*)(?:sudo\s+)?rm\s+(?:-[a-z]*r[a-z]*f[a-z]*|-[a-z]*f[a-z]*r[a-z]*|-r\s+-f|-f\s+-r)\s+(?:\/|~|\$HOME|\.\.(?:\/|\s|$)|['"]?\.['"]?(?:\s|$))/i },
  { name: 'ps_remove_item_root', re: /\bRemove-Item\b[^\n]*-Recurse[^\n]*-Force[^\n]*\s+['"]?(?:\.|\\|\/|~|\.\.|[A-Za-z]:\\)['"]?(?:\s|$)/i },
  { name: 'win_rd_root', re: /(?:^|[;&|]\s*)(?:rd|rmdir)\s+\/s\s+\/q\s+['"]?(?:\.|\\|\.\.|[A-Za-z]:\\)['"]?(?:\s|$)/i },
  { name: 'sensitive_dotfile_mutation', re: /(?:Set-Content|Add-Content|Out-File|Remove-Item|Move-Item|\brm\s|\bdel\s|\bmv\s|\bcp\s|\btee\s|\bsed\s+-i|>\s*)[^\n]*(?:\.codex|\.ssh|\.aws)[\\/]/i },
  { name: 'remote_pipe_exec', re: /\b(?:curl|wget|iwr|Invoke-WebRequest|Invoke-RestMethod)\b[^\n]*\|\s*(?:sh|bash|pwsh|powershell|iex|Invoke-Expression)\b/i },
  { name: 'package_publish', re: /\b(?:npm|pnpm|yarn)\s+publish\b/i, non_bypassable: true },
  { name: 'external_publish_or_deploy', re: /\bcargo\s+publish\b|\bdocker\s+push\b|\bgh\s+(?:pr\s+(?:create|merge|close)|release\s+create|issue\s+(?:create|comment))\b|\b(?:kubectl\s+(?:apply|delete|scale|rollout\s+restart)|helm\s+(?:upgrade|uninstall)|terraform\s+(?:apply|destroy)|vercel\s+deploy|netlify\s+deploy|fly\s+deploy|wrangler\s+deploy|supabase\s+db\s+push|prisma\s+migrate\s+deploy)\b|\baws\s+(?:s3\s+(?:cp|sync|rm)|cloudformation\s+deploy|lambda\s+update-function-code)\b|\bgcloud\s+(?:run\s+deploy|app\s+deploy)\b/i, non_bypassable: true },
  { name: 'windows_registry_edit', re: /\breg\s+(?:add|delete)\b/i },
  { name: 'linux_disk_format', re: /(?:^|[;&|]\s*)(?:sudo\s+)?(?:mkfs(?:\.[a-z0-9]+)?\b|dd\b[^\n]*\bof=\/dev\/(?:sd|nvme|vd|hd|loop|mmcblk)\w*)/i },
  { name: 'chmod_root_dangerous', re: /(?:^|[;&|]\s*)(?:sudo\s+)?chmod\s+-[a-z]*R[a-z]*\s+(?:0?777|a\+rwx)\s+(?:\/|~|\$HOME)(?:\s|$)/i },
  { name: 'fork_bomb', re: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/ },
  {
    name: 'system_destructive_cmd',
    re: /(?:^|[;&|\r\n'"]\s*)(?:sudo\s+)?(?:shutdown(?:\.exe)?(?=\s+(?:\/[srhatf]|-[srhtP]|now|\+?\d+)|\s*(?:$|['";&|\r\n]))|(?:restart-computer|stop-computer|format-volume|diskpart(?:\.exe)?)(?=\s|$|['";&|\r\n]))/im,
  },
];


