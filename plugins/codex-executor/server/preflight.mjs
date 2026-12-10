import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { auditAiDocs } from './doc-gardener.mjs';
import { isSensitiveKey } from './config-runtime.mjs';
import { readAutonomyCharter } from './autonomy-charter.mjs';
import { inspectProjectProfile } from './project-profile.mjs';
import { PORTABLE_PATHS, resolveCodexHomeForProfile, RUNTIME_CONFIG } from './runner-config.mjs';
import { configuredMcpServers, mcpServerEnabled, validateCodexPermissionProfiles } from './codex-profile-guard.mjs';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000, maxBuffer: 4 * 1024 * 1024 }).trim();
}

function safeCharter(projectDir) {
  if (!fs.existsSync(path.join(projectDir, 'AUTONOMY_CHARTER.json'))) {
    return {
      acceptance_criteria: [],
      verification_commands: {},
      environment: { required_tools: [], min_parallel_workers: 1, browser: 'auto' },
    };
  }
  return readAutonomyCharter(projectDir).normalized;
}

function codexProfilePreflight(projectDir, projectProfile) {
  const sourceHome = PORTABLE_PATHS.portableCodexHome || process.env.CODEX_HOME;
  const sourceConfigPath = sourceHome ? path.join(sourceHome, 'config.toml') : '';
  let sourceConfig = '';
  try { sourceConfig = fs.readFileSync(sourceConfigPath, 'utf8'); } catch {}
  validateCodexPermissionProfiles(sourceConfig);
  const configured = configuredMcpServers(sourceConfig);
  if (!configured.includes('codex-worker') || !mcpServerEnabled(sourceConfig, 'codex-worker')) {
    throw new Error('Preflight: the codex-worker MCP server is missing or disabled in the isolated Codex configuration.');
  }
  if (projectProfile.project.browser_required && (!configured.includes('browseros-neo') || !mcpServerEnabled(sourceConfig, 'browseros-neo'))) {
    throw new Error('Preflight: this project requires BrowserOS Neo, but its MCP server is missing or disabled in the isolated Codex configuration.');
  }

  const binary = process.env.CODEX_BIN || PORTABLE_PATHS.portableCodexBin || path.join(PORTABLE_PATHS.portableRoot || '', 'runtime', 'node_modules', '.bin', 'codex');
  if (!binary || !fs.existsSync(binary)) throw new Error('Preflight: Codex CLI is missing. Run install.sh first.');
  const profiles = [
    { role: 'orchestrator', name: 'neon-readonly', mcp: ['codex-worker'] },
    { role: 'worker', name: 'neon-worker', mcp: [] },
    { role: 'tester', name: 'neon-worker', mcp: projectProfile.project.browser_required ? ['browseros-neo'] : [], browserOrigin: projectProfile.project.browser_origin },
  ];
  const checked = [];
  for (const profile of profiles) {
    let profileHome;
    try { profileHome = resolveCodexHomeForProfile(profile.name, projectDir, { allowedMcpServers: profile.mcp, browserOrigin: profile.browserOrigin }); }
    catch (error) { throw new Error('Preflight: could not construct the ' + profile.role + ' Codex profile: ' + error.message); }
    if (!profileHome) throw new Error('Preflight: CODEX_HOME is missing for the ' + profile.role + ' profile.');
    const result = spawnSync(binary, ['--strict-config', '--version'], {
      cwd: projectDir,
      env: { ...process.env, CODEX_HOME: profileHome },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15_000,
      windowsHide: true,
      maxBuffer: 256 * 1024,
    });
    if (result.status !== 0) {
      throw new Error('Preflight: Codex --strict-config failed for the ' + profile.role + ' profile (exit ' + String(result.status ?? result.signal ?? 'unknown') + ').');
    }
    const auth = spawnSync(binary, ['login', 'status'], {
      cwd: projectDir,
      env: { ...process.env, CODEX_HOME: profileHome },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15_000,
      windowsHide: true,
      maxBuffer: 256 * 1024,
    });
    if (auth.status !== 0) throw new Error('Preflight: Codex authentication is unavailable for the ' + profile.role + ' profile. Run neon-doctor --smoke after repairing the portable login.');
    checked.push({ role: profile.role, profile: profile.name, version: String(result.stdout || '').trim().slice(0, 100) });
  }
  if (projectProfile.project.browser_required) {
    const help = spawnSync(binary, ['exec', '--help'], { cwd: projectDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000, windowsHide: true, maxBuffer: 512 * 1024 });
    if (help.status !== 0 || !`${help.stdout || ''}\n${help.stderr || ''}`.includes('--dangerously-bypass-hook-trust')) {
      throw new Error('Preflight: this Codex CLI cannot load the generated BrowserOS origin guard without manual hook approval. Update Codex before enabling BrowserOS for autonomous testing.');
    }
  }
  return { codex_version: checked[0]?.version || null, profiles_checked: checked.map(({ role, profile }) => ({ role, profile })) };
}

