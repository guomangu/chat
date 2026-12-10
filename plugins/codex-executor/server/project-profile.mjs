import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const MEMORY_PER_WORKER = 2 * 1024 ** 3;
const TOOL_NAME = /^[A-Za-z0-9._+-]{1,60}$/;

function readJson(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}

function readMemoryLimit() {
  for (const file of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
    try {
      const value = fs.readFileSync(file, 'utf8').trim();
      if (value && value !== 'max') {
        const limit = Number(value);
        if (Number.isFinite(limit) && limit > 0 && limit < 2 ** 60) return limit;
      }
    } catch {}
  }
  return os.totalmem();
}

function readCpuQuota() {
  try {
    const [quota, period] = fs.readFileSync('/sys/fs/cgroup/cpu.max', 'utf8').trim().split(/\s+/).map(Number);
    if (Number.isFinite(quota) && Number.isFinite(period) && quota > 0 && period > 0) return quota / period;
  } catch {}
  try {
    const quota = Number(fs.readFileSync('/sys/fs/cgroup/cpu/cpu.cfs_quota_us', 'utf8').trim());
    const period = Number(fs.readFileSync('/sys/fs/cgroup/cpu/cpu.cfs_period_us', 'utf8').trim());
    if (Number.isFinite(quota) && Number.isFinite(period) && quota > 0 && period > 0) return quota / period;
  } catch {}
  return null;
}

