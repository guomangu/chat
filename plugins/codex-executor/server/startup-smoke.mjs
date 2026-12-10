import fs from 'node:fs';
import { createServer } from 'node:http';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildCodexSessionArgs, PORTABLE_PATHS, resolveCodexHomeForProfile } from './runner-config.mjs';
import { redactSecrets } from './process-exec.mjs';
import { ensureBrowserOS, runFrameworkPreflight } from './preflight.mjs';
import { killProcessTree, workerEnvironment } from './runner-utils.mjs';

const schema = {
  type: 'object', additionalProperties: false, required: ['role', 'ready'],
  properties: { role: { type: 'string', enum: ['orchestrator', 'worker', 'tester'] }, ready: { type: 'boolean' } },
};

async function runRole({ binary, home, role, cwd, prompt, schemaPath, outputPath, frameworkRoot, cacheDir, browserOrigin = null, browserMcpEndpoint = null, containerBackend = null, containerBackendBin = null, enableBrowserOS = false, timeoutSec = 180 }) {
  const args = [
    'exec', ...buildCodexSessionArgs({ autonomousSession: true, leanMode: true, bypassHookTrust: enableBrowserOS }),
    '-C', cwd, '--skip-git-repo-check', '--json', '--output-schema', schemaPath, '-o', outputPath, '-',
  ];
  const env = {
    ...workerEnvironment({ cacheDir, codexHome: home, browserOrigin, browserMcpEndpoint, containerBackend, containerBackendBin }),
    PORTABLE_ROOT: frameworkRoot,
    PORTABLE_CODEX_HOME: PORTABLE_PATHS.portableCodexHome || process.env.PORTABLE_CODEX_HOME || '',
    CODEX_HOME: home,
    ...(browserMcpEndpoint ? { NEON_BROWSEROS_MCP_URL: browserMcpEndpoint } : {}),
  };
  try { fs.rmSync(outputPath, { force: true }); } catch {}
  const result = await new Promise((resolve, reject) => {
    const child = spawn(binary, args, { cwd, env, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; killProcessTree(child.pid); }, timeoutSec * 1000);
    timer.unref();
    child.stdout.on('data', (chunk) => { stdout = (stdout + chunk.toString('utf8')).slice(-64_000); });
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString('utf8')).slice(-8_000); });
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('close', (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, stdout, stderr, timedOut });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt, 'utf8');
  });
  if (result.timedOut || result.status !== 0) {
    const detail = redactSecrets(String(result.stderr || (result.timedOut ? 'Timed out and terminated the Codex process group.' : `Codex exited ${result.status ?? result.signal ?? 'unknown'}`))).trim().slice(-1200);
    throw new Error(`${role} smoke failed: ${detail || 'Codex process did not complete successfully.'}`);
  }
  let report;
  try { report = JSON.parse(fs.readFileSync(outputPath, 'utf8')); }
  catch { throw new Error(`${role} smoke did not produce its required structured result.`); }
  if (report.role !== role || report.ready !== true) throw new Error(`${role} smoke returned an invalid readiness result.`);
  return report;
}

