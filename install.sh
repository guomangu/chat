#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Central idempotent installer, relocator & configurator for ChatGPT/Codex Luna.
# Safe to re-run anytime after moving the folder or updating .env.
# ==============================================================================

_SELF="$(readlink -f "${BASH_SOURCE[0]}" 2>/dev/null || printf '%s' "${BASH_SOURCE[0]}")"
PORTABLE_ROOT="$(cd "$(dirname "$_SELF")" && pwd)"

RUN_MODE="quick"
FORCE_SYNC_AUTH=0
FORCE_SYNC_CONFIG=0
RUN_LOGIN=0
UPDATE_CODEX=0
USE_SYSTEM_CODEX=0
INSTALL_DEPS=0
LINK_PATH_BINS=1

usage() {
  cat << 'EOF'
Usage: ./install.sh [options]

Options:
  --quick           Exécute doctor.sh --quick en fin d'installation (défaut)
  --live            Exécute doctor.sh --live (test MCP + gpt-6-luna réel)
  --sync-auth       Resynchronise auth.json & models_cache.json depuis ~/.codex
  --sync-config     Régénère codex-home/config.toml depuis .env
  --login           Lance 'codex login' dans codex-home si non connecté
  --update-codex    Installe/met à jour @openai/codex@latest dans runtime/
  --system-codex    Réutilise le codex système sans installer runtime/ si absent
  --install-deps    Installe les paquets Fedora manquants via sudo dnf
  --no-path-links   Ne crée pas les liens ~/.local/bin/neon-*
  -h, --help        Affiche cette aide
EOF
}

for arg in "$@"; do
  case "$arg" in
    --quick) RUN_MODE="quick" ;;
    --live) RUN_MODE="live" ;;
    --sync-auth) FORCE_SYNC_AUTH=1 ;;
    --sync-config) FORCE_SYNC_CONFIG=1 ;;
    --login) RUN_LOGIN=1 ;;
    --update-codex) UPDATE_CODEX=1 ;;
    --system-codex) USE_SYSTEM_CODEX=1 ;;
    --install-deps) INSTALL_DEPS=1 ;;
    --no-path-links) LINK_PATH_BINS=0 ;;
    -h|--help) usage; exit 0 ;;
    *)
      echo "[install] Option inconnue : $arg" >&2
      usage >&2
      exit 1
      ;;
  esac
done

log()  { echo "[install] $*"; }
warn() { echo "[install] WARN: $*" >&2; }
die()  { echo "[install] ERREUR: $*" >&2; exit 1; }

# 1. Arborescence portable & droits d'exécution
mkdir -p "$PORTABLE_ROOT"/{runtime,codex-home,plugins/codex-executor/data/loops,cache/github,bin,workspace}

chmod +x "$PORTABLE_ROOT/install.sh" "$PORTABLE_ROOT/env.sh" "$PORTABLE_ROOT/doctor.sh"
for _bin in "$PORTABLE_ROOT"/bin/neon-*; do
  [ -e "$_bin" ] && chmod +x "$_bin"
done

# 2. Centralisation .env (créé depuis .env.example si absent)
if [ ! -f "$PORTABLE_ROOT/.env" ] && [ -f "$PORTABLE_ROOT/.env.example" ]; then
  cp "$PORTABLE_ROOT/.env.example" "$PORTABLE_ROOT/.env"
  log "Fichier central .env créé depuis .env.example ($PORTABLE_ROOT/.env)"
fi

# 3. Prérequis système Fedora
check_prereqs() {
  local missing_pkgs=()
  command -v git >/dev/null 2>&1 || missing_pkgs+=(git)
  if command -v node >/dev/null 2>&1; then
    local node_major
    node_major="$(node -v | sed 's/^v//' | cut -d. -f1)"
    if [ "${node_major:-0}" -lt 20 ]; then
      missing_pkgs+=(nodejs)
    fi
  else
    missing_pkgs+=(nodejs)
  fi
  command -v npm >/dev/null 2>&1 || missing_pkgs+=(npm)
  command -v curl >/dev/null 2>&1 || missing_pkgs+=(curl)

  if [ "${#missing_pkgs[@]}" -gt 0 ]; then
    if [ "$INSTALL_DEPS" -eq 1 ] && command -v dnf >/dev/null 2>&1; then
      log "Installation des prérequis Fedora manquants : ${missing_pkgs[*]}"
      sudo dnf install -y "${missing_pkgs[@]}"
    else
      die "Prérequis manquants (${missing_pkgs[*]}). Relancer avec --install-deps ou : sudo dnf install -y ${missing_pkgs[*]}"
    fi
  fi
}

