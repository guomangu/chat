import fs from 'node:fs';
import path from 'node:path';
import { PORTABLE_PATHS } from './runner-config.mjs';

export const SENSITIVE_PATH_RULES = [
  '**/.env', '**/.env.*', '**/*.env', '**/*.env.*', '**/.secrets/**',
  '**/.neon/**', '**/.codex/**', '**/credentials.json', '**/secrets.json',
  '**/credentials.yaml', '**/credentials.yml', '**/credentials.ini',
  '**/secrets.toml', '**/secret.toml', '**/*token*.json', '**/*credential*.json',
  '**/*credentials*.json', '**/*service-account*.json', '**/*serviceaccount*.json',
  '**/.git-credentials', '**/.netrc', '**/.aws/**', '**/.ssh/**',
  '**/.config/gh/**', '**/id_rsa', '**/id_ed25519', '**/*.pem', '**/*.p12',
  '**/*.pfx', '**/*.key', '**/.npmrc', '**/.pypirc',
];

function parseSections(text) {
  const sections = new Map();
  let current = '';
  sections.set(current, []);
  for (const [index, raw] of String(text || '').split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      const match = line.match(/^\[([^\]]+)\]\s*(?:#.*)?$/);
      if (!match) throw new Error(`Unsupported TOML section syntax on line ${index + 1}.`);
      current = match[1];
      if (sections.has(current)) throw new Error(`Duplicate TOML section [${current}].`);
      sections.set(current, []);
    } else {
      sections.get(current).push({ line, index: index + 1 });
    }
  }
  return sections;
}

function decodeQuoted(value) {
  try { return JSON.parse(value); }
  catch { throw new Error(`Unsupported quoted TOML value: ${value}`); }
}

function assignments(section, sectionName) {
  if (!section) throw new Error(`Required Codex configuration section [${sectionName}] is missing.`);
  const values = new Map();
  for (const { line, index } of section) {
    const match = line.match(/^("(?:\\.|[^"\\])*"|[A-Za-z0-9_-]+)\s*=\s*(.*?)\s*(?:#.*)?$/);
    if (!match) throw new Error(`Unsupported assignment in [${sectionName}] on line ${index}.`);
    const key = match[1].startsWith('"') ? decodeQuoted(match[1]) : match[1];
    const rawValue = match[2];
    let value;
    if (rawValue.startsWith('"')) value = decodeQuoted(rawValue);
    else if (rawValue === 'true') value = true;
    else if (rawValue === 'false') value = false;
    else if (/^-?\d+(?:\.\d+)?$/.test(rawValue)) value = Number(rawValue);
    else throw new Error(`Unsupported value in [${sectionName}] on line ${index}.`);
    if (values.has(key)) throw new Error(`Duplicate key ${key} in [${sectionName}].`);
    values.set(key, value);
  }
  return values;
}

function requireValue(values, key, expected, section) {
  if (values.get(key) !== expected) throw new Error(`Codex section [${section}] must set ${key} = ${JSON.stringify(expected)}.`);
}

function requireOnlyKeys(values, allowed, section) {
  for (const key of values.keys()) if (!allowed.has(key)) throw new Error(`Unsupported permission key ${key} in [${section}].`);
}

function validateWorkspaceRules(sections, profile, access) {
  const name = `permissions.${profile}.filesystem.\":workspace_roots\"`;
  const rules = assignments(sections.get(name), name);
  requireValue(rules, '.', access, name);
  for (const pattern of SENSITIVE_PATH_RULES) requireValue(rules, pattern, 'deny', name);
  for (const [key, value] of rules) {
    if (key === '.') continue;
    if (value !== 'deny') throw new Error(`Codex section [${name}] may not grant workspace access to ${key}.`);
  }
}

