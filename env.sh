#!/usr/bin/env bash
# Portable environment loader for Neon + Codex Luna stack
# Reads central settings from $PORTABLE_ROOT/.env while preserving explicit caller overrides.

_NEON_SELF="${BASH_SOURCE[0]}"
if command -v readlink >/dev/null 2>&1; then
  _NEON_REAL="$(readlink -f "$_NEON_SELF" 2>/dev/null || printf '%s' "$_NEON_SELF")"
else
  _NEON_REAL="$_NEON_SELF"
fi
_NEON_ENV_DIR="$(cd "$(dirname "$_NEON_REAL")" && pwd)"

export PORTABLE_ROOT="$_NEON_ENV_DIR"
export CODEX_HOME="${PORTABLE_CODEX_HOME:-$PORTABLE_ROOT/codex-home}"

_neon_load_dotenv() {
  local env_file="$1"
  [ -f "$env_file" ] || return 0
  local line key val
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    case "$line" in
      ''|'#'*) continue ;;
    esac
    # Trim leading whitespace
    line="${line#"${line%%[![:space:]]*}"}"
    case "$line" in
      ''|'#'*) continue ;;
      export[[:space:]]*) line="${line#export}"; line="${line#"${line%%[![:space:]]*}"}" ;;
    esac
    [[ "$line" == *=* ]] || continue
    key="${line%%=*}"
    val="${line#*=}"
    # Trim whitespace around key
    key="${key%"${key##*[![:space:]]}"}"
    [[ "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
    # Trim leading whitespace on value
    val="${val#"${val%%[![:space:]]*}"}"
    if [[ "$val" =~ ^\"(.*)\"[[:space:]]*(#.*)?$ ]]; then
      val="${BASH_REMATCH[1]}"
    elif [[ "$val" =~ ^\'(.*)\'[[:space:]]*(#.*)?$ ]]; then
      val="${BASH_REMATCH[1]}"
    else
      val="${val%%#*}"
      val="${val%"${val##*[![:space:]]}"}"
    fi
    # Respect already exported non-empty caller overrides
    if [ -z "${!key:-}" ] && [ -n "$val" ]; then
      export "$key=$val"
    fi
  done < "$env_file"
}

_neon_load_dotenv "$PORTABLE_ROOT/.env"

# Re-evaluate CODEX_HOME if PORTABLE_CODEX_HOME came from .env
export CODEX_HOME="${PORTABLE_CODEX_HOME:-$PORTABLE_ROOT/codex-home}"

if [ -x "$PORTABLE_ROOT/runtime/node_modules/.bin/codex" ]; then
  export CODEX_BIN="$PORTABLE_ROOT/runtime/node_modules/.bin/codex"
elif command -v codex >/dev/null 2>&1; then
  export CODEX_BIN="$(command -v codex)"
else
  export CODEX_BIN="$PORTABLE_ROOT/runtime/node_modules/.bin/codex"
fi

# Supervision timing (goal-driven NEON_DEV_HOURS + NEON_WORKER_TIMEOUT_SEC; legacy cycle vars remain optional fallback)
export NEON_DEV_HOURS="${NEON_DEV_HOURS:-6}"
export NEON_WORKER_TIMEOUT_SEC="${NEON_WORKER_TIMEOUT_SEC:-1200}"
if ! [[ "$NEON_WORKER_TIMEOUT_SEC" =~ ^[0-9]+$ ]] || [ "$NEON_WORKER_TIMEOUT_SEC" -gt 1500 ]; then
  export NEON_WORKER_TIMEOUT_SEC=1200
elif [ "$NEON_WORKER_TIMEOUT_SEC" -lt 15 ]; then
  export NEON_WORKER_TIMEOUT_SEC=15
fi
export NEON_ORCHESTRATOR_INTERVAL_MIN="${NEON_ORCHESTRATOR_INTERVAL_MIN:-20}"
export NEON_ORCHESTRATOR_MAX_INTERVAL_MIN="${NEON_ORCHESTRATOR_MAX_INTERVAL_MIN:-30}"
export NEON_ORCHESTRATOR_RETRY_BASE_SEC="${NEON_ORCHESTRATOR_RETRY_BASE_SEC:-30}"
export NEON_ORCHESTRATOR_RETRY_MAX_SEC="${NEON_ORCHESTRATOR_RETRY_MAX_SEC:-300}"
export NEON_MIN_WORKERS_PER_WAVE="${NEON_MIN_WORKERS_PER_WAVE:-1}"
export NEON_BROWSEROS_START_TIMEOUT_SEC="${NEON_BROWSEROS_START_TIMEOUT_SEC:-45}"
export NEON_HEARTBEAT_SEC="${NEON_HEARTBEAT_SEC:-60}"
export NEON_JOB_LEASE_TTL_SEC="${NEON_JOB_LEASE_TTL_SEC:-180}"
export NEON_ORCHESTRATOR_RUN_TIMEOUT_SEC="${NEON_ORCHESTRATOR_RUN_TIMEOUT_SEC:-3600}"
export NEON_SESSION_FINALIZE_RESERVE_SEC="${NEON_SESSION_FINALIZE_RESERVE_SEC:-300}"
export NEON_SESSION_LOG_MAX_BYTES="${NEON_SESSION_LOG_MAX_BYTES:-500000000}"
export NEON_TARGET_WAVE_SIZE_MIN="${NEON_TARGET_WAVE_SIZE_MIN:-20}"
export NEON_TARGET_WAVE_SIZE_MAX="${NEON_TARGET_WAVE_SIZE_MAX:-30}"
export NEON_MAX_FIX_ROUNDS_PER_WAVE="${NEON_MAX_FIX_ROUNDS_PER_WAVE:-2}"
export NEON_CHECK_INTERVAL_MINUTES="${NEON_CHECK_INTERVAL_MINUTES:-$(( (NEON_WORKER_TIMEOUT_SEC + 59) / 60 ))}"
if [ -z "${NEON_DEV_MINUTES:-}" ]; then
  if [[ "$NEON_DEV_HOURS" =~ ^[0-9]+$ ]]; then
    export NEON_DEV_MINUTES=$((NEON_DEV_HOURS * 60))
  elif command -v awk >/dev/null 2>&1; then
    export NEON_DEV_MINUTES="$(awk -v h="$NEON_DEV_HOURS" 'BEGIN { m = int(h * 60 + 0.5); print (m > 0 ? m : 300) }')"
  else
    export NEON_DEV_MINUTES=300
  fi
fi
export NEON_CHECK_INTERVAL_SEC="${NEON_CHECK_INTERVAL_SEC:-$NEON_WORKER_TIMEOUT_SEC}"
if [ -z "${NEON_MAX_CONTROL_CYCLES:-}" ]; then
  if [ "$NEON_CHECK_INTERVAL_MINUTES" -gt 0 ] 2>/dev/null; then
    export NEON_MAX_CONTROL_CYCLES=$(( (NEON_DEV_MINUTES + NEON_CHECK_INTERVAL_MINUTES - 1) / NEON_CHECK_INTERVAL_MINUTES ))
  else
    export NEON_MAX_CONTROL_CYCLES=10
  fi
fi

# Codex Luna + cache lane defaults
export CODEX_DEFAULT_MODEL="${CODEX_DEFAULT_MODEL:-gpt-6-luna}"
export CODEX_DEFAULT_REASONING_EFFORT="${CODEX_DEFAULT_REASONING_EFFORT:-medium}"
export CODEX_APPROVAL_POLICY="${CODEX_APPROVAL_POLICY:-never}"
export CODEX_SANDBOX_MODE="${CODEX_SANDBOX_MODE:-workspace-write}"
export CODEX_AUTO_ROTATE_TOKENS="${CODEX_AUTO_ROTATE_TOKENS:-70000}"
export CODEX_LANE_IDLE_MINUTES="${CODEX_LANE_IDLE_MINUTES:-45}"
export CODEX_DEFAULT_MAX_COMMANDS="${CODEX_DEFAULT_MAX_COMMANDS:-100}"
export CODEX_MAX_REPEAT_ACTIONS="${CODEX_MAX_REPEAT_ACTIONS:-3}"
export CODEX_PROGRESS_CHECK_INTERVAL_SEC="${CODEX_PROGRESS_CHECK_INTERVAL_SEC:-300}"
export CODEX_MAX_NO_PROGRESS_SEC="${CODEX_MAX_NO_PROGRESS_SEC:-480}"
export CODEX_MAX_OUTPUT_CHARS="${CODEX_MAX_OUTPUT_CHARS:-4000}"
export NEON_DOC_MAX_BYTES="${NEON_DOC_MAX_BYTES:-4000}"
export NEON_DOC_INDEX_MAX_BYTES="${NEON_DOC_INDEX_MAX_BYTES:-1500}"
export NEON_DOC_CURATION_EVERY_WAVES="${NEON_DOC_CURATION_EVERY_WAVES:-2}"
export CODEX_MAX_CONCURRENCY="${CODEX_MAX_CONCURRENCY:-4}"
export NEON_WORKER_ENV_ALLOWLIST="${NEON_WORKER_ENV_ALLOWLIST:-}"

export NEON_BROWSEROS_MCP_URL="${NEON_BROWSEROS_MCP_URL:-}"
export NEON_BROWSEROS_LAUNCH_BIN="${NEON_BROWSEROS_LAUNCH_BIN:-}"
export NEON_CDP_URL="${NEON_CDP_URL:-http://127.0.0.1:9222}"

# Materialize the non-sensitive effective config atomically for all CLI/runtime consumers.
if command -v node >/dev/null 2>&1; then
  node "$PORTABLE_ROOT/bin/neon-runtime-config" >/dev/null
fi

_prepend_path_once() {
  local dir="$1"
  [ -d "$dir" ] || return 0
  case ":$PATH:" in
    *":$dir:"*) ;;
    *) export PATH="$dir:$PATH" ;;
  esac
}

_prepend_path_once "$PORTABLE_ROOT/runtime/node_modules/.bin"
_prepend_path_once "$PORTABLE_ROOT/bin"

# Expose Codex's bundled ripgrep (rg) if host does not provide rg
if ! command -v rg >/dev/null 2>&1; then
  for _rg_bin in "$PORTABLE_ROOT"/runtime/node_modules/@openai/codex-linux-*/vendor/*/codex-path/rg; do
    if [ -x "$_rg_bin" ]; then
      _prepend_path_once "$(dirname "$_rg_bin")"
      break
    fi
  done
  unset _rg_bin
fi

unset _NEON_SELF _NEON_REAL _NEON_ENV_DIR
unset -f _neon_load_dotenv _prepend_path_once