check_prereqs

# Charger la configuration centrale (.env + valeurs calculées)
# shellcheck source=env.sh
source "$PORTABLE_ROOT/env.sh"

# 4. Binaire Codex CLI (runtime portable ou fallback système)
if [ "$UPDATE_CODEX" -eq 1 ] || { [ ! -x "$PORTABLE_ROOT/runtime/node_modules/.bin/codex" ] && [ "$USE_SYSTEM_CODEX" -eq 0 ]; }; then
  if [ "$UPDATE_CODEX" -eq 0 ] && command -v codex >/dev/null 2>&1; then
    log "Installation de @openai/codex dans runtime/ (portabilité complète)..."
  else
    log "Installation/mise à jour de @openai/codex@latest dans $PORTABLE_ROOT/runtime ..."
  fi
  if ! npm install --prefix "$PORTABLE_ROOT/runtime" @openai/codex@latest; then
    if command -v codex >/dev/null 2>&1; then
      warn "npm install impossible ; bascule sur le Codex système ($(command -v codex))"
    else
      die "Échec de l'installation de @openai/codex et aucun binaire codex système trouvé."
    fi
  fi
  # Recharger env.sh pour rafraîchir CODEX_BIN / rg
  source "$PORTABLE_ROOT/env.sh"
fi

[ -x "$CODEX_BIN" ] || die "Binaire Codex introuvable ($CODEX_BIN)."

# 5. Configuration isolée codex-home/config.toml synchronisée avec .env
CONFIG_TOML="$CODEX_HOME/config.toml"
write_managed_config() {
  local tmp_cfg
  tmp_cfg="$(mktemp)"
  cat << EOF > "$tmp_cfg"
# Managed by install.sh from .env (ChatGPT OAuth + $CODEX_DEFAULT_MODEL)
model = "$CODEX_DEFAULT_MODEL"
model_reasoning_effort = "$CODEX_DEFAULT_REASONING_EFFORT"
approval_policy = "$CODEX_APPROVAL_POLICY"
sandbox_mode = "$CODEX_SANDBOX_MODE"
suppress_unstable_features_warning = true

[mcp_servers.codex-worker]
command = "node"
args = ["$PORTABLE_ROOT/plugins/codex-executor/server/index.mjs", "--data-dir=$PORTABLE_ROOT/plugins/codex-executor/data"]
EOF
  if [ -n "${NEON_BROWSEROS_MCP_URL:-}" ]; then
    cat << EOF >> "$tmp_cfg"

[mcp_servers.browseros-neo]
url = "$NEON_BROWSEROS_MCP_URL"
EOF
  fi
  if [ ! -f "$CONFIG_TOML" ] || ! cmp -s "$tmp_cfg" "$CONFIG_TOML"; then
    mv "$tmp_cfg" "$CONFIG_TOML"
    log "Configuration Codex mise à jour : $CONFIG_TOML ($CODEX_DEFAULT_MODEL / $CODEX_DEFAULT_REASONING_EFFORT)"
  else
    rm -f "$tmp_cfg"
  fi
}

if [ ! -f "$CONFIG_TOML" ] || [ "$FORCE_SYNC_CONFIG" -eq 1 ] || grep -qE '^# (Portable isolated CODEX_HOME|Managed by install\.sh)' "$CONFIG_TOML" 2>/dev/null; then
  write_managed_config
fi

"$CODEX_BIN" --strict-config --version >/dev/null 2>&1 || die "config.toml invalide ($CONFIG_TOML)"

# 6. Synchronisation automatique de la session ChatGPT OAuth déjà connectée (~/.codex -> codex-home/)
PORTABLE_AUTH_OK=0
if [ -f "$CODEX_HOME/auth.json" ] && "$CODEX_BIN" login status >/dev/null 2>&1; then
  PORTABLE_AUTH_OK=1
fi