export function validateCodexPermissionProfiles(text) {
  const sections = parseSections(text);
  if (/^\s*sandbox_mode\s*=/m.test(text) || /^\s*\[sandbox_workspace_write(?:\.|\])/m.test(text)) {
    throw new Error('Legacy sandbox settings override Codex permission profiles; remove sandbox_mode and [sandbox_workspace_write].');
  }
  const allowed = new Set([
    'features',
    'permissions.neon-worker', 'permissions.neon-worker.filesystem',
    'permissions.neon-worker.filesystem.\":workspace_roots\"',
    'permissions.neon-worker.network', 'permissions.neon-worker.network.domains',
    'permissions.neon-readonly', 'permissions.neon-readonly.filesystem',
    'permissions.neon-readonly.filesystem.\":workspace_roots\"',
    'permissions.neon-readonly.network',
  ]);
  for (const name of sections.keys()) {
    if ((name.startsWith('permissions.neon-worker') || name.startsWith('permissions.neon-readonly')) && !allowed.has(name)) {
      throw new Error(`Unsupported permission override section [${name}]; review and remove it before autonomous use.`);
    }
  }
  const features = assignments(sections.get('features'), 'features');
  requireValue(features, 'network_proxy', true, 'features');
  const worker = 'permissions.neon-worker';
  const readonly = 'permissions.neon-readonly';
  const workerProfile = assignments(sections.get(worker), worker);
  const readonlyProfile = assignments(sections.get(readonly), readonly);
  requireValue(workerProfile, 'extends', ':workspace', worker);
  requireValue(readonlyProfile, 'extends', ':read-only', readonly);
  requireOnlyKeys(workerProfile, new Set(['description', 'extends']), worker);
  requireOnlyKeys(readonlyProfile, new Set(['description', 'extends']), readonly);

  const workerFsName = `${worker}.filesystem`;
  const workerFs = assignments(sections.get(workerFsName), workerFsName);
  requireValue(workerFs, ':root', 'deny', workerFsName);
  requireValue(workerFs, ':minimal', 'read', workerFsName);
  requireValue(workerFs, ':tmpdir', 'write', workerFsName);
  const codexExecPath = (() => { const candidate = PORTABLE_PATHS.portableCodexBin || process.env.CODEX_BIN; try { return candidate ? fs.realpathSync(candidate) : null; } catch { return candidate || null; } })();
  const codexRuntimeRoot = codexExecPath ? path.resolve(path.dirname(codexExecPath), '..', '..') : null;
  const allowedRuntimePaths = new Set([
    ...(codexRuntimeRoot ? [codexRuntimeRoot] : []),
    ...(PORTABLE_PATHS.portableRoot ? [path.join(PORTABLE_PATHS.portableRoot, 'bin', 'docker')] : []),
    ...(PORTABLE_PATHS.portableRoot ? [path.join(PORTABLE_PATHS.portableRoot, 'bin', 'podman')] : []),
  ]);
  requireOnlyKeys(workerFs, new Set([':root', ':minimal', ':tmpdir', 'glob_scan_max_depth', ...allowedRuntimePaths]), workerFsName);
  for (const runtimePath of allowedRuntimePaths) if (workerFs.has(runtimePath)) requireValue(workerFs, runtimePath, 'read', workerFsName);
  validateWorkspaceRules(sections, 'neon-worker', 'write');

  const readonlyFsName = `${readonly}.filesystem`;
  const readonlyFs = assignments(sections.get(readonlyFsName), readonlyFsName);
  requireValue(readonlyFs, ':root', 'deny', readonlyFsName);
  requireValue(readonlyFs, ':minimal', 'read', readonlyFsName);
  if (readonlyFs.has(':tmpdir') && readonlyFs.get(':tmpdir') !== 'read') throw new Error('The neon-readonly profile may not write to temporary directories.');
  requireOnlyKeys(readonlyFs, new Set([':root', ':minimal', ':tmpdir', 'glob_scan_max_depth', ...allowedRuntimePaths]), readonlyFsName);
  for (const runtimePath of allowedRuntimePaths) if (readonlyFs.has(runtimePath)) requireValue(readonlyFs, runtimePath, 'read', readonlyFsName);
  validateWorkspaceRules(sections, 'neon-readonly', 'read');

  const workerNetworkName = `${worker}.network`;
  const workerNetwork = assignments(sections.get(workerNetworkName), workerNetworkName);
  requireValue(workerNetwork, 'enabled', true, workerNetworkName);
  requireValue(workerNetwork, 'allow_local_binding', false, workerNetworkName);
  requireOnlyKeys(workerNetwork, new Set(['enabled', 'allow_local_binding']), workerNetworkName);
  const domainsName = `${worker}.network.domains`;
  const domains = assignments(sections.get(domainsName), domainsName);
  if (!domains.size) throw new Error('The neon-worker network allowlist must not be empty.');
  for (const [host, value] of domains) {
    if (value !== 'allow' || host.includes('*') || !/^[a-z0-9.-]+$/i.test(host) || host.startsWith('.') || host.endsWith('.') || host.includes('..')) {
      throw new Error(`Invalid network allowlist entry in [${domainsName}]: ${host}.`);
    }
  }
  const readonlyNetworkName = `${readonly}.network`;
  const readonlyNetwork = assignments(sections.get(readonlyNetworkName), readonlyNetworkName);
  requireValue(readonlyNetwork, 'enabled', false, readonlyNetworkName);
  requireOnlyKeys(readonlyNetwork, new Set(['enabled']), readonlyNetworkName);
}