export function runFrameworkPreflight(projectDir, frameworkRoot) {
  const project = fs.realpathSync(projectDir);
  const configPath = path.join(frameworkRoot, '.neon', 'runtime-config.json');
  if (!fs.existsSync(configPath)) throw new Error('Preflight: .neon/runtime-config.json is missing.');
  let config;
  try { config = JSON.parse(fs.readFileSync(configPath, 'utf8')); }
  catch { throw new Error('Preflight: runtime-config.json is invalid JSON.'); }
  if (!config || typeof config !== 'object' || Array.isArray(config) || config.version !== 1 || !Number.isFinite(Number(config.NEON_DEV_HOURS)) || Object.keys(config).some((key) => isSensitiveKey(key))) {
    throw new Error('Preflight: runtime-config.json is invalid or contains a sensitive key.');
  }

  let space;
  try { space = fs.statfsSync(project); }
  catch (error) { throw new Error('Preflight: cannot inspect free disk space: ' + error.message); }
  const freeBytes = Number(space.bavail) * Number(space.bsize);
  if (freeBytes < 1024 ** 3) throw new Error('Preflight: less than 1 GiB free (' + Math.floor(freeBytes / 1024 ** 2) + ' MiB).');
  let tempSpace;
  try { tempSpace = fs.statfsSync(os.tmpdir()); }
  catch (error) { throw new Error('Preflight: cannot inspect temporary-volume free disk space: ' + error.message); }
  const tempFreeBytes = Number(tempSpace.bavail) * Number(tempSpace.bsize);
  if (tempFreeBytes < 1024 ** 3) throw new Error('Preflight: the temporary volume has less than 1 GiB free (' + Math.floor(tempFreeBytes / 1024 ** 2) + ' MiB).');
  if (git(project, ['rev-parse', '--is-inside-work-tree']) !== 'true') throw new Error('Preflight: project is not inside a Git worktree.');

  const trackedFiles = git(project, ['ls-files', '-z']).split('\0').filter(Boolean);
  const trackedSecrets = trackedFiles.filter((file) => {
    const base = path.basename(file).toLowerCase();
    return ((base === '.env' || base.startsWith('.env.')) && base !== '.env.example')
      || /(?:^|\/)(?:credentials?(?:[-_.][^/]*)?|secrets?(?:[-_.][^/]*)?|token(?:[-_.][^/]*)?|service[-_]?account(?:[-_.][^/]*)?)\.(?:json|ya?ml|toml|ini|pem|p12|pfx)$/i.test(file)
      || /(?:^|\/)(?:id_(?:rsa|ed25519)|\.aws|\.ssh|\.config\/gh|\.git-credentials|\.netrc)(?:\/|$)/i.test(file)
      || /\.(?:pem|p12|pfx|key)$/i.test(base) || ['.npmrc', '.pypirc'].includes(base);
  });
  if (trackedSecrets.length) throw new Error('Preflight: secret-bearing files must not be tracked in Git: ' + trackedSecrets.slice(0, 5).join(', ') + '.');

  const stagedPaths = git(project, ['ls-files', '--stage', '-z']).split('\0').filter(Boolean);
  const externalLinks = [];
  for (const entry of stagedPaths) {
    const tab = entry.indexOf('\t');
    if (tab < 0 || !entry.startsWith('120000 ')) continue;
    const relativeLink = entry.slice(tab + 1);
    const link = path.join(project, relativeLink);
    let target;
    try { target = path.resolve(path.dirname(link), fs.readlinkSync(link)); } catch { continue; }
    const relativeTarget = path.relative(project, target);
    if (relativeTarget === '..' || relativeTarget.startsWith('..' + path.sep) || path.isAbsolute(relativeTarget)) externalLinks.push(relativeLink);
  }
  if (externalLinks.length) throw new Error('Preflight: tracked symlinks resolve outside the project root: ' + externalLinks.slice(0, 5).join(', ') + '.');

  const dirty = git(project, ['status', '--porcelain', '--untracked-files=all']).split(/\r?\n/).filter(Boolean).filter((line) => {
    const relative = line.slice(3).replaceAll('\\', '/');
    return !relative.startsWith('.neon/') && relative !== 'docs/ai/.inbox/learnings.jsonl';
  });
  if (dirty.length) throw new Error('Preflight: project Git tree must be clean (' + dirty.slice(0, 5).join(', ') + ').');

  const charter = safeCharter(project);
  const profile = inspectProjectProfile(project, frameworkRoot, charter, config.CODEX_MAX_CONCURRENCY);
  if (profile.project.scan_truncated) {
    throw new Error('Preflight: project profile scan was truncated at its entry or depth limit; split generated/vendor content into an ignored directory or increase the scanner limit before starting autonomy.');
  }
  if (profile.project.browser_mode === 'disabled' && (profile.project.browser_intent || profile.project.browser_detected)) {
    throw new Error('Preflight: environment.browser is disabled, but project manifests or charter checks require browser verification. Resolve the conflict before starting autonomy.');
  }
  if (profile.project.browser_required && !profile.project.browser_origin) {
    throw new Error('Preflight: browser verification requires environment.browser_origin to name the exact local app origin (for example http://127.0.0.1:3000).');
  }
  profile.project.minimum_parallel_workers = Math.max(
    profile.project.minimum_parallel_workers,
    Number(config.NEON_MIN_WORKERS_PER_WAVE) || 1,
  );
  if (profile.missing_tools.length) {
    throw new Error('Preflight: project prerequisites are unavailable: ' + profile.missing_tools.map((item) => item.name + ' (' + item.reason + ')').join(', ') + '.');
  }
  if (profile.project.minimum_parallel_workers > profile.host.effective_max_concurrency) {
    throw new Error('Preflight: charter requires ' + profile.project.minimum_parallel_workers + ' concurrent workers, but this host supports at most ' + profile.host.effective_max_concurrency + ' with the configured CPU and memory limit.');
  }
  const codex = codexProfilePreflight(project, profile);

  const portChecks = [];
  for (const port of [9222, 9010]) {
    let pids = [];
    try {
      pids = execFileSync('lsof', ['-tiTCP:' + port, '-sTCP:LISTEN'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim().split(/\s+/).filter(Boolean);
    } catch {}
    for (const pid of pids) {
      let status = '';
      try { status = execFileSync('ps', ['-o', 'stat=', '-p', pid], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim(); } catch {}
      if (status.startsWith('Z')) throw new Error('Preflight: zombie process ' + pid + ' owns port ' + port + '.');
    }
    portChecks.push({ port, pids });
  }
  const docAudit = auditAiDocs(project, { maxBytes: config.NEON_DOC_MAX_BYTES, indexMaxBytes: config.NEON_DOC_INDEX_MAX_BYTES });
  return {
    ok: true,
    free_bytes: freeBytes,
    temp_free_bytes: tempFreeBytes,
    port_checks: portChecks,
    project_profile: profile,
    codex,
    browser: { required: profile.project.browser_required, origin: profile.project.browser_origin, configured: configuredMcpServers(fs.readFileSync(path.join(PORTABLE_PATHS.portableCodexHome || process.env.CODEX_HOME, 'config.toml'), 'utf8')).includes('browseros-neo') },
    doc_audit: docAudit,
    doc_curation_required: !docAudit.ok,
  };
}

export async function probeBrowserOS(url = process.env.NEON_BROWSEROS_MCP_URL) {
  let endpoint;
  try { endpoint = new URL(url); } catch { return false; }
  if (!['http:', 'https:'].includes(endpoint.protocol)
    || !['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)
    || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) return false;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'neon-preflight', version: '1.0.0' },
        },
      }),
      signal: controller.signal,
    });
    if (response.status !== 200) return false;
    const body = await response.text();
    const payloads = body.split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    if (!payloads.length && body.trim()) payloads.push(body.trim());
    let result = null;
    for (const payload of payloads) {
      try {
        const message = JSON.parse(payload);
        if (message.id === 1 && message.result?.protocolVersion) { result = message.result; break; }
      } catch {}
    }
    if (!result) return false;
    const sessionId = response.headers.get('mcp-session-id');
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': result.protocolVersion,
      ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
    };
    if (sessionId) {
      await fetch(endpoint, {
        method: 'POST', headers,
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        signal: controller.signal,
      }).catch(() => {});
      await fetch(endpoint, { method: 'DELETE', headers, signal: controller.signal }).catch(() => {});
    }
    return true;
  } catch { return false; }
  finally { clearTimeout(timeout); controller.abort(); }
}

