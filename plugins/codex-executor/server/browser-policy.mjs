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

function collectUrlValues(value, key = '', found = []) {
  if (Array.isArray(value)) {
    for (const item of value) collectUrlValues(item, key, found);
  } else if (value && typeof value === 'object') {
    for (const [childKey, child] of Object.entries(value)) collectUrlValues(child, childKey, found);
  } else if (typeof value === 'string' && /(?:url|href|uri|origin|target)/i.test(key)) {
    const raw = value.trim();
    if (/^https?:\/\//i.test(raw)) found.push(raw);
  }
  return found;
}

function exactOriginUrls(value, expectedOrigin) {
  const urls = collectUrlValues(value);
  return urls.length > 0 && urls.every((raw) => {
    try { return new URL(raw).origin === expectedOrigin; } catch { return false; }
  });
}

export function checkBrowserToolUse({ toolName, toolInput, expectedOrigin, statePath = '', event = 'PreToolUse', toolResponse = null }) {
  const origin = normalizeLocalBrowserOrigin(expectedOrigin);
  if (!origin) return { allow: false, reason: 'BrowserOS is blocked because no valid local browser_origin is configured.' };
  const prefix = 'mcp__browseros-neo__';
  if (typeof toolName !== 'string' || !toolName.startsWith(prefix)) return { allow: false, reason: 'Only the BrowserOS Neo MCP server is allowed for this role.' };
  const tool = toolName.slice(prefix.length);
  if (!BROWSEROS_AUTONOMOUS_TOOLS.includes(tool)) return { allow: false, reason: `BrowserOS tool ${tool || '(unknown)'} is outside the autonomous local-page allowlist.` };

  if (tool === 'tabs') {
    if (event === 'PostToolUse') {
      const failed = toolResponse?.isError === true || toolResponse?.error != null;
      if (failed) {
        try { fs.rmSync(statePath, { force: true }); } catch {}
      } else if (statePath) {
        try {
          fs.mkdirSync(path.dirname(statePath), { recursive: true, mode: 0o700 });
          fs.writeFileSync(statePath, `${origin}\n`, { mode: 0o600 });
        } catch { return { allow: false, reason: 'Could not record the scoped BrowserOS tab state.' }; }
      }
    }
    if (event !== 'PostToolUse' && (toolInput?.action !== 'new' || !exactOriginUrls(toolInput, origin))) {
      return { allow: false, reason: 'BrowserOS may create only a new tab at the chartered local origin; listing or controlling other tabs is blocked.' };
    }
    return { allow: true };
  }

  if (tool === 'navigate') {
    if (!exactOriginUrls(toolInput, origin)) return { allow: false, reason: 'BrowserOS navigation must name a URL on the chartered local origin.' };
    if (event === 'PostToolUse') {
      const failed = toolResponse?.isError === true || toolResponse?.error != null;
      if (failed) {
        try { fs.rmSync(statePath, { force: true }); } catch {}
      } else if (statePath) {
        try {
          fs.mkdirSync(path.dirname(statePath), { recursive: true, mode: 0o700 });
          fs.writeFileSync(statePath, `${origin}\n`, { mode: 0o600 });
        } catch { return { allow: false, reason: 'Could not record the scoped BrowserOS navigation state.' }; }
      }
    }
    return { allow: true };
  }

  if (event === 'PreToolUse') {
    let activeOrigin = '';
    try { activeOrigin = fs.readFileSync(statePath, 'utf8').trim(); } catch {}
    if (activeOrigin !== origin) return { allow: false, reason: 'Navigate to the chartered local origin before reading BrowserOS page content.' };
    const explicitUrls = collectUrlValues(toolInput);
    if (explicitUrls.some((raw) => {
      try { return new URL(raw).origin !== origin; } catch { return true; }
    })) return { allow: false, reason: 'BrowserOS read calls may not target a URL outside the chartered local origin.' };
  }
  return { allow: true };
}