function findExecutable(command, searchDirs = []) {
  if (!TOOL_NAME.test(command)) return null;
  const suffixes = process.platform === 'win32' ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';') : [''];
  const dirs = [...searchDirs, ...(process.env.PATH || '').split(path.delimiter)].filter(Boolean);
  for (const dir of dirs) {
    for (const suffix of suffixes) {
      const candidate = path.join(dir, command + suffix);
      try {
        fs.accessSync(candidate, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {}
    }
  }
  return null;
}

function shellCommandHeads(command) {
  const heads = [];
  let workingDirectory = '.';
  for (const segment of String(command || '').split(/&&|\|\||[;|]/)) {
    const tokens = segment.match(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s]+/g) || [];
    const values = tokens.map((token) => token.replace(/^['"]|['"]$/g, ''));
    let index = 0;
    while (index < values.length && /^[A-Za-z_][A-Za-z0-9_]*=.*/.test(values[index])) index++;
    if (values[index] === 'cd') {
      const target = values[index + 1];
      if (target && !target.startsWith('-') && !target.startsWith('$') && !path.posix.isAbsolute(target)) {
        const next = path.posix.normalize(path.posix.join(workingDirectory, target));
        if (next !== '..' && !next.startsWith('../')) workingDirectory = next || '.';
      }
      continue;
    }
    while (index < values.length && ['export', 'source', '.'].includes(values[index])) index += values[index] === 'source' ? 2 : 1;
    if (values[index] === 'env') {
      index++;
      while (index < values.length && /^[A-Za-z_][A-Za-z0-9_]*=.*/.test(values[index])) index++;
    }
    if (values[index] === 'timeout' || values[index] === 'gtimeout') {
      index++;
      while (index < values.length && values[index].startsWith('-')) {
        const option = values[index++];
        if (['-k', '--kill-after', '-s', '--signal'].includes(option) && index < values.length) index++;
      }
      if (index < values.length && /^\d/.test(values[index])) index++;
    }
    const head = values[index];
    if (head && !head.startsWith('-') && !/^(?:if|then|fi|do|done|while|for|test|\[)$/.test(head)) heads.push({ head, working_directory: workingDirectory });
  }
  return heads;
}

function safeCommandRequirement(head) {
  if (path.posix.isAbsolute(head) && /^\/(?:[A-Za-z0-9._+-]+\/)*[A-Za-z0-9._+-]+$/.test(head)) return path.posix.normalize(head);
  const command = String(head || '').replace(/^\.\//, '');
  if (!/^[A-Za-z0-9._+-]{1,60}(?:\/[A-Za-z0-9._+-]{1,100})*$/.test(command)) return null;
  if (command.split('/').some((part) => part === '.' || part === '..')) return null;
  return command;
}

function findProjectExecutable(projectDir, command) {
  const relative = String(command || '').replace(/^\.\//, '');
  if (!relative || path.isAbsolute(relative) || relative.split(/[\\/]/).some((part) => part === '.' || part === '..')) return null;
  const candidate = path.resolve(projectDir, relative);
  const rel = path.relative(projectDir, candidate);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return null;
  try {
    const real = fs.realpathSync(candidate);
    const realRel = path.relative(projectDir, real);
    if (realRel === '..' || realRel.startsWith('..' + path.sep) || path.isAbsolute(realRel)) return null;
    fs.accessSync(real, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
    return fs.statSync(real).isFile() ? real : null;
  } catch { return null; }
}

function findAbsoluteExecutable(command) {
  if (!path.isAbsolute(command)) return null;
  try {
    fs.accessSync(command, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
    return fs.statSync(command).isFile() ? command : null;
  } catch { return null; }
}

function toolRequirement(name, reason) {
  return { name, reason };
}

const IGNORED_PROJECT_DIRS = new Set([
  '.git', '.neon', '.codex', 'node_modules', '.next', '.nuxt', '.output', 'dist', 'build',
  'coverage', 'target', 'vendor', '.venv', 'venv', '__pycache__', '.cache', '.turbo',
  '.yarn', '.pnpm-store', '.gradle', '.idea', 'Pods', 'DerivedData',
]);

function discoverProjectFiles(projectDir, maxEntries = 30_000, maxDepth = 8) {
  const files = new Set();
  const directories = ['.'];
  let entriesVisited = 0;
  let truncated = false;
  const walk = (absoluteDir, relativeDir, depth) => {
    if (depth > maxDepth || truncated) return;
    let entries;
    try { entries = fs.readdirSync(absoluteDir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      entriesVisited++;
      if (entriesVisited > maxEntries) { truncated = true; break; }
      const relative = relativeDir === '.' ? entry.name : relativeDir + '/' + entry.name;
      if (entry.isDirectory()) {
        if (depth < maxDepth && !IGNORED_PROJECT_DIRS.has(entry.name)) {
          directories.push(relative);
          walk(path.join(absoluteDir, entry.name), relative, depth + 1);
        } else if (depth >= maxDepth && !IGNORED_PROJECT_DIRS.has(entry.name)) truncated = true;
      } else if (entry.isFile()) files.add(relative);
      if (truncated) break;
    }
  };
  walk(projectDir, '.', 0);
  return { files, directories, truncated };
}

export function inspectProjectRequirements(projectDir, charter, scanOptions = {}) {
  const requirements = new Map();
  const manifests = new Set();
  const checks = [];
  const discovered = discoverProjectFiles(projectDir, scanOptions.maxEntries, scanOptions.maxDepth);
  const files = discovered.files;
  const directories = discovered.directories;
  const requirementsByDirectory = new Map();
  for (const file of files) {
    if (!/^requirements(?:[-_.][^/]*)?\.txt$/i.test(path.posix.basename(file))) continue;
    const directory = path.posix.dirname(file);
    const matches = requirementsByDirectory.get(directory) || [];
    matches.push(file);
    requirementsByDirectory.set(directory, matches);
  }
  const dotnetDirectories = new Set([...files]
    .filter((file) => /\.(?:sln|csproj)$/.test(file))
    .map((file) => path.posix.dirname(file)));
  const cabalFilesByDirectory = new Map();
  for (const file of files) {
    if (!file.endsWith('.cabal')) continue;
    const directory = path.posix.dirname(file);
    if (!cabalFilesByDirectory.has(directory)) cabalFilesByDirectory.set(directory, file);
  }
  const rel = (directory, name) => directory === '.' ? name : directory + '/' + name;
  const has = (directory, name) => files.has(rel(directory, name));
  const add = (name, reason) => {
    const prior = requirements.get(name);
    requirements.set(name, prior ? prior + '; ' + reason : reason);
  };
  const packageJsons = [];
  for (const directory of directories) {
    if (!has(directory, 'package.json')) continue;
    const manifest = rel(directory, 'package.json');
    manifests.add(manifest);
    const pkg = readJson(path.join(projectDir, manifest));
    packageJsons.push(pkg);
    const declared = String(pkg.packageManager || '').split('@')[0];
    const detectedManager = ['npm', 'pnpm', 'yarn', 'bun'].includes(declared)
      ? declared
      : has(directory, 'pnpm-lock.yaml') || has('.', 'pnpm-lock.yaml') ? 'pnpm'
        : has(directory, 'yarn.lock') || has('.', 'yarn.lock') ? 'yarn'
          : has(directory, 'bun.lock') || has(directory, 'bun.lockb') || has('.', 'bun.lock') || has('.', 'bun.lockb') ? 'bun'
            : 'npm';
    if (detectedManager !== 'bun') add('node', manifest);
    add(detectedManager, manifest + ' package manager');
    for (const script of ['build', 'test', 'lint', 'typecheck', 'check']) {
      if (typeof pkg.scripts?.[script] === 'string') checks.push({ name: script, command: detectedManager + ' run ' + script, working_directory: directory, source: manifest });
    }
  }

  for (const directory of directories) {
    const requirementFile = requirementsByDirectory.get(directory)?.[0];
    const pythonManifest = ['pyproject.toml', 'pytest.ini', 'setup.py', 'manage.py'].find((name) => has(directory, name))
      || (requirementFile ? path.posix.basename(requirementFile) : null);
    if (pythonManifest) {
      const manifest = rel(directory, pythonManifest);
      manifests.add(manifest);
      if (has(directory, 'uv.lock') || has('.', 'uv.lock')) {
        add('uv', rel(has(directory, 'uv.lock') ? directory : '.', 'uv.lock'));
        checks.push({ name: 'python tests', command: 'uv run python -m pytest', working_directory: directory, source: manifest });
      } else if (has(directory, 'poetry.lock') || has('.', 'poetry.lock')) {
        add('poetry', rel(has(directory, 'poetry.lock') ? directory : '.', 'poetry.lock'));
        checks.push({ name: 'python tests', command: 'poetry run python -m pytest', working_directory: directory, source: manifest });
      } else {
        add('python3', manifest);
        checks.push({ name: 'python tests', command: 'python3 -m pytest', working_directory: directory, source: manifest });
      }
    }
    if (has(directory, 'Cargo.toml')) {
      const manifest = rel(directory, 'Cargo.toml'); manifests.add(manifest); add('cargo', manifest);
      checks.push({ name: 'Rust checks', command: 'cargo test', working_directory: directory, source: manifest });
    }
    if (has(directory, 'CMakeLists.txt')) {
      const manifest = rel(directory, 'CMakeLists.txt'); manifests.add(manifest);
      add('cmake', manifest); add('cc', manifest); add('c++', manifest);
    }
    if (has(directory, 'meson.build')) {
      const manifest = rel(directory, 'meson.build'); manifests.add(manifest);
      add('meson', manifest); add('ninja', manifest); add('cc', manifest); add('c++', manifest);
    }
    if (has(directory, 'deno.json') || has(directory, 'deno.jsonc')) {
      const manifest = rel(directory, has(directory, 'deno.json') ? 'deno.json' : 'deno.jsonc');
      manifests.add(manifest); add('deno', manifest);
    }
    if (has(directory, 'Package.swift')) {
      const manifest = rel(directory, 'Package.swift'); manifests.add(manifest); add('swift', manifest);
    }
    if (has(directory, 'mix.exs')) {
      const manifest = rel(directory, 'mix.exs'); manifests.add(manifest); add('elixir', manifest); add('mix', manifest);
    }
    const cabalManifest = cabalFilesByDirectory.get(directory);
    if (has(directory, 'stack.yaml') || cabalManifest) {
      const manifest = has(directory, 'stack.yaml') ? rel(directory, 'stack.yaml') : cabalManifest;
      manifests.add(manifest); add('ghc', manifest); add(has(directory, 'stack.yaml') ? 'stack' : 'cabal', manifest);
    }
    if (has(directory, 'build.sbt')) {
      const manifest = rel(directory, 'build.sbt'); manifests.add(manifest); add('java', manifest); add('sbt', manifest);
    }
    if (has(directory, 'pubspec.yaml')) {
      const manifest = rel(directory, 'pubspec.yaml');
      let isFlutter = false;
      try { isFlutter = /^\s*flutter\s*:/m.test(fs.readFileSync(path.join(projectDir, manifest), 'utf8')); } catch {}
      manifests.add(manifest); add('dart', manifest); if (isFlutter) add('flutter', manifest);
    }
    if (has(directory, 'go.mod')) {
      const manifest = rel(directory, 'go.mod'); manifests.add(manifest); add('go', manifest);
      checks.push({ name: 'Go checks', command: 'go test ./...', working_directory: directory, source: manifest });
    }
    if (has(directory, 'Makefile') || has(directory, 'makefile')) {
      const manifest = rel(directory, has(directory, 'Makefile') ? 'Makefile' : 'makefile'); manifests.add(manifest); add('make', manifest);
    }
    if (has(directory, 'composer.json')) {
      const manifest = rel(directory, 'composer.json'); manifests.add(manifest); add('php', manifest); add('composer', manifest);
    }
    if (has(directory, 'Gemfile')) {
      const manifest = rel(directory, 'Gemfile'); manifests.add(manifest); add('ruby', manifest); add('bundle', manifest);
    }
    const javaManifest = ['pom.xml', 'build.gradle', 'build.gradle.kts'].find((name) => has(directory, name));
    if (javaManifest) {
      const manifest = rel(directory, javaManifest); manifests.add(manifest); add('java', manifest);
      if (javaManifest === 'pom.xml' && !has(directory, 'mvnw')) add('mvn', manifest);
      else if (javaManifest !== 'pom.xml' && !has(directory, 'gradlew')) add('gradle', manifest);
    }
    if (has(directory, 'global.json') || dotnetDirectories.has(directory)) {
      manifests.add(directory === '.' ? 'dotnet project' : directory + '/dotnet project');
      add('dotnet', 'dotnet project');
    }
    const composeFile = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'].find((name) => has(directory, name));
    if (composeFile) manifests.add(rel(directory, composeFile));
  }

  for (const command of Object.values(charter.verification_commands || {})) {
    for (const { head, working_directory: workingDirectory } of shellCommandHeads(command)) {
      const requiredCommand = safeCommandRequirement(head);
      if (!requiredCommand || ['sh', 'bash', 'zsh', 'command', 'printf', 'echo', 'cd', 'test', 'true', 'false'].includes(path.posix.basename(requiredCommand))) continue;
      const hasRelativePath = head.startsWith('./') || head.includes('/');
      const projectCommand = hasRelativePath && !path.posix.isAbsolute(requiredCommand)
        ? path.posix.normalize(path.posix.join(workingDirectory, requiredCommand))
        : requiredCommand;
      if (projectCommand !== '..' && !projectCommand.startsWith('../')) add(projectCommand, 'charter verification command');
    }
  }
  for (const required of charter.environment?.required_tools || []) add(required, 'charter environment.required_tools');

  const browserIntent = [...(charter.acceptance_criteria || []), ...Object.values(charter.verification_commands || {})]
    .some((value) => /\b(?:browser|navigateur|playwright|cypress|selenium|puppeteer|webdriver|visual regression|test e2e)\b/i.test(value));
  const browserManifest = [...files].some((file) => /(?:^|\/)(?:playwright\.config\.(?:js|ts|mjs|cjs)|cypress\.config\.(?:js|ts|mjs|cjs))$/.test(file));
  const browserDependency = packageJsons.some((pkg) => ['dependencies', 'devDependencies'].some((section) =>
    Object.keys(pkg[section] || {}).some((name) => /^(?:@playwright\/test|playwright(?:-core)?|cypress|puppeteer(?:-core)?|selenium-webdriver)$/.test(name))));
  const browserDetected = browserManifest || browserDependency;
  const browserRequired = charter.environment?.browser === 'required'
    || (charter.environment?.browser !== 'disabled' && charter.environment?.browser !== 'required' && (browserIntent || browserDetected));
  const requiredNames = [...requirements.keys()].sort();
  const composeManifest = [...manifests].some((manifest) => /(?:^|\/)(?:compose\.ya?ml|docker-compose\.ya?ml)$/.test(manifest));
  const composeCommandNeeded = composeManifest || Object.values(charter.verification_commands || {}).some((command) => /\b(?:docker|podman)\s+compose\b/i.test(command));
  const containerNeeded = composeCommandNeeded || requiredNames.includes('docker') || requiredNames.includes('podman');
  return {
    manifests: [...manifests].sort(),
    checks,
    requirements: requiredNames.map((name) => toolRequirement(name, requirements.get(name))),
    container_needed: containerNeeded,
    compose_command_needed: composeCommandNeeded,
    browser_required: browserRequired,
    browser_mode: charter.environment?.browser || 'auto',
    browser_origin: charter.environment?.browser_origin || null,
    browser_intent: browserIntent,
    browser_detected: browserDetected,
    minimum_parallel_workers: Number(charter.environment?.min_parallel_workers || 1),
    scan_truncated: discovered.truncated,
  };
}

function runVersionProbe(binary, args, timeout = 5000) {
  if (!binary) return false;
  const result = spawnSync(binary, args, { encoding: 'utf8', stdio: ['ignore', 'ignore', 'ignore'], timeout, windowsHide: true });
  return result.status === 0;
}

export function inspectContainerBackend(frameworkRoot, composeRequired, preferPodman = false) {
  const frameworkBin = path.join(frameworkRoot, 'bin');
  const dockerShim = path.join(frameworkBin, 'docker');
  const pathCandidates = (process.env.PATH || '').split(path.delimiter).map((dir) => path.join(dir, 'docker'));
  const realDocker = pathCandidates.find((candidate) => {
    try { return fs.realpathSync(candidate) !== fs.realpathSync(dockerShim) && fs.statSync(candidate).isFile(); } catch { return false; }
  });
  const podman = findExecutable('podman', [frameworkBin]);
  const dockerReady = (binary) => Boolean(binary
    && runVersionProbe(binary, ['info', '--format', '{{.ServerVersion}}'], 8000)
    && (!composeRequired || runVersionProbe(binary, ['compose', 'version'])));
  const podmanReady = Boolean(podman
    && runVersionProbe(podman, ['info', '--format', 'json'], 8000)
    && (!composeRequired || runVersionProbe(podman, ['compose', 'version'])));
  if (preferPodman) return podmanReady ? 'podman' : null;
  if (realDocker && dockerReady(realDocker)) return 'docker';
  if (podmanReady) return 'podman';
  return null;
}

export function inspectHostResources(configuredMax = 4) {
  const cpuCount = Math.max(1, Number(os.availableParallelism?.() || os.cpus().length || 1));
  const cpuQuota = readCpuQuota();
  const effectiveCpuCount = cpuQuota === null ? cpuCount : Math.max(1, Math.min(cpuCount, Math.floor(cpuQuota)));
  const memoryLimitBytes = Math.min(os.totalmem(), readMemoryLimit());
  const memoryWorkers = Math.max(1, Math.floor(memoryLimitBytes / MEMORY_PER_WORKER));
  const effectiveMaxConcurrency = Math.max(1, Math.min(4, Number(configuredMax) || 1, effectiveCpuCount, memoryWorkers));
  return {
    platform: process.platform,
    architecture: process.arch,
    cpu_count: cpuCount,
    cpu_quota: cpuQuota,
    effective_cpu_count: effectiveCpuCount,
    memory_limit_bytes: memoryLimitBytes,
    configured_max_concurrency: Number(configuredMax) || 1,
    effective_max_concurrency: effectiveMaxConcurrency,
    warnings: memoryLimitBytes < MEMORY_PER_WORKER * 2 ? ['Host memory allows only a small worker batch; concurrency was capped.'] : [],
  };
}

export function inspectProjectProfile(projectDir, frameworkRoot, charter, configuredMax = 4) {
  const profile = inspectProjectRequirements(projectDir, charter);
  const host = inspectHostResources(configuredMax);
  const frameworkBin = path.join(frameworkRoot, 'bin');
  const toolChecks = profile.requirements.map(({ name, reason }) => ({
    name,
    available: Boolean(findExecutable(name, [frameworkBin]) || findProjectExecutable(projectDir, name) || findAbsoluteExecutable(name)),
    reason,
  }));
  let containerBackend = null;
  if (profile.container_needed) {
    containerBackend = inspectContainerBackend(frameworkRoot, profile.compose_command_needed, profile.requirements.some((item) => item.name === 'podman'));
    if (containerBackend) {
      for (const item of toolChecks.filter((tool) => tool.name === 'docker' || tool.name === 'podman')) item.available = true;
      if (!toolChecks.some((tool) => tool.name === 'docker' || tool.name === 'podman')) {
        toolChecks.push({ name: 'container compose', available: true, reason: 'Compose manifest; selected ' + containerBackend });
      }
    } else toolChecks.push({
      name: 'docker compose or podman compose',
      available: false,
      reason: 'Compose and a reachable engine are required; check the daemon, socket permissions, and installed Compose provider.',
    });
  }
  const missingTools = toolChecks.filter((item) => !item.available);
  return {
    project: profile,
    host,
    tools: toolChecks,
    missing_tools: missingTools.map(({ name, reason }) => ({ name, reason })),
    container_backend: containerBackend,
  };
}