function discoverBrowserOSLauncher(projectDir) {
  let project = null;
  try { project = fs.realpathSync(projectDir); } catch {}
  const dirs = new Set([
    ...(process.env.PATH || '').split(path.delimiter).filter(path.isAbsolute),
    path.join(os.homedir(), '.local', 'bin'),
    path.join(os.homedir(), 'Applications'),
    path.join(os.homedir(), 'AppImages'),
    '/opt', '/usr/local/bin', '/usr/bin',
  ]);
  const isProjectPath = (candidate) => {
    if (!project) return false;
    const relative = path.relative(project, candidate);
    return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
  };
  const executable = (candidate) => {
    if (!path.isAbsolute(candidate) || isProjectPath(candidate)) return false;
    try {
      const resolved = fs.realpathSync(candidate);
      return !isProjectPath(resolved) && fs.statSync(resolved).isFile() && (fs.accessSync(resolved, fs.constants.X_OK), true);
    } catch { return false; }
  };
  const names = ['browseros-neo', 'browseros', 'browseros-neon', 'BrowserOS'];
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (executable(candidate)) return candidate;
    }
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!/browseros.*\.AppImage$/i.test(entry.name)) continue;
        const candidate = path.join(dir, entry.name);
        if (executable(candidate)) return candidate;
      }
    } catch {}
  }
  return null;
}