HOST_CODEX_HOME="${HOST_CODEX_HOME:-$HOME/.codex}"
if [ "$PORTABLE_AUTH_OK" -eq 0 ] || [ "$FORCE_SYNC_AUTH" -eq 1 ]; then
  if [ -f "$HOST_CODEX_HOME/auth.json" ] && CODEX_HOME="$HOST_CODEX_HOME" "$CODEX_BIN" login status >/dev/null 2>&1; then
    install -m 600 "$HOST_CODEX_HOME/auth.json" "$CODEX_HOME/auth.json"
    if [ -f "$HOST_CODEX_HOME/models_cache.json" ]; then
      install -m 644 "$HOST_CODEX_HOME/models_cache.json" "$CODEX_HOME/models_cache.json"
    fi
    if "$CODEX_BIN" login status >/dev/null 2>&1; then
      PORTABLE_AUTH_OK=1
      log "Session OAuth ChatGPT active importée depuis $HOST_CODEX_HOME vers $CODEX_HOME"
    else
      warn "auth.json copié depuis $HOST_CODEX_HOME mais 'codex login status' a échoué"
    fi
  elif [ -f "$HOST_CODEX_HOME/models_cache.json" ] && [ ! -f "$CODEX_HOME/models_cache.json" ]; then
    install -m 644 "$HOST_CODEX_HOME/models_cache.json" "$CODEX_HOME/models_cache.json"
  fi
elif [ -f "$HOST_CODEX_HOME/models_cache.json" ] && { [ ! -f "$CODEX_HOME/models_cache.json" ] || [ "$HOST_CODEX_HOME/models_cache.json" -nt "$CODEX_HOME/models_cache.json" ]; }; then
  install -m 644 "$HOST_CODEX_HOME/models_cache.json" "$CODEX_HOME/models_cache.json"
fi

if [ "$PORTABLE_AUTH_OK" -eq 0 ] && [ "$RUN_LOGIN" -eq 1 ]; then
  log "Ouverture de la connexion OAuth ChatGPT dans $CODEX_HOME ..."
  "$CODEX_BIN" login
  "$CODEX_BIN" login status >/dev/null 2>&1 && PORTABLE_AUTH_OK=1 || true
fi

if [ "$PORTABLE_AUTH_OK" -eq 0 ]; then
  warn "Aucune session OAuth active dans $CODEX_HOME — exécuter 'neon-codex login' (ou './install.sh --login')."
fi

# 7. Le serveur codex-worker est enregistré dans codex-home/config.toml.
# Aucune dépendance à un IDE ou à un plugin hôte n'est nécessaire.
mkdir -p "$PORTABLE_ROOT/plugins/codex-executor/data/loops" "$PORTABLE_ROOT/workspace"
log "Serveur MCP codex-worker configuré pour le CODEX_HOME portable"

# 8. Exposition globale des commandes neon-* dans ~/.local/bin (sans écraser codex système)
if [ "$LINK_PATH_BINS" -eq 1 ]; then
  mkdir -p "$HOME/.local/bin"
  for _bin in "$PORTABLE_ROOT"/bin/neon-*; do
    [ -x "$_bin" ] || continue
    _name="$(basename "$_bin")"
    _dest="$HOME/.local/bin/$_name"
    if [ ! -e "$_dest" ] || [ -L "$_dest" ]; then
      ln -sfn "$_bin" "$_dest"
    else
      warn "Ignoré $_dest (fichier non-lien existant)"
    fi
  done
  log "Commandes CLI liées dans $HOME/.local/bin/ (neon-doctor, neon-project-init, neon-github-harvester, neon-loop-checkpoint, neon-wait-jobs, neon-prod-verify, neon-handoff, neon-codex)"
  case ":$PATH:" in
    *":$HOME/.local/bin:"*) ;;
    *) warn "$HOME/.local/bin n'est pas dans PATH ; ajoutez-le ou utilisez 'source $PORTABLE_ROOT/env.sh'" ;;
  esac
fi

echo ""
log "Résumé configuration (.env) : ${NEON_DEV_HOURS}h (${NEON_DEV_MINUTES} min) · mode objectifs (worker timeout ${NEON_WORKER_TIMEOUT_SEC}s) · ${CODEX_DEFAULT_MODEL} (${CODEX_DEFAULT_REASONING_EFFORT})"
echo ""

# 9. Diagnostic final
if [ "$RUN_MODE" = "live" ]; then
  exec "$PORTABLE_ROOT/doctor.sh" --live
else
  exec "$PORTABLE_ROOT/doctor.sh" --quick
fi