export function configuredMcpServers(text) {
  if (/^\s*mcp_servers(?:\s*\.|\s*=)/m.test(text)) throw new Error('Inline or dotted mcp_servers configuration is unsupported; use named [mcp_servers.NAME] tables.');
  const names = new Set();
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith('[mcp_servers')) continue;
    const match = line.match(/^\[mcp_servers\.("(?:\\.|[^"\\])*"|[A-Za-z0-9_-]+)(?:\.[^\]]+)?\]\s*(?:#.*)?$/);
    if (!match) throw new Error(`Unsupported MCP configuration section: ${line}`);
    const name = match[1].startsWith('"') ? decodeQuoted(match[1]) : match[1];
    if (!name || name.includes('\0')) throw new Error('MCP server names must be non-empty strings.');
    names.add(name);
  }
  return [...names];
}

export function configuredMcpServerUrl(text, serverName) {
  let inServer = false;
  let value = null;
  for (const [index, raw] of String(text || '').split(/\r?\n/).entries()) {
    const line = raw.trim();
    const header = line.match(/^\[([^\]]+)\]\s*(?:#.*)?$/);
    if (header) {
      const mcp = header[1].match(/^mcp_servers\.("(?:\\.|[^"\\])*"|[^.]+)$/);
      let name = null;
      try { name = mcp ? (mcp[1].startsWith('"') ? decodeQuoted(mcp[1]) : mcp[1]) : null; } catch {}
      inServer = name === serverName;
      continue;
    }
    if (!inServer) continue;
    const match = line.match(/^url\s*=\s*("(?:\\.|[^"\\])*")\s*(?:#.*)?$/);
    if (!match) continue;
    if (value !== null) throw new Error(`Duplicate url in [mcp_servers.${serverName}].`);
    value = decodeQuoted(match[1]);
    if (typeof value !== 'string' || !value || value.includes('\0')) throw new Error(`Invalid url in [mcp_servers.${serverName}] on line ${index + 1}.`);
  }
  return value;
}

export function mcpServerEnabled(text, serverName) {
  let inServer = false;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    const header = line.match(/^\[([^\]]+)\]\s*(?:#.*)?$/);
    if (header) {
      const mcp = header[1].match(/^mcp_servers\.("(?:\\.|[^"\\])*"|[^.]+)$/);
      let name = null;
      try { name = mcp ? (mcp[1].startsWith('"') ? decodeQuoted(mcp[1]) : mcp[1]) : null; } catch {}
      inServer = name === serverName;
      continue;
    }
    if (inServer) {
      const enabled = line.match(/^enabled\s*=\s*(true|false)\s*(?:#.*)?$/);
      if (enabled) return enabled[1] === 'true';
    }
  }
  return true;
}

export function mcpEnabledOverride(name) {
  return `mcp_servers.${JSON.stringify(String(name))}.enabled=false`;
}
