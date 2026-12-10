import fs from 'node:fs';
import path from 'node:path';

export const RUNTIME_DEFAULTS = Object.freeze({
  NEON_DEV_HOURS: 6, NEON_ORCHESTRATOR_INTERVAL_MIN: 20,
  NEON_ORCHESTRATOR_MAX_INTERVAL_MIN: 30, NEON_HEARTBEAT_SEC: 60,
  NEON_JOB_LEASE_TTL_SEC: 180,
  NEON_ORCHESTRATOR_RUN_TIMEOUT_SEC: 3600,
  NEON_ORCHESTRATOR_RETRY_BASE_SEC: 30, NEON_ORCHESTRATOR_RETRY_MAX_SEC: 300,
  NEON_SESSION_FINALIZE_RESERVE_SEC: 300,
  NEON_SESSION_LOG_MAX_BYTES: 500000000,
  NEON_JOB_LOG_MAX_BYTES: 500000000, NEON_EVENT_LOG_MAX_BYTES: 50000000, NEON_STATE_MAX_JOBS: 500,
  NEON_WORKER_TIMEOUT_SEC: 1200, NEON_TARGET_WAVE_SIZE_MIN: 20,
  NEON_TARGET_WAVE_SIZE_MAX: 30, NEON_MAX_FIX_ROUNDS_PER_WAVE: 2,
  NEON_MIN_WORKERS_PER_WAVE: 1, NEON_BROWSEROS_START_TIMEOUT_SEC: 45,
  CODEX_AUTO_ROTATE_TOKENS: 70000, CODEX_LANE_IDLE_MINUTES: 45,
  CODEX_DEFAULT_MAX_COMMANDS: 100, CODEX_MAX_REPEAT_ACTIONS: 3,
  CODEX_MAX_NO_PROGRESS_SEC: 480, CODEX_PROGRESS_CHECK_INTERVAL_SEC: 300,
  CODEX_MAX_OUTPUT_CHARS: 4000, CODEX_MAX_CONCURRENCY: 4,
  NEON_DOC_MAX_BYTES: 4000, NEON_DOC_INDEX_MAX_BYTES: 1500,
  NEON_DOC_CURATION_EVERY_WAVES: 2,
});

const SECRET_KEY = /(?:PASSWORD|SECRET|PRIVATE|CREDENTIAL|DATABASE_URL|DB_URL|DSN|COOKIE|AUTHORIZATION|AUTH_TOKEN|BEARER|JWT|ACCESS_TOKEN|(?:^|_)KEY$|(?:^|_)TOKEN$|EMAIL|(?:^|_)(?:URL|URI)$)/i;
const BOUNDS = {
  NEON_DEV_HOURS: [0.25, 168], NEON_ORCHESTRATOR_INTERVAL_MIN: [0.1, 30],
  NEON_ORCHESTRATOR_MAX_INTERVAL_MIN: [1, 60], NEON_HEARTBEAT_SEC: [5, 600],
  NEON_JOB_LEASE_TTL_SEC: [30, 3600],
  NEON_ORCHESTRATOR_RUN_TIMEOUT_SEC: [60, 7200],
  NEON_ORCHESTRATOR_RETRY_BASE_SEC: [5, 3600],
  NEON_ORCHESTRATOR_RETRY_MAX_SEC: [5, 7200],
  NEON_SESSION_FINALIZE_RESERVE_SEC: [60, 3600],
  NEON_SESSION_LOG_MAX_BYTES: [10000000, 10000000000],
  NEON_JOB_LOG_MAX_BYTES: [10000000, 10000000000], NEON_EVENT_LOG_MAX_BYTES: [1000000, 2000000000], NEON_STATE_MAX_JOBS: [100, 5000],
  NEON_WORKER_TIMEOUT_SEC: [15, 1500], NEON_TARGET_WAVE_SIZE_MIN: [1, 120],
  NEON_TARGET_WAVE_SIZE_MAX: [1, 120], NEON_MAX_FIX_ROUNDS_PER_WAVE: [0, 5],
  NEON_MIN_WORKERS_PER_WAVE: [1, 4], NEON_BROWSEROS_START_TIMEOUT_SEC: [5, 180],
  CODEX_AUTO_ROTATE_TOKENS: [32000, 185000], CODEX_LANE_IDLE_MINUTES: [5, 240],
  CODEX_DEFAULT_MAX_COMMANDS: [5, 120], CODEX_MAX_REPEAT_ACTIONS: [2, 5],
  CODEX_MAX_NO_PROGRESS_SEC: [30, 3600], CODEX_PROGRESS_CHECK_INTERVAL_SEC: [5, 3600],
  CODEX_MAX_OUTPUT_CHARS: [500, 20000], CODEX_MAX_CONCURRENCY: [1, 4],
  NEON_DOC_MAX_BYTES: [500, 20000], NEON_DOC_INDEX_MAX_BYTES: [300, 5000],
  NEON_DOC_CURATION_EVERY_WAVES: [1, 20],
};

export function parseEnv(text = '') {
  const result = {};
  for (const raw of text.split(/\r?\n/)) {
    const m = raw.trim().match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let value = m[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, '').trim();
    result[m[1]] = value;
  }
  return result;
}

export function buildRuntimeConfig(source = {}, now = new Date()) {
  const config = {};
  for (const [key, fallback] of Object.entries(RUNTIME_DEFAULTS)) {
    const [min, max] = BOUNDS[key];
    const n = Number(source[key] ?? fallback);
    config[key] = Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
  }
  if (config.NEON_ORCHESTRATOR_MAX_INTERVAL_MIN < config.NEON_ORCHESTRATOR_INTERVAL_MIN) {
    config.NEON_ORCHESTRATOR_MAX_INTERVAL_MIN = Math.min(60, config.NEON_ORCHESTRATOR_INTERVAL_MIN + 10);
  }
  if (config.NEON_TARGET_WAVE_SIZE_MAX < config.NEON_TARGET_WAVE_SIZE_MIN) {
    config.NEON_TARGET_WAVE_SIZE_MAX = config.NEON_TARGET_WAVE_SIZE_MIN;
  }
  return { version: 1, generated_at: now.toISOString(), ...config };
}

export function writeRuntimeConfig(root, source = process.env) {
  const envFile = path.join(root, '.env');
  const values = { ...parseEnv(fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8') : ''), ...source };
  const config = buildRuntimeConfig(values);
  const dir = path.join(root, '.neon');
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, 'runtime-config.json');
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, target);
  return config;
}

export function readRuntimeConfig(root) {
  const file = path.join(root, '.neon', 'runtime-config.json');
  try { return buildRuntimeConfig(JSON.parse(fs.readFileSync(file, 'utf8'))); }
  catch { return buildRuntimeConfig(parseEnv(fs.existsSync(path.join(root, '.env')) ? fs.readFileSync(path.join(root, '.env'), 'utf8') : '')); }
}

export function isSensitiveKey(key) { return SECRET_KEY.test(String(key)); }
