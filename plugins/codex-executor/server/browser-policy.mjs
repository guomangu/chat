import fs from 'node:fs';
import path from 'node:path';

export const BROWSEROS_AUTONOMOUS_TOOLS = Object.freeze(['navigate', 'snapshot', 'read', 'grep', 'tabs']);

export function normalizeLocalBrowserOrigin(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 300) return null;
  let url;
  try { url = new URL(value.trim()); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol)
    || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname.toLowerCase())
    || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
  return url.origin;
}

export function normalizeLocalBrowserEndpoint(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 500) return null;
  let url;
  try { url = new URL(value.trim()); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol)
    || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname.toLowerCase())
    || url.username || url.password || url.search || url.hash) return null;
  return url.href;
}

function collectUrlValues(value, key = '', found = []) {
  if (Array.isArray(value)) {
    for (const item of value) collectUrlValues(item, key, found);
  } else if (value && typeof value === 'object') {
    for (const [childKey, child] of Object.entries(value)) collectUrlValues(child, childKey, found);
  } else if (typeof value === 'string' && /(?:url|href|uri|origin|target)/i.test(key)) {
    const raw = value.trim();
    if (/^https?:\/\//i.test(raw)) found.push(raw);
  } else if (typeof value === 'string' && /^(?:text|content)$/i.test(key)) {
    try { collectUrlValues(JSON.parse(value), '', found); } catch {}
  }
  return found;
}

const TAB_ID_KEY = /^(?:tab_?id|target_?id|browser_?tab_?id)$/i;

function collectTabIds(value, key = '', found = []) {
  if (Array.isArray(value)) {
    for (const item of value) collectTabIds(item, key, found);
  } else if (value && typeof value === 'object') {
    for (const [childKey, child] of Object.entries(value)) collectTabIds(child, childKey, found);
  } else if (TAB_ID_KEY.test(key) && (typeof value === 'string' || typeof value === 'number')) {
    found.push(String(value));
  } else if (typeof value === 'string' && /^(?:text|content)$/i.test(key)) {
    try { collectTabIds(JSON.parse(value), '', found); } catch {}
  }
  return found;
}

function readState(statePath) {
  try {
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return state && state.version === 1 && typeof state.origin === 'string' && typeof state.tab_id === 'string' ? state : null;
  } catch { return null; }
}

function writeState(statePath, state) {
  if (!statePath) throw new Error('BrowserOS guard state path is missing.');
  fs.mkdirSync(path.dirname(statePath), { recursive: true, mode: 0o700 });
  const temporary = `${statePath}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, statePath);
  try { fs.chmodSync(statePath, 0o600); } catch {}
}

function explicitTabId(value) {
  const ids = [...new Set(collectTabIds(value))];
  return ids.length === 1 ? ids[0] : null;
}

function hasOffOriginUrl(value, origin) {
  const urls = collectUrlValues(value);
  return urls.some((raw) => {
    try { return new URL(raw).origin !== origin; } catch { return true; }
  });
}

function parseMcpMessages(body) {
  const parsed = [];
  for (const line of String(body || '').split(/\r?\n/)) {
    const raw = line.startsWith('data:') ? line.slice(5).trim() : line.trim();
    if (!raw || raw === '[DONE]') continue;
    try { parsed.push(JSON.parse(raw)); } catch {}
  }
  return parsed;
}

async function browserMcpRequest(endpoint, payload, headers = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 900);
  try {
    const response = await fetch(endpoint, {
      method: 'POST', redirect: 'error', signal: controller.signal,
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify(payload),
    });
    if (response.status !== 200) return null;
    const messages = parseMcpMessages(await response.text());
    return { message: messages.find((item) => item?.id === payload.id) || null, sessionId: response.headers.get('mcp-session-id') };
  } catch { return null; }
  finally { clearTimeout(timer); }
}

function collectTabRecords(value, records = []) {
  if (Array.isArray(value)) {
    for (const item of value) collectTabRecords(item, records);
  } else if (value && typeof value === 'object') {
    const id = value.tab_id ?? value.tabId ?? value.target_id ?? value.targetId ?? (typeof value.id === 'string' || typeof value.id === 'number' ? value.id : null);
    const url = value.url ?? value.href ?? value.uri ?? null;
    if (id !== null && typeof url === 'string' && /^https?:\/\//i.test(url)) records.push({ id: String(id), url });
    for (const child of Object.values(value)) collectTabRecords(child, records);
  } else if (typeof value === 'string') {
    try { collectTabRecords(JSON.parse(value), records); } catch {}
  }
  return records;
}

export async function verifyBrowserTabCurrentUrl(endpointValue, expectedOrigin, tabId) {
  const endpoint = normalizeLocalBrowserEndpoint(endpointValue);
  const origin = normalizeLocalBrowserOrigin(expectedOrigin);
  if (!endpoint || !origin || !tabId) return { allow: false, reason: 'BrowserOS endpoint, origin or job tab binding is missing.' };
  const initialized = await browserMcpRequest(endpoint, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'neon-browser-guard', version: '1.0.0' } },
  });
  const version = initialized?.message?.result?.protocolVersion;
  if (!version) return { allow: false, reason: 'Could not query the active BrowserOS tab through the verified MCP endpoint.' };
  const headers = { 'mcp-protocol-version': version, ...(initialized.sessionId ? { 'mcp-session-id': initialized.sessionId } : {}) };
  if (initialized.sessionId) {
    const initializedController = new AbortController();
    const initializedTimer = setTimeout(() => initializedController.abort(), 500);
    const notification = await fetch(endpoint, {
      method: 'POST', redirect: 'error', signal: initializedController.signal,
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    }).catch(() => null);
    clearTimeout(initializedTimer);
    if (!notification || (notification.status !== 200 && notification.status !== 202)) {
      await fetch(endpoint, { method: 'DELETE', redirect: 'error', headers }).catch(() => {});
      return { allow: false, reason: 'BrowserOS MCP session initialization failed.' };
    }
  }
  const listed = await browserMcpRequest(endpoint, {
    jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'tabs', arguments: { action: 'list' } },
  }, headers);
  if (initialized.sessionId) await fetch(endpoint, { method: 'DELETE', redirect: 'error', headers }).catch(() => {});
  const result = listed?.message?.result;
  if (!result || result.isError) return { allow: false, reason: 'BrowserOS did not return the active tab list.' };
  const matches = collectTabRecords(result).filter((record) => record.id === String(tabId));
  if (matches.length !== 1) return { allow: false, reason: 'The BrowserOS tab created for this job is not the unique active tab record.' };
  let page;
  try { page = new URL(matches[0].url); } catch { return { allow: false, reason: 'BrowserOS returned an invalid active-tab URL.' }; }
  if (page.origin !== origin) return { allow: false, reason: 'The job tab redirected away from the chartered local origin.' };
  return { allow: true, url: page.href };
}

function exactOriginUrls(value, expectedOrigin) {
  const urls = collectUrlValues(value);
  return urls.length > 0 && urls.every((raw) => {
    try { return new URL(raw).origin === expectedOrigin; } catch { return false; }
  });
}

export async function checkBrowserToolUse({ toolName, toolInput, expectedOrigin, endpoint = process.env.NEON_BROWSEROS_MCP_URL, statePath = '', event = 'PreToolUse', toolResponse = null, verifyActiveTab = verifyBrowserTabCurrentUrl }) {
  const origin = normalizeLocalBrowserOrigin(expectedOrigin);
  if (!origin) return { allow: false, reason: 'BrowserOS is blocked because no valid local browser_origin is configured.' };
  const prefix = 'mcp__browseros-neo__';
  if (typeof toolName !== 'string' || !toolName.startsWith(prefix)) return { allow: false, reason: 'Only the BrowserOS Neo MCP server is allowed for this role.' };
  const tool = toolName.slice(prefix.length);
  if (!BROWSEROS_AUTONOMOUS_TOOLS.includes(tool)) return { allow: false, reason: `BrowserOS tool ${tool || '(unknown)'} is outside the autonomous local-page allowlist.` };

  const state = readState(statePath);
  const failed = toolResponse?.isError === true || toolResponse?.error != null;
  if (event === 'PostToolUse' && failed) {
    try { fs.rmSync(statePath, { force: true }); } catch {}
    return { allow: false, reason: 'BrowserOS request failed; the scoped tab state was cleared.' };
  }

  if (tool === 'tabs') {
    if (event !== 'PostToolUse') {
      if (toolInput?.action !== 'new' || !exactOriginUrls(toolInput, origin)) {
        return { allow: false, reason: 'BrowserOS may create only a new tab at the chartered local origin; listing or controlling other tabs is blocked.' };
      }
      return { allow: true };
    }
    const ids = [...new Set(collectTabIds(toolResponse))];
    const urls = collectUrlValues(toolResponse);
    if (ids.length !== 1 || !urls.length || urls.some((raw) => { try { return new URL(raw).origin !== origin; } catch { return true; } })) {
      try { fs.rmSync(statePath, { force: true }); } catch {}
      return { allow: false, reason: 'BrowserOS did not return one identifiable tab on the chartered local origin.' };
    }
    try { writeState(statePath, { version: 1, origin, tab_id: ids[0], active_url: urls[0] || null, created_at: new Date().toISOString() }); }
    catch { return { allow: false, reason: 'Could not record the scoped BrowserOS tab state.' }; }
    return { allow: true };
  }

  if (!state || state.origin !== origin) return { allow: false, reason: 'Create a scoped BrowserOS tab before accessing page content.' };
  const requestedId = explicitTabId(toolInput);
  if (!requestedId || requestedId !== state.tab_id) return { allow: false, reason: 'BrowserOS page calls must name the exact tab created for this job.' };
  if (hasOffOriginUrl(toolInput, origin)) return { allow: false, reason: 'BrowserOS calls may not target a URL outside the chartered local origin.' };
  if (tool === 'navigate' && !exactOriginUrls(toolInput, origin)) return { allow: false, reason: 'BrowserOS navigation must name a URL on the chartered local origin.' };
  const livePage = await verifyActiveTab(endpoint, origin, state.tab_id);
  if (!livePage.allow) {
    try { fs.rmSync(statePath, { force: true }); } catch {}
    return livePage;
  }
  if (event !== 'PostToolUse') {
    try { writeState(statePath, { ...state, active_url: livePage.url, checked_at: new Date().toISOString() }); }
    catch { return { allow: false, reason: 'Could not refresh the verified BrowserOS page state.' }; }
    return { allow: true };
  }

  const responseIds = [...new Set(collectTabIds(toolResponse))];
  const responseUrls = collectUrlValues(toolResponse);
  if ((responseIds.length && (responseIds.length !== 1 || responseIds[0] !== state.tab_id))
    || !responseUrls.length
    || responseUrls.some((raw) => { try { return new URL(raw).origin !== origin; } catch { return true; } })) {
    try { fs.rmSync(statePath, { force: true }); } catch {}
    return { allow: false, reason: 'BrowserOS response did not confirm the same job tab and its current chartered local URL; tab state cleared.' };
  }
  try { writeState(statePath, { ...state, active_url: livePage.url, checked_at: new Date().toISOString() }); }
  catch { return { allow: false, reason: 'Could not update the verified BrowserOS page state.' }; }
  return { allow: true };
}
