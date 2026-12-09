#!/usr/bin/env bash
set -euo pipefail
_SELF="$(readlink -f "${BASH_SOURCE[0]}" 2>/dev/null || printf '%s' "${BASH_SOURCE[0]}")"
PORTABLE_ROOT="$(cd "$(dirname "$_SELF")" && pwd)"
exec "$PORTABLE_ROOT/bin/neon-doctor" "$@"
