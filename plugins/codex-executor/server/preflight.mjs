import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { auditAiDocs } from './doc-gardener.mjs';
import { isSensitiveKey } from './config-runtime.mjs';
import { readAutonomyCharter } from './autonomy-charter.mjs';
import { inspectProjectProfile } from './project-profile.mjs';
import { PORTABLE_PATHS, resolveCodexHomeForProfile, RUNTIME_CONFIG } from './runner-config.mjs';
import { configuredMcpServerUrl, configuredMcpServers, mcpServerEnabled, validateCodexPermissionProfiles } from './codex-profile-guard.mjs';
import { normalizeLocalBrowserEndpoint } from './browser-policy.mjs';
import { redactSecrets } from './process-exec.mjs';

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

export function inspectProjectAdmissibility(projectDir) {
  const project = fs.realpathSync(projectDir);
  if (!fs.statSync(project).isDirectory()) throw new Error('Preflight: project path must be a directory.');
  if (fs.existsSync(path.join(project, '.codex', 'config.toml'))) {
    throw new Error('Preflight: autonomous mode refuses project-local .codex/config.toml because it can override the runtime security profile. Move needed settings to the isolated framework config or remove this file.');
  }
  let insideGit = false;
  try { insideGit = git(project, ['rev-parse', '--is-inside-work-tree']) === 'true'; } catch {}
  if (!insideGit) throw new Error('Preflight: project is not inside a Git worktree. Use neon-project-init SOURCE --isolated-to DESTINATION to prepare a guided copy first.');
  const trackedFiles = git(project, ['ls-files', '-z']).split('\0').filter(Boolean);
  const trackedSecrets = trackedFiles.filter((file) => {
    const base = path.basename(file).toLowerCase();
    return ((base === '.env' || base.startsWith('.env.')) && base !== '.env.example')
      || /(?:^|\/)(?:credentials?(?:[-_.][^/]*)?|secrets?(?:[-_.][^/]*)?|token(?:[-_.][^/]*)?|service[-_]?account(?:[-_.][^/]*)?)\.(?:json|ya?ml|toml|ini|pem|p12|pfx)$/i.test(file)
      || /(?:^|\/)(?:id_(?:rsa|ed25519)|\.aws|\.ssh|\.config\/gh|\.git-credentials|\.netrc)(?:\/|$)/i.test(file)
      || /\.(?:pem|p12|pfx|key)$/i.test(base) || ['.npmrc', '.pypirc'].includes(base);
  });
  if (trackedSecrets.length) throw new Error('Preflight: secret-bearing files must not be tracked in Git: ' + trackedSecrets.slice(0, 5).join(', ') + '.');
  const externalLinks = [];
  for (const entry of git(project, ['ls-files', '--stage', '-z']).split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t');
    if (tab < 0 || !entry.startsWith('120000 ')) continue;
    const relativeLink = entry.slice(tab + 1);
    let target;
    try {
      const targetPath = path.resolve(path.dirname(path.join(project, relativeLink)), fs.readlinkSync(path.join(project, relativeLink)));
      let existing = targetPath;
      const missing = [];
      while (!fs.existsSync(existing) && existing !== path.dirname(existing)) {
        missing.unshift(path.basename(existing));
        existing = path.dirname(existing);
      }
      target = path.resolve(fs.realpathSync(existing), ...missing);
    } catch { continue; }
    const relativeTarget = path.relative(project, target);
    if (relativeTarget === '..' || relativeTarget.startsWith('..' + path.sep) || path.isAbsolute(relativeTarget)) externalLinks.push(relativeLink);
  }
  if (externalLinks.length) throw new Error('Preflight: tracked symlinks resolve outside the project root: ' + externalLinks.slice(0, 5).join(', ') + '.');
  const dirty = git(project, ['status', '--porcelain', '--untracked-files=all']).split(/\r?\n/).filter(Boolean).filter((line) => {
    const relative = line.slice(3).replaceAll('\\', '/');
    return !relative.startsWith('.neon/') && relative !== 'docs/ai/.inbox/learnings.jsonl';
  });
  if (dirty.length) throw new Error('Preflight: project Git tree must be clean (' + dirty.slice(0, 5).join(', ') + '). Use an isolated copy/worktree so existing changes remain untouched.');
  return { project, tracked_file_count: trackedFiles.length };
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
  let browserEndpoint = null;
  if (projectProfile.project.browser_required) {
    const expected = normalizeLocalBrowserEndpoint(process.env.NEON_BROWSEROS_MCP_URL);
    const configuredEndpoint = normalizeLocalBrowserEndpoint(configuredMcpServerUrl(sourceConfig, 'browseros-neo'));
    if (!expected || !configuredEndpoint || configuredEndpoint !== expected) {
      throw new Error('Preflight: browseros-neo MCP URL in the isolated Codex profile must exactly match the loopback NEON_BROWSEROS_MCP_URL endpoint. Correct the endpoint and sync the isolated Codex config.');
    }
    browserEndpoint = expected;
  }

  const binary = process.env.CODEX_BIN || PORTABLE_PATHS.portableCodexBin || path.join(PORTABLE_PATHS.portableRoot || '', 'runtime', 'node_modules', '.bin', 'codex');
  if (!binary || !fs.existsSync(binary)) throw new Error('Preflight: Codex CLI is missing. Run install.sh first.');
  const profiles = [
    { role: 'orchestrator', name: 'neon-readonly', mcp: ['codex-worker'] },
    { role: 'worker', name: 'neon-worker', mcp: [] },
    { role: 'tester', name: 'neon-worker', mcp: projectProfile.project.browser_required ? ['browseros-neo'] : [], browserOrigin: projectProfile.project.browser_origin, browserEndpoint },
  ];
  const checked = [];
  for (const profile of profiles) {
    let profileHome;
    try { profileHome = resolveCodexHomeForProfile(profile.name, projectDir, { allowedMcpServers: profile.mcp, browserOrigin: profile.browserOrigin, browserEndpoint: profile.browserEndpoint }); }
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
  return { codex_version: checked[0]?.version || null, profiles_checked: checked.map(({ role, profile }) => ({ role, profile })), browser_endpoint: browserEndpoint };
}

export function runFrameworkPreflight(projectDir, frameworkRoot) {
  const admission = inspectProjectAdmissibility(projectDir);
  const project = admission.project;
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
  let frameworkSpace;
  try { frameworkSpace = fs.statfsSync(frameworkRoot); }
  catch (error) { throw new Error('Preflight: cannot inspect framework-state volume free space: ' + error.message); }
  const frameworkFreeBytes = Number(frameworkSpace.bavail) * Number(frameworkSpace.bsize);
  if (frameworkFreeBytes < 1024 ** 3) throw new Error('Preflight: the framework-state volume has less than 1 GiB free (' + Math.floor(frameworkFreeBytes / 1024 ** 2) + ' MiB).');
  let tempSpace;
  try { tempSpace = fs.statfsSync(os.tmpdir()); }
  catch (error) { throw new Error('Preflight: cannot inspect temporary-volume free disk space: ' + error.message); }
  const tempFreeBytes = Number(tempSpace.bavail) * Number(tempSpace.bsize);
  if (tempFreeBytes < 1024 ** 3) throw new Error('Preflight: the temporary volume has less than 1 GiB free (' + Math.floor(tempFreeBytes / 1024 ** 2) + ' MiB).');
  const charter = safeCharter(project);
  const profile = inspectProjectProfile(project, frameworkRoot, charter, config.CODEX_MAX_CONCURRENCY);
  if (profile.project.scan_truncated) {
    throw new Error('Preflight: project profile scan was truncated at its entry or depth limit; split generated/vendor content into an ignored directory or increase the scanner limit before starting autonomy.');
  }
  if (profile.project.scan_errors?.length) {
    const entries = profile.project.scan_errors.slice(0, 5).map((item) => `${item.path} (${item.code})`).join(', ');
    throw new Error('Preflight: project profile scan was incomplete because files or manifests could not be read: ' + entries + '.');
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
  if (profile.host.effective_max_concurrency < 1 || profile.project.minimum_parallel_workers > profile.host.effective_max_concurrency) {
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
    framework_free_bytes: frameworkFreeBytes,
    admission,
    temp_free_bytes: tempFreeBytes,
    port_checks: portChecks,
    project_profile: profile,
    codex,
    browser: { required: profile.project.browser_required, origin: profile.project.browser_origin, endpoint: codex.browser_endpoint, configured: configuredMcpServers(fs.readFileSync(path.join(PORTABLE_PATHS.portableCodexHome || process.env.CODEX_HOME, 'config.toml'), 'utf8')).includes('browseros-neo') },
    doc_audit: docAudit,
    doc_curation_required: !docAudit.ok,
  };
}

function qualificationExcluded(projectDir, source) {
  const relative = path.relative(projectDir, source).replaceAll('\\', '/');
  if (!relative) return false;
  const parts = relative.split('/');
  if (parts.some((part) => ['.git', '.neon', '.codex', '.aws', '.ssh'].includes(part))) return true;
  const base = parts.at(-1).toLowerCase();
  if ((base === '.env' || base.startsWith('.env.')) && base !== '.env.example') return true;
  if (['.npmrc', '.pypirc', '.netrc', '.git-credentials'].includes(base)) return true;
  if (/(?:credential|secret|token|service[-_]?account|id_rsa|id_ed25519).*(?:\.json|\.ya?ml|\.toml|\.ini|\.pem|\.p12|\.pfx)$/i.test(base)
    || /\.(?:pem|p12|pfx|key)$/i.test(base)) return true;
  try {
    const stat = fs.lstatSync(source);
    if (stat.isSymbolicLink()) {
      const targetPath = path.resolve(path.dirname(source), fs.readlinkSync(source));
      let existing = targetPath;
      const missing = [];
      while (!fs.existsSync(existing) && existing !== path.dirname(existing)) {
        missing.unshift(path.basename(existing));
        existing = path.dirname(existing);
      }
      const target = path.resolve(fs.realpathSync(existing), ...missing);
      const relativeTarget = path.relative(projectDir, target);
      if (relativeTarget === '..' || relativeTarget.startsWith('..' + path.sep) || path.isAbsolute(relativeTarget)) return true;
    }
  } catch { return true; }
  return false;
}

function findOnPath(command) {
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, command);
    try { fs.accessSync(candidate, fs.constants.X_OK); if (fs.statSync(candidate).isFile()) return fs.realpathSync(candidate); } catch {}
  }
  return null;
}