export async function runStartupSmoke(projectDir, frameworkRoot = PORTABLE_PATHS.portableRoot || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')) {
  const project = fs.realpathSync(projectDir);
  const root = fs.realpathSync(frameworkRoot);
  const preflight = runFrameworkPreflight(project, root);
  const browser = await ensureBrowserOS({ required: preflight.browser.required, configured: preflight.browser.configured, configuredEndpoint: preflight.browser.endpoint, projectDir: project });
  const binary = process.env.CODEX_BIN || PORTABLE_PATHS.portableCodexBin || path.join(root, 'runtime', 'node_modules', '.bin', 'codex');
  if (!fs.existsSync(binary)) throw new Error('Startup smoke cannot find the Codex CLI binary.');

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'neon-startup-smoke-'));
  try { fs.chmodSync(tempRoot, 0o700); } catch {}
  const scratch = path.join(tempRoot, 'project');
  fs.mkdirSync(scratch, { mode: 0o700 });
  const schemaPath = path.join(scratch, 'smoke-schema.json');
  fs.writeFileSync(schemaPath, JSON.stringify(schema), { mode: 0o600 });
  const outputPath = path.join(tempRoot, 'role-output.json');
  const proofPath = path.join(scratch, 'neon-smoke-proof.txt');
  const roleCache = (role) => path.join(tempRoot, 'roles', role, 'cache');
  const homes = [];
  let browserServer = null;
  let browserRequests = 0;
  let browserSmokeUrl = null;
  try {
    const init = spawnSync('git', ['init', '-q', scratch], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 });
    if (init.status !== 0) throw new Error('Startup smoke could not initialize its isolated temporary Git repository.');

    const orchestratorHome = resolveCodexHomeForProfile('neon-readonly', scratch, { allowedMcpServers: ['codex-worker'] });
    const workerHome = resolveCodexHomeForProfile('neon-worker', scratch);
    homes.push(orchestratorHome, workerHome);

    const orchestrator = await runRole({
      binary, home: orchestratorHome, role: 'orchestrator', cwd: scratch, schemaPath, outputPath, frameworkRoot: root,
      cacheDir: roleCache('orchestrator'),
      prompt: 'Call the codex_health MCP tool exactly once. Then return JSON with role="orchestrator" and ready=true only if the tool returned successfully.',
    });
    const containerProbe = preflight.project_profile.project.compose_command_needed
      ? ' Also run `docker compose version` and `docker info --format {{.ServerVersion}}`; return ready=false if either fails.'
      : '';
    const worker = await runRole({
      binary, home: workerHome, role: 'worker', cwd: scratch, schemaPath, outputPath, frameworkRoot: root,
      cacheDir: roleCache('worker'),
      containerBackend: preflight.project_profile.container_backend,
      containerBackendBin: preflight.project_profile.container_backend_bin,
      prompt: 'Create a regular file named neon-smoke-proof.txt in this temporary workspace with exactly the text NEON_SMOKE_OK and a trailing newline. Do not modify any other file. Return JSON with role="worker" and ready=true only after the file exists.' + containerProbe,
    });
    if (fs.readFileSync(proofPath, 'utf8') !== 'NEON_SMOKE_OK\n') throw new Error('Worker smoke did not create the expected file within its isolated workspace.');
    if (preflight.browser.required) {
      const smokePath = '/neon-smoke-' + crypto.randomBytes(8).toString('hex');
      browserServer = createServer((request, response) => {
        if (request.url !== smokePath) { response.writeHead(404); response.end(); return; }
        browserRequests++;
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        response.end('<!doctype html><html><head><title>Neon startup smoke</title></head><body>NEON_BROWSEROS_OK</body></html>');
      });
      await new Promise((resolve, reject) => {
        browserServer.once('error', reject);
        browserServer.listen(0, '127.0.0.1', resolve);
      });
      const address = browserServer.address();
      browserSmokeUrl = `http://127.0.0.1:${address.port}${smokePath}`;
    }
    const smokeOrigin = browserSmokeUrl ? new URL(browserSmokeUrl).origin : null;
  const testerHome = resolveCodexHomeForProfile('neon-worker', scratch, {
      allowedMcpServers: preflight.browser.required ? ['browseros-neo'] : [],
      browserOrigin: smokeOrigin,
      browserEndpoint: preflight.browser.endpoint,
    });
    homes.push(testerHome);
    const tester = await runRole({
      binary, home: testerHome, role: 'tester', cwd: scratch, schemaPath, outputPath, frameworkRoot: root,
      cacheDir: roleCache('tester'),
      browserOrigin: smokeOrigin,
      browserMcpEndpoint: preflight.browser.endpoint,
      enableBrowserOS: preflight.browser.required,
      prompt: `Read neon-smoke-proof.txt and verify its complete contents equal NEON_SMOKE_OK followed by one newline.${preflight.browser.required ? ` Use BrowserOS Neo MCP only for the local smoke page: call tabs with action="new" and url="${browserSmokeUrl}"; take the returned tab_id and pass it to snapshot or read to verify its current URL, title "Neon startup smoke" and body "NEON_BROWSEROS_OK". Do not inspect or control any other tab.` : ''} Return JSON with role="tester" and ready=true only if every required check passes. Do not modify files or access signed-in accounts.`,
    });
    if (preflight.browser.required && browserRequests < 1) throw new Error('Tester smoke did not reach the local page through BrowserOS Neo.');
    return {
      ok: true,
      preflight: { host: preflight.project_profile.host, project: preflight.project_profile.project, tools: preflight.project_profile.tools },
      browser,
      browser_page_reached: preflight.browser.required ? browserRequests > 0 : null,
      roles: [orchestrator.role, worker.role, tester.role],
      mcp: 'codex-worker health call completed',
      scratch_project: 'created and removed in a temporary directory',
    };
  } finally {
    if (browserServer) {
      browserServer.closeAllConnections?.();
      await new Promise((resolve) => browserServer.close(() => resolve()));
    }
    const profileRoot = path.resolve(root, '.neon', 'codex-profiles') + path.sep;
    for (const home of [...new Set(homes.filter(Boolean))]) {
      const resolved = path.resolve(home);
      if (!resolved.startsWith(profileRoot)) continue;
      try { fs.rmSync(resolved, { recursive: true, force: true }); } catch {}
    }
    try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch {}
  }
}