function browserOSLaunchEnvironment() {
  const allowed = new Set([
    'HOME', 'USER', 'LOGNAME', 'PATH', 'SHELL', 'LANG', 'DISPLAY', 'WAYLAND_DISPLAY',
    'XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR', 'XDG_CONFIG_HOME',
    'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'TMPDIR', 'TEMP', 'TMP', 'SYSTEMROOT', 'WINDIR',
  ]);
  return Object.fromEntries(Object.entries(process.env).filter(([key, value]) =>
    value && (allowed.has(key) || /^LC_[A-Z0-9_]+$/.test(key))));
}

export async function ensureBrowserOS({ required, configured, projectDir, url = process.env.NEON_BROWSEROS_MCP_URL, launchBin = process.env.NEON_BROWSEROS_LAUNCH_BIN, timeoutSec = RUNTIME_CONFIG.NEON_BROWSEROS_START_TIMEOUT_SEC } = {}) {
  if (!required) return { required: false, status: 'not_required', launched: false };
  if (!configured) throw new Error('BrowserOS Neo is required by this project but is not configured in the isolated Codex profile.');
  if (!url) throw new Error('BrowserOS Neo is required but NEON_BROWSEROS_MCP_URL is empty.');
  if (await probeBrowserOS(url)) return { required: true, status: 'ready', launched: false };
  launchBin ||= discoverBrowserOSLauncher(projectDir);
  if (launchBin) {
    if (!path.isAbsolute(launchBin) || !fs.existsSync(launchBin)) throw new Error('NEON_BROWSEROS_LAUNCH_BIN must be an existing absolute executable path.');
    try { fs.accessSync(launchBin, fs.constants.X_OK); }
    catch { throw new Error('NEON_BROWSEROS_LAUNCH_BIN is not executable.'); }
    const child = spawn(launchBin, [], { detached: true, stdio: 'ignore', windowsHide: true, env: browserOSLaunchEnvironment() });
    const started = new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    child.unref();
    try { await started; }
    catch (error) { throw new Error('BrowserOS Neo could not be launched: ' + error.message); }
    const deadline = Date.now() + Math.max(5, Number(timeoutSec) || 45) * 1000;
    while (Date.now() < deadline) {
      if (await probeBrowserOS(url)) return { required: true, status: 'ready', launched: true };
      await delay(1000);
    }
    throw new Error('BrowserOS Neo did not expose its MCP endpoint before the startup timeout.');
  }
  throw new Error('BrowserOS Neo is required but offline and no installed launcher was found. Start it, or set NEON_BROWSEROS_LAUNCH_BIN to its executable path.');
}