function qualificationEnvironment(tempHome, tempDir, preflight) {
  const allow = new Set(['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'CI', 'NO_COLOR', 'FORCE_COLOR']);
  const custom = String(process.env.NEON_WORKER_ENV_ALLOWLIST || '').split(',').map((item) => item.trim()).filter(Boolean);
  for (const key of custom) if (!isSensitiveKey(key) && Object.hasOwn(process.env, key)) allow.add(key);
  const env = Object.fromEntries([...allow].filter((key) => process.env[key]).map((key) => [key, process.env[key]]));
  env.PATH = [...new Set([path.join(path.dirname(fileURLToPath(import.meta.url)), '../../..', 'bin'), process.env.PATH || '/usr/local/bin:/usr/bin:/bin'])].join(path.delimiter);
  env.HOME = tempHome;
  env.TMPDIR = tempDir;
  env.TMP = tempDir;
  env.TEMP = tempDir;
  env.CI = '1';
  if (preflight.project_profile.container_backend) {
    env.NEON_CONTAINER_BACKEND = preflight.project_profile.container_backend;
    if (preflight.project_profile.container_backend_bin) env.NEON_CONTAINER_BACKEND_BIN = preflight.project_profile.container_backend_bin;
  }
  return env;
}

export function buildQualificationSandboxArgs(copyPath, tempHome, tempDir, env, command) {
  const args = ['--die-with-parent', '--new-session', '--unshare-net'];
  for (const systemPath of ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc', '/dev', '/proc']) {
    try { if (fs.existsSync(systemPath)) args.push('--ro-bind-try', systemPath, systemPath); } catch {}
  }
  const systemRoots = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc', '/dev', '/proc'];
  const bound = new Set();
  for (const directory of [...(env.PATH || '').split(path.delimiter), path.dirname(process.execPath)]) {
    if (!path.isAbsolute(directory)) continue;
    let real;
    try { real = fs.realpathSync(directory); if (!fs.statSync(real).isDirectory()) continue; } catch { continue; }
    if (systemRoots.some((root) => real === root || real.startsWith(root + path.sep)) || real === '/tmp' || real.startsWith('/tmp/')) continue;
    if (bound.has(real)) continue;
    const parents = [];
    let current = real;
    while (current !== '/' && !fs.existsSync(current)) { parents.push(current); current = path.dirname(current); }
    for (const parent of parents.reverse()) args.push('--dir', parent);
    args.push('--ro-bind-try', real, real);
    bound.add(real);
  }
  args.push('--bind', copyPath, '/workspace', '--tmpfs', '/tmp', '--dir', tempHome, '--dir', tempDir, '--chdir', '/workspace');
  for (const [key, value] of Object.entries(env)) args.push('--setenv', key, value);
  args.push('--', '/bin/sh', '-lc', command);
  return args;
}

export async function runProjectQualification(projectDir, frameworkRoot, { timeoutSec = 1800 } = {}) {
  const preflight = runFrameworkPreflight(projectDir, frameworkRoot);
  const project = preflight.admission.project;
  const charterState = readAutonomyCharter(project);
  const commands = Object.entries(charterState.normalized.verification_commands);
  if (!commands.length) throw new Error('Qualification: the charter does not declare any verification commands.');
  const bubblewrap = findOnPath('bwrap');
  if (!bubblewrap) throw new Error('Qualification requires bubblewrap (bwrap) to run checks in a disposable, network-isolated filesystem. Install bwrap before starting autonomy.');
  const browser = await ensureBrowserOS({ required: preflight.browser.required, configured: preflight.browser.configured, configuredEndpoint: preflight.browser.endpoint, projectDir: project });

  const qualificationId = `${Date.now()}-${crypto.randomBytes(5).toString('hex')}`;
  const projectHash = crypto.createHash('sha256').update(project).digest('hex').slice(0, 16);
  const reportDir = path.join(frameworkRoot, '.neon', 'qualifications', projectHash);
  fs.mkdirSync(reportDir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(reportDir, 0o700); } catch {}
  const reportPath = path.join(reportDir, `${qualificationId}.json`);
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'neon-qualification-'));
  try { fs.chmodSync(tempRoot, 0o700); } catch {}
  const tempProject = path.join(tempRoot, 'project');
  const tempHome = '/tmp/neon-qualification-home';
  const tempDir = '/tmp/neon-qualification-tmp';
  const startedAt = new Date().toISOString();
  const results = [];
  let environmentError = null;
  try {
    fs.cpSync(project, tempProject, { recursive: true, dereference: false, filter: (source) => !qualificationExcluded(project, source) });
    const env = qualificationEnvironment(tempHome, tempDir, preflight);
    const maxTotalMs = Math.max(60_000, Math.min(7_200_000, Number(timeoutSec) * 1000 || 1_800_000));
    const deadline = Date.now() + maxTotalMs;
    for (const [criterion, command] of commands) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        results.push({ criterion, command, exit_code: null, timed_out: true, output_excerpt: 'Qualification time budget exhausted.' });
        break;
      }
      const result = spawnSync(bubblewrap, buildQualificationSandboxArgs(tempProject, tempHome, tempDir, env, command), {
        cwd: tempProject, env: {}, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: Math.min(remaining, 600_000), maxBuffer: 8 * 1024 * 1024, windowsHide: true,
      });
      const rawOutput = `${result.stdout || ''}\n${result.stderr || ''}`;
      const safeOutput = redactSecrets(rawOutput);
      const reviewedIds = charterState.normalized.verification_reviews[criterion].test_ids;
      const missingTestIds = reviewedIds.filter((id) => !safeOutput.includes(id));
      results.push({
        criterion,
        command,
        exit_code: result.status === null ? null : result.status,
        signal: result.signal || null,
        timed_out: result.error?.code === 'ETIMEDOUT',
        output_excerpt: safeOutput.trim().slice(-3000),
        reviewed_test_ids: reviewedIds,
        missing_test_ids: missingTestIds,
        test_ids_verified: missingTestIds.length === 0,
        error: result.error ? redactSecrets(result.error.message) : null,
      });
      if (result.status !== 0 || missingTestIds.length) break;
    }
  } catch (error) {
    environmentError = redactSecrets(error instanceof Error ? error.message : String(error));
  }
  const report = {
    version: 1,
    qualification_id: qualificationId,
    project,
    project_head: (() => { try { return git(project, ['rev-parse', 'HEAD']); } catch { return null; } })(),
    charter_sha256: charterState.digest,
    started_at: startedAt,
    completed_at: new Date().toISOString(),
    sandbox: 'bubblewrap + network namespace + sanitized disposable project copy',
    browser,
    ok: !environmentError && results.length === commands.length && results.every((item) => item.exit_code === 0 && item.test_ids_verified),
    environment_error: environmentError,
    commands: results,
  };
  const temporaryReport = `${reportPath}.${process.pid}.tmp`;
  fs.writeFileSync(temporaryReport, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporaryReport, reportPath);
  try { fs.chmodSync(reportPath, 0o600); } catch {}
  const archivedReports = fs.readdirSync(reportDir).filter((name) => name.endsWith('.json')).map((name) => {
    const file = path.join(reportDir, name);
    try { const stat = fs.statSync(file); return { file, size: stat.size, mtime: stat.mtimeMs }; } catch { return null; }
  }).filter(Boolean).sort((a, b) => b.mtime - a.mtime);
  let retainedBytes = 0;
  let retainedCount = 0;
  for (const item of archivedReports) {
    if (item.file === reportPath || (retainedCount < 100 && retainedBytes + item.size <= 50_000_000)) {
      retainedBytes += item.size;
      retainedCount++;
    } else try { fs.rmSync(item.file, { force: true }); } catch {}
  }
  try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch {}
  if (!report.ok) {
    const failed = results.find((item) => item.exit_code !== 0 || !item.test_ids_verified);
    throw new Error(`Qualification failed; report saved at ${reportPath}${environmentError ? `: ${environmentError}` : failed ? `: ${failed.criterion}; exit ${failed.exit_code ?? failed.signal ?? 'unknown'}; missing reviewed IDs: ${(failed.missing_test_ids || []).join(', ') || 'none'}` : ''}.`);
  }
  return { ok: true, report_path: reportPath, project_head: report.project_head, charter_sha256: report.charter_sha256, command_count: results.length, completed_at: report.completed_at, browser };
}

export async function probeBrowserOS(url = process.env.NEON_BROWSEROS_MCP_URL) {
  let endpoint;
  try { endpoint = new URL(url); } catch { return false; }
  if (normalizeLocalBrowserEndpoint(endpoint.href) !== endpoint.href) return false;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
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

export async function ensureBrowserOS({ required, configured, configuredEndpoint = null, projectDir, url = process.env.NEON_BROWSEROS_MCP_URL, launchBin = process.env.NEON_BROWSEROS_LAUNCH_BIN, timeoutSec = RUNTIME_CONFIG.NEON_BROWSEROS_START_TIMEOUT_SEC } = {}) {
  if (!required) return { required: false, status: 'not_required', launched: false };
  if (!configured) throw new Error('BrowserOS Neo is required by this project but is not configured in the isolated Codex profile.');
  const expectedEndpoint = normalizeLocalBrowserEndpoint(url);
  const actualEndpoint = normalizeLocalBrowserEndpoint(configuredEndpoint);
  if (!expectedEndpoint || !actualEndpoint || expectedEndpoint !== actualEndpoint) throw new Error('BrowserOS Neo is configured for a different endpoint than the local endpoint allowed by preflight.');
  url = expectedEndpoint;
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
