import { checkBrowserToolUse } from './browser-policy.mjs';

let input = '';
for await (const chunk of process.stdin) {
  input += chunk;
  if (input.length > 256_000) break;
}

let event;
try { event = JSON.parse(input); }
catch { event = null; }

const decision = event && await checkBrowserToolUse({
  toolName: event.tool_name,
  toolInput: event.tool_input,
  toolResponse: event.tool_response,
  expectedOrigin: process.env.NEON_BROWSER_ALLOWED_ORIGIN,
  endpoint: process.env.NEON_BROWSEROS_MCP_URL,
  statePath: process.env.NEON_BROWSER_GUARD_STATE,
  event: event.hook_event_name,
});

if (!decision?.allow) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: event?.hook_event_name || 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: decision?.reason || 'BrowserOS guard rejected an invalid hook request.',
    },
  }));
}
