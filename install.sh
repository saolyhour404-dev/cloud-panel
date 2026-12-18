#!/usr/bin/env bash
# ============================================================================
# Cloud Panel — one-command installer for Ubuntu 22.04 / 24.04 LTS
# (also works on Debian 12+).
#
# What it does:
#   1. Installs Docker Engine + Compose plugin and base tools.
#   2. Clones Cloud Panel if needed (or uses the current checkout).
#   3. Asks for your admin email + password (and an optional custom domain).
#   4. Generates all secrets, picks a random HTTPS port and writes .env
#      (MySQL 8.4 stores panel data).
#   5. Builds and starts the full stack, waits for it to be healthy and
#      verifies the administrator login.
#
# Default access: https://<server-ip>:<random-port> (HTTPS with a generated
# self-signed IP certificate). If you enter a custom domain, the panel is also
# served at https://<domain> with Let's Encrypt.
#
# Usage:
#   sudo bash install.sh
#   curl -fsSL https://raw.githubusercontent.com/saolyhour404-dev/cloud-panel/main/install.sh | sudo bash
#   curl -fsSL https://raw.githubusercontent.com/saolyhour404-dev/cloud-panel/main/install.sh | sudo bash -s -- --domain panel.example.com
#
# Options:
#   --repo URL             Git repository URL (default: https://github.com/saolyhour404-dev/cloud-panel.git)
#   --branch NAME          Git branch to clone (default: main)
#   --dir DIR              Clone directory (default: /opt/cloud-panel)
#   --domain HOST          Optional custom panel hostname (e.g. panel.example.com or
#                          cloud.example.com); omit to use the default
#                          https://<server-ip>:<random-port> URL only. On a re-run,
#                          pass --domain none to clear a custom domain.
#   --panel-port PORT      Direct HTTPS port (default: random free port 20000-59999)
#   --email EMAIL          Administrator login email
#   --password PASS        Administrator password (otherwise prompted securely)
#   --admin-name NAME      Administrator display name (default: Administrator)
#   --panel-name NAME      Panel title shown in the UI (default: Cloud Panel)
#   --acme-email EMAIL     Let's Encrypt contact email (default: admin email)
#   --public-ip IP         Public IPv4 of this server (default: auto-detected)
#   --cloudflare-token T   Optional scoped Cloudflare token for wildcard SSL
#   --non-interactive      Never prompt; read values from flags / CP_* env vars
#   --skip-docker-install  Require Docker to be installed already
#   --no-start             Write configuration only; do not start containers
#   -h, --help             Show this help
#
# Environment equivalents: CP_REPO_URL, CP_BRANCH, CP_INSTALL_DIR, CP_DOMAIN,
# CP_PANEL_PORT, CP_ADMIN_EMAIL, CP_ADMIN_PASSWORD, CP_ADMIN_NAME, CP_PANEL_NAME,
# CP_ACME_EMAIL, CP_PUBLIC_IP, CP_CLOUDFLARE_TOKEN, CP_NON_INTERACTIVE=1,
# CP_SKIP_DOCKER_INSTALL=1, CP_NO_START=1.
# ============================================================================
set -euo pipefail

ARG_REPO="${CP_REPO_URL:-https://github.com/saolyhour404-dev/cloud-panel.git}"
ARG_BRANCH="${CP_BRANCH:-main}"
ARG_DIR="${CP_INSTALL_DIR:-/opt/cloud-panel}"
ARG_DOMAIN="${CP_DOMAIN:-}"
ARG_PANEL_PORT="${CP_PANEL_PORT:-}"
ARG_EMAIL="${CP_ADMIN_EMAIL:-}"
ARG_PASSWORD="${CP_ADMIN_PASSWORD:-}"
ARG_ADMIN_NAME="${CP_ADMIN_NAME:-}"
ARG_PANEL_NAME="${CP_PANEL_NAME:-}"
ARG_ACME_EMAIL="${CP_ACME_EMAIL:-}"
ARG_PUBLIC_IP="${CP_PUBLIC_IP:-}"
ARG_CF_TOKEN="${CP_CLOUDFLARE_TOKEN:-}"
NON_INTERACTIVE="${CP_NON_INTERACTIVE:-0}"
SKIP_DOCKER_INSTALL="${CP_SKIP_DOCKER_INSTALL:-0}"
NO_START="${CP_NO_START:-0}"

usage() {
  cat <<'USAGE'
Cloud Panel — one-command installer for Ubuntu 22.04/24.04 LTS (Debian 12+)

Usage:
  sudo bash install.sh
  curl -fsSL https://raw.githubusercontent.com/saolyhour404-dev/cloud-panel/main/install.sh | sudo bash
  curl -fsSL https://raw.githubusercontent.com/saolyhour404-dev/cloud-panel/main/install.sh | sudo bash -s -- --domain panel.example.com

Examples:
  Default URL (no domain):   https://<server-ip>:<random-port>
  Custom domain examples:    --domain panel.example.com  or  --domain cloud.example.com
  Point the domain's DNS A record at the server IP before or after installing.

Options:
  --repo URL             Git repository URL (default: https://github.com/saolyhour404-dev/cloud-panel.git)
  --branch NAME          Git branch to clone (default: main)
  --dir DIR              Clone directory (default: /opt/cloud-panel)
  --domain HOST          Custom panel hostname (e.g. panel.example.com or cloud.example.com).
                          Omit for the default https://<ip>:<port> URL; on a re-run pass
                          --domain none to clear a custom domain.
  --panel-port PORT      Direct HTTPS port (default: random free port 20000-59999)
  --email EMAIL          Administrator login email
  --password PASS        Administrator password (otherwise prompted securely)
  --admin-name NAME      Administrator display name (default: Administrator)
  --panel-name NAME      Panel title shown in the UI (default: Cloud Panel)
  --acme-email EMAIL     Let's Encrypt contact email (default: admin email)
  --public-ip IP         Public IPv4 of this server (default: auto-detected)
  --cloudflare-token T   Optional scoped Cloudflare token for wildcard SSL
  --non-interactive      Never prompt; read values from flags / CP_* env vars
  --skip-docker-install  Require Docker to be installed already
  --no-start             Write configuration only; do not start containers
  -h, --help             Show this help
USAGE
}

while [ $# -gt 0 ]; do
  case "$1" in
    --repo) ARG_REPO="${2:?--repo needs a URL}"; shift 2 ;;
    --branch) ARG_BRANCH="${2:?--branch needs a name}"; shift 2 ;;
    --dir) ARG_DIR="${2:?--dir needs a path}"; shift 2 ;;
    --domain) ARG_DOMAIN="${2:?--domain needs a hostname}"; shift 2 ;;
    --panel-port) ARG_PANEL_PORT="${2:?--panel-port needs a port number}"; shift 2 ;;
    --email) ARG_EMAIL="${2:?--email needs an address}"; shift 2 ;;
    --password) ARG_PASSWORD="${2:?--password needs a value}"; shift 2 ;;
    --admin-name) ARG_ADMIN_NAME="${2:?--admin-name needs a value}"; shift 2 ;;
    --panel-name) ARG_PANEL_NAME="${2:?--panel-name needs a value}"; shift 2 ;;
    --acme-email) ARG_ACME_EMAIL="${2:?--acme-email needs an address}"; shift 2 ;;
    --public-ip) ARG_PUBLIC_IP="${2:?--public-ip needs an IPv4}"; shift 2 ;;
    --cloudflare-token) ARG_CF_TOKEN="${2:?--cloudflare-token needs a token}"; shift 2 ;;
    --non-interactive) NON_INTERACTIVE=1; shift ;;
    --skip-docker-install) SKIP_DOCKER_INSTALL=1; shift ;;
    --no-start) NO_START=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1 (use --help)" >&2; exit 1 ;;
  esac
done

if [ -t 1 ] && [ "${NO_COLOR:-}" = "" ]; then
  C_RESET=$'\033[0m'; C_BOLD=$'\033[1m'; C_DIM=$'\033[2m'
  C_GREEN=$'\033[32m'; C_YELLOW=$'\033[33m'; C_RED=$'\033[31m'; C_BLUE=$'\033[34m'
else
  C_RESET=""; C_BOLD=""; C_DIM=""; C_GREEN=""; C_YELLOW=""; C_RED=""; C_BLUE=""
fi

log()  { printf '%s==>%s %s\n' "$C_BLUE$C_BOLD" "$C_RESET" "$*"; }
ok()   { printf '%s  ✓%s %s\n' "$C_GREEN" "$C_RESET" "$*"; }
warn() { printf '%s  !%s %s\n' "$C_YELLOW" "$C_RESET" "$*" >&2; }
die()  { printf '%serror:%s %s\n' "$C_RED$C_BOLD" "$C_RESET" "$*" >&2; exit 1; }

trap 'rc=$?; if [ "$rc" -ne 0 ]; then printf "\n%serror:%s Installation failed (exit %s). Fix the issue above and re-run the installer — existing secrets and data are kept.\n" "$C_RED$C_BOLD" "$C_RESET" "$rc" >&2; fi' EXIT

# ---------------------------------------------------------------------------
# Basic checks
# ---------------------------------------------------------------------------
if [ "$(id -u)" -ne 0 ]; then
  die "Run as root: sudo bash install.sh  (or: curl -fsSL https://raw.githubusercontent.com/saolyhour404-dev/cloud-panel/main/install.sh | sudo bash)"
fi

if [ "${CP_SKIP_OS_CHECK:-0}" != "1" ]; then
  OS_ID=""; OS_LIKE=""; VERSION_CODENAME=""; UBUNTU_CODENAME=""; PRETTY_NAME=""
  if [ -r /etc/os-release ]; then
    # shellcheck disable=SC1091
    . /etc/os-release
    OS_ID="${ID:-}"; OS_LIKE="${ID_LIKE:-}"; PRETTY_NAME="${PRETTY_NAME:-$OS_ID}"
  fi
  case "${OS_ID} ${OS_LIKE}" in
    *ubuntu*|*debian*) ;;
    *) die "This installer supports Ubuntu 22.04/24.04 LTS (and Debian 12+). Detected: ${PRETTY_NAME:-unknown}." ;;
  esac
else
  OS_ID="ubuntu"; OS_LIKE="debian"; VERSION_CODENAME="noble"; UBUNTU_CODENAME="noble"; PRETTY_NAME="Test"
fi

# Terminal input. When the script is piped through curl, stdin is the script
# itself, so every prompt reads from /dev/tty instead.
TTY_OK=0
if [ -e /dev/tty ] && (: </dev/tty) 2>/dev/null; then TTY_OK=1; fi
can_prompt() { [ "$NON_INTERACTIVE" != "1" ] && [ "$TTY_OK" = "1" ]; }

prompt_value() { # varname prompt default
  local __var="$1" __prompt="$2" __default="${3:-}" __answer=""
  can_prompt || return 1
  if [ -n "$__default" ]; then
    read -r -p "  ${__prompt} [${__default}]: " __answer </dev/tty || __answer=""
    __answer="${__answer:-$__default}"
  else
    read -r -p "  ${__prompt}: " __answer </dev/tty || __answer=""
  fi
  printf -v "$__var" '%s' "$__answer"
}

prompt_secret() { # varname prompt
  local __var="$1" __prompt="$2" __answer=""
  can_prompt || return 1
  read -r -s -p "  ${__prompt}: " __answer </dev/tty || __answer=""
  printf '\n' >&2
  printf -v "$__var" '%s' "$__answer"
}

env_get() { # key file
  local key="$1" file="$2" line val
  [ -f "$file" ] || return 0
  line="$(grep -E "^${key}=" "$file" 2>/dev/null | tail -n 1 || true)"
  [ -n "$line" ] || return 0
  val="${line#*=}"
  case "$val" in
    \"*\") val="${val#\"}"; val="${val%\"}" ;;
    \'*\') val="${val#\'}"; val="${val%\'}" ;;
  esac
  printf '%s' "$val"
}

set_env() { # file key value (safe for any characters)
  local file="$1" key="$2" value="$3" tmp
  tmp="$(mktemp)"
  NEW_ENV_VALUE="$value" awk -v k="$key" '
    BEGIN { found = 0; v = ENVIRON["NEW_ENV_VALUE"] }
    index($0, k "=") == 1 { print k "=" v; found = 1; next }
    { print }
    END { if (!found) print k "=" v }
  ' "$file" > "$tmp"
  cat "$tmp" > "$file"
  rm -f "$tmp"
}

dotenv_quote() { # single-quote a value for Compose .env (strips quotes/newlines)
  local v="$1"
  v="${v//$'\n'/ }"; v="${v//$'\r'/ }"; v="${v//\'/}"
  printf "'%s'" "$v"
}

normalize_domain() {
  local d="$1"
  d="$(printf '%s' "$d" | tr -d '[:space:]')"
  d="${d#http://}"; d="${d#https://}"; d="${d%%/*}"; d="${d%.}"
  printf '%s' "$d" | tr '[:upper:]' '[:lower:]'
}

valid_domain() {
  [[ "$1" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$ ]]
}

# Used for --domain/CP_DOMAIN and the interactive prompt.
is_domain_reset_value() {
  case "$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')" in
    none|off|default|no-domain) return 0 ;;
  esac
  return 1
}

default_panel_domain() {
  printf 'panel.%s.sslip.io' "${PUBLIC_IP//./-}"
}

valid_email() {
  [[ "$1" =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$ ]]
}

# RFC 2606 reserves example.com/.org/.net; Let's Encrypt rejects these as ACME
# contact addresses (invalidContact), which would leave every certificate pending.
is_reserved_example_email() {
  local domain
  domain="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')"
  domain="${domain##*@}"
  case "$domain" in
    example.com|example.org|example.net|*.example.com|*.example.org|*.example.net) return 0 ;;
  esac
  return 1
}

valid_password() { # matches Laravel Password::min(12)->letters()->mixedCase()->numbers()->symbols()
  local p="$1"
  [ "${#p}" -ge 12 ] || { VALIDATION_MSG="Password must be at least 12 characters long."; return 1; }
  [[ "$p" =~ [[:lower:]] ]] || { VALIDATION_MSG="Password needs at least one lowercase letter."; return 1; }
  [[ "$p" =~ [[:upper:]] ]] || { VALIDATION_MSG="Password needs at least one uppercase letter."; return 1; }
  [[ "$p" =~ [[:digit:]] ]] || { VALIDATION_MSG="Password needs at least one number."; return 1; }
  [[ "$p" =~ [^[:alnum:]] ]] || { VALIDATION_MSG="Password needs at least one symbol (e.g. ! @ #)."; return 1; }
  return 0
}

detect_public_ip() {
  local ip=""
  if command -v curl >/dev/null 2>&1; then
    ip="$(curl -4 -fsS --max-time 6 https://api.ipify.org 2>/dev/null || true)"
    [ -n "$ip" ] || ip="$(curl -4 -fsS --max-time 6 https://ifconfig.me/ip 2>/dev/null || true)"
  fi
  if [ -z "$ip" ] && command -v hostname >/dev/null 2>&1; then
    ip="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
  fi
  printf '%s' "${ip:-127.0.0.1}"
}

valid_ipv4() {
  [[ "$1" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || return 1
  local IFS=. o
  for o in $1; do [ "$o" -ge 0 ] && [ "$o" -le 255 ] || return 1; done
  return 0
}

valid_port() {
  [[ "$1" =~ ^[0-9]+$ ]] && [ "$1" -ge 1024 ] && [ "$1" -le 65535 ]
}

port_in_use() {
  local port="$1"
  if command -v ss >/dev/null 2>&1; then
    ss -ltnH 2>/dev/null | awk '{print $4}' | grep -Eq "[:.]${port}$" && return 0
  fi
  if command -v netstat >/dev/null 2>&1; then
    netstat -ltn 2>/dev/null | awk '{print $4}' | grep -Eq "[:.]${port}$" && return 0
  fi
  return 1
}

pick_panel_port() {
  local candidate n i
  for i in $(seq 1 40); do
    n="$(od -An -N2 -tu2 /dev/urandom 2>/dev/null | tr -d ' ' || true)"
    [ -n "$n" ] || n="$RANDOM"
    candidate=$((20000 + (n % 40000)))
    if ! port_in_use "$candidate"; then
      printf '%s' "$candidate"
      return 0
    fi
  done
  candidate=8443
  while port_in_use "$candidate"; do candidate=$((candidate + 1)); done
  printf '%s' "$candidate"
}

# ---------------------------------------------------------------------------
# Packages + Docker
# ---------------------------------------------------------------------------
install_packages() {
  if [ "${CP_SKIP_PACKAGES:-0}" = "1" ]; then return 0; fi
  export DEBIAN_FRONTEND=noninteractive
  log "Installing base packages (git, curl, openssl)..."
  apt-get update -y -qq
  apt-get install -y -qq --no-install-recommends ca-certificates curl gnupg git openssl
}

install_docker() {
  if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
    ok "Docker Engine and Compose plugin are already available"
    return 0
  fi
  if [ "$SKIP_DOCKER_INSTALL" = "1" ]; then
    die "Docker Engine + Compose plugin are required. Install Docker or re-run without --skip-docker-install."
  fi

  log "Installing Docker Engine and the Docker Compose plugin..."
  export DEBIAN_FRONTEND=noninteractive
  local distro="debian" codename="${VERSION_CODENAME:-}" arch
  arch="$(dpkg --print-architecture)"
  if [ "$OS_ID" = "ubuntu" ] || [[ " ${OS_LIKE} " == *ubuntu* ]]; then
    distro="ubuntu"
    codename="${UBUNTU_CODENAME:-$VERSION_CODENAME}"
  fi

  local repo_ok=0
  if [ -n "$codename" ]; then
    if (
      install -m 0755 -d /etc/apt/keyrings
      curl -fsSL "https://download.docker.com/linux/${distro}/gpg" -o /etc/apt/keyrings/docker.asc
      chmod a+r /etc/apt/keyrings/docker.asc
      printf 'deb [arch=%s signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/%s %s stable\n' \
        "$arch" "$distro" "$codename" > /etc/apt/sources.list.d/docker.list
      apt-get update -y -qq
      apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
    ); then
      repo_ok=1
    else
      warn "Docker's apt repository failed; falling back to https://get.docker.com"
      rm -f /etc/apt/sources.list.d/docker.list /etc/apt/keyrings/docker.asc
    fi
  fi

  if [ "$repo_ok" != "1" ]; then
    curl -fsSL https://get.docker.com -o /tmp/get-docker.sh
    sh /tmp/get-docker.sh
    rm -f /tmp/get-docker.sh
  fi

  if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
    systemctl enable --now docker >/dev/null 2>&1 || true
  elif command -v service >/dev/null 2>&1; then
    service docker start >/dev/null 2>&1 || true
  fi

  local i
  for i in $(seq 1 30); do
    docker info >/dev/null 2>&1 && break
    sleep 2
  done
  docker info >/dev/null 2>&1 || die "Docker daemon is not running. Start it with: systemctl start docker"
  docker compose version >/dev/null 2>&1 || die "Docker Compose plugin is missing after Docker install."
  ok "Docker ready"
}

# ---------------------------------------------------------------------------
# Source checkout
# ---------------------------------------------------------------------------
resolve_source() {
  local script_path="${BASH_SOURCE[0]:-}" script_dir=""
  if [ -n "$script_path" ] && [ -f "$script_path" ]; then
    script_dir="$(cd "$(dirname "$script_path")" && pwd)"
  fi

  if [ -n "$script_dir" ] && [ -f "$script_dir/docker-compose.yml" ] && [ -d "$script_dir/apps/api" ]; then
    APP_DIR="$script_dir"
    log "Using Cloud Panel source at $APP_DIR"
    return 0
  fi

  if [ -z "$ARG_REPO" ]; then
    die "No Cloud Panel checkout found here. Run this script from the repository, or pass --repo <git-url> (default: https://github.com/saolyhour404-dev/cloud-panel.git)."
  fi

  APP_DIR="$ARG_DIR"
  log "Fetching Cloud Panel source into $APP_DIR..."
  if [ -d "$APP_DIR/.git" ]; then
    ok "Repository already exists at $APP_DIR (using existing checkout)"
  elif [ -e "$APP_DIR" ] && [ -n "$(ls -A "$APP_DIR" 2>/dev/null || true)" ]; then
    die "$APP_DIR exists and is not an empty Git checkout. Move it away or pass --dir <path>."
  else
    mkdir -p "$(dirname "$APP_DIR")"
    git clone --depth 1 --branch "$ARG_BRANCH" "$ARG_REPO" "$APP_DIR"
  fi
}

# ---------------------------------------------------------------------------
# Line endings
# ---------------------------------------------------------------------------
# Files edited/copied on Windows can arrive with CRLF line endings. A CRLF
# shell script breaks with errors like "set: pipefail: invalid option name"
# and makes the api-entrypoint container exit immediately. Strip CR from all
# text files in the checkout before building anything.
normalize_line_endings() {
  local files
  files="$(grep -rIl $'\r' "$APP_DIR" \
    --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=vendor \
    --exclude-dir=data --exclude-dir=logs --exclude=.env 2>/dev/null || true)"
  [ -n "$files" ] || return 0
  printf '%s\n' "$files" | while IFS= read -r file; do
    [ -n "$file" ] && sed -i 's/\r$//' "$file" || true
  done
  log "Normalized Windows (CRLF) line endings in repository files"
}

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------
install_packages
if [ "$NO_START" != "1" ]; then
  install_docker
fi
resolve_source
cd "$APP_DIR"
normalize_line_endings

ENV_FILE="$APP_DIR/.env"
EXISTING=0
if [ -f "$ENV_FILE" ] && [ -n "$(env_get APP_KEY "$ENV_FILE")" ]; then EXISTING=1; fi

ADMIN_PASSWORD_TO_SET=""

if [ "$EXISTING" = "1" ]; then
  log "Existing installation detected at $APP_DIR — keeping current secrets and database."
  DOMAIN="$(normalize_domain "$(env_get PANEL_DOMAIN "$ENV_FILE")")"
  ADMIN_EMAIL="$(env_get ADMIN_EMAIL "$ENV_FILE")"
  ADMIN_NAME="$(env_get ADMIN_NAME "$ENV_FILE")"; ADMIN_NAME="${ADMIN_NAME:-Administrator}"
  PANEL_NAME="$(env_get PANEL_NAME "$ENV_FILE")"; PANEL_NAME="${PANEL_NAME:-Cloud Panel}"
  ACME_EMAIL="$(env_get ACME_EMAIL "$ENV_FILE")"
  PUBLIC_IP="$(env_get PANEL_PUBLIC_IP "$ENV_FILE")"
  if [ -z "$PUBLIC_IP" ]; then
    PUBLIC_IP="$(detect_public_ip)"
    valid_ipv4 "$PUBLIC_IP" || PUBLIC_IP="127.0.0.1"
    set_env "$ENV_FILE" PANEL_PUBLIC_IP "$PUBLIC_IP"
  fi

  PANEL_PORT="$(env_get PANEL_PORT "$ENV_FILE")"
  if [ -n "$ARG_PANEL_PORT" ]; then
    valid_port "$ARG_PANEL_PORT" || die "Invalid --panel-port '$ARG_PANEL_PORT' (use 1024-65535)."
    PANEL_PORT="$ARG_PANEL_PORT"
  fi
  if [ -z "$PANEL_PORT" ]; then
    PANEL_PORT="$(pick_panel_port)"
    ok "Selected direct HTTPS port ${PANEL_PORT}"
  fi
  valid_port "$PANEL_PORT" || die "Invalid PANEL_PORT '$PANEL_PORT' in .env."
  set_env "$ENV_FILE" PANEL_PORT "$PANEL_PORT"

  if [ "$DOMAIN" = "$(default_panel_domain)" ]; then DOMAIN_CUSTOM=0; else DOMAIN_CUSTOM=1; fi
  # Optional overrides (flags or CP_* env vars).
  if [ -n "$ARG_DOMAIN" ]; then
    if is_domain_reset_value "$ARG_DOMAIN"; then
      DOMAIN="$(default_panel_domain)"
      DOMAIN_CUSTOM=0
    else
      DOMAIN="$(normalize_domain "$ARG_DOMAIN")"
      valid_domain "$DOMAIN" || die "Invalid --domain '$ARG_DOMAIN'. Example: panel.example.com or cloud.example.com"
      DOMAIN_CUSTOM=1
    fi
    set_env "$ENV_FILE" PANEL_DOMAIN "$DOMAIN"
    set_env "$ENV_FILE" WS_PUBLIC_URL "wss://${DOMAIN}/ws"
  fi
  valid_domain "$DOMAIN" || die "Invalid PANEL_DOMAIN '${DOMAIN}' in .env. Example: panel.example.com or cloud.example.com"

  if [ -n "$ARG_EMAIL" ]; then
    ADMIN_EMAIL="$(printf '%s' "$ARG_EMAIL" | tr '[:upper:]' '[:lower:]')"
    valid_email "$ADMIN_EMAIL" || die "Invalid --email '$ARG_EMAIL'."
    set_env "$ENV_FILE" ADMIN_EMAIL "$ADMIN_EMAIL"
  fi
  if [ -n "$ARG_ADMIN_NAME" ]; then
    ADMIN_NAME="$ARG_ADMIN_NAME"
    set_env "$ENV_FILE" ADMIN_NAME "$(dotenv_quote "$ADMIN_NAME")"
  fi
  if [ -n "$ARG_PANEL_NAME" ]; then
    PANEL_NAME="$ARG_PANEL_NAME"
    set_env "$ENV_FILE" PANEL_NAME "$(dotenv_quote "$PANEL_NAME")"
  fi
  if [ -n "$ARG_ACME_EMAIL" ]; then
    valid_email "$ARG_ACME_EMAIL" || die "Invalid --acme-email '$ARG_ACME_EMAIL'."
    if is_reserved_example_email "$ARG_ACME_EMAIL"; then
      die "--acme-email cannot use a reserved example.com/.org/.net domain: Let's Encrypt rejects it (invalidContact). Use a real address or omit --acme-email."
    fi
    ACME_EMAIL="$ARG_ACME_EMAIL"
    set_env "$ENV_FILE" ACME_EMAIL "$ACME_EMAIL"
  fi
  if [ -n "$ACME_EMAIL" ] && { ! valid_email "$ACME_EMAIL" || is_reserved_example_email "$ACME_EMAIL"; }; then
    warn "Clearing unusable ACME_EMAIL '$ACME_EMAIL' from .env: Let's Encrypt rejects reserved example domains and certificates would stay pending. Certificates will be requested without a contact email."
    ACME_EMAIL=""
    set_env "$ENV_FILE" ACME_EMAIL ""
  fi
  if [ -n "$ARG_PUBLIC_IP" ]; then
    valid_ipv4 "$ARG_PUBLIC_IP" || die "Invalid --public-ip '$ARG_PUBLIC_IP'."
    PUBLIC_IP="$ARG_PUBLIC_IP"
    set_env "$ENV_FILE" PANEL_PUBLIC_IP "$PUBLIC_IP"
  fi
  if [ -n "$ARG_CF_TOKEN" ]; then
    set_env "$ENV_FILE" CF_DNS_API_TOKEN "$(dotenv_quote "$ARG_CF_TOKEN")"
  fi

  # Backfill secrets required by the MySQL stack on older .env files.
  if [ -z "$(env_get DB_ROOT_PASSWORD "$ENV_FILE")" ]; then
    set_env "$ENV_FILE" DB_ROOT_PASSWORD "$(openssl rand -hex 24)"
    warn "Added a generated DB_ROOT_PASSWORD to .env (required by the MySQL container)."
  fi
  if [ -z "$(env_get AGENT_TOKEN "$ENV_FILE")" ]; then
    set_env "$ENV_FILE" AGENT_TOKEN "$(openssl rand -hex 32)"
  fi
  if [ -z "$(env_get DB_PASSWORD "$ENV_FILE")" ]; then
    set_env "$ENV_FILE" DB_PASSWORD "$(openssl rand -hex 24)"
  fi
  if ! grep -q '^ADMIN_PASSWORD=' "$ENV_FILE"; then
    printf '\nADMIN_PASSWORD=\n' >> "$ENV_FILE"
  fi

  if [ -n "$ARG_PASSWORD" ]; then
    valid_password "$ARG_PASSWORD" || die "$VALIDATION_MSG"
    ADMIN_PASSWORD_TO_SET="$ARG_PASSWORD"
  fi

  if [ -z "$ADMIN_EMAIL" ] || ! valid_email "$ADMIN_EMAIL"; then
    if can_prompt; then
      while :; do
        prompt_value ADMIN_EMAIL "Admin login email" || die "Admin email is required."
        ADMIN_EMAIL="$(printf '%s' "$ADMIN_EMAIL" | tr '[:upper:]' '[:lower:]')"
        valid_email "$ADMIN_EMAIL" && break
        warn "Enter a valid email address."
      done
      set_env "$ENV_FILE" ADMIN_EMAIL "$ADMIN_EMAIL"
    else
      die "Could not read ADMIN_EMAIL from .env; pass --email."
    fi
  fi
  chmod 600 "$ENV_FILE"

else
  # -------------------------------------------------------------------------
  # Fresh installation — collect inputs
  # -------------------------------------------------------------------------
  printf '\n%sCloud Panel installer%s — %s\n\n' "$C_BOLD" "$C_RESET" "${PRETTY_NAME:-Ubuntu}"

  [ -n "$ARG_PUBLIC_IP" ] || ARG_PUBLIC_IP="$(detect_public_ip)"
  valid_ipv4 "$ARG_PUBLIC_IP" || die "Could not determine a valid public IPv4; pass --public-ip."
  PUBLIC_IP="$ARG_PUBLIC_IP"

  if [ -n "$ARG_PANEL_PORT" ]; then
    valid_port "$ARG_PANEL_PORT" || die "Invalid --panel-port '$ARG_PANEL_PORT' (use 1024-65535)."
    PANEL_PORT="$ARG_PANEL_PORT"
  else
    PANEL_PORT="$(pick_panel_port)"
  fi
  ok "Direct HTTPS address will be https://${PUBLIC_IP}:${PANEL_PORT}"

  if is_domain_reset_value "$ARG_DOMAIN"; then ARG_DOMAIN=""; fi
  if [ -z "$ARG_DOMAIN" ] && can_prompt; then
    printf '\n%sCustom panel domain%s (optional)\n' "$C_BOLD" "$C_RESET"
    printf '  Press Enter to use the default URL only: https://%s:%s\n' "$PUBLIC_IP" "$PANEL_PORT"
    printf '  Or enter a hostname such as panel.example.com or cloud.example.com.\n'
    printf '  Point its DNS A record at %s to get trusted HTTPS via Let\x27s Encrypt.\n\n' "$PUBLIC_IP"
    while :; do
      prompt_value ARG_DOMAIN "Panel domain (Enter = default URL)" ""
      [ -z "$ARG_DOMAIN" ] && break
      if is_domain_reset_value "$ARG_DOMAIN"; then ARG_DOMAIN=""; break; fi
      DOMAIN="$(normalize_domain "$ARG_DOMAIN")"
      valid_domain "$DOMAIN" && break
      warn "Invalid domain '$ARG_DOMAIN'. Enter a hostname like panel.example.com or cloud.example.com, or press Enter for the default URL."
      ARG_DOMAIN=""
      DOMAIN=""
    done
  fi
  if [ -z "$ARG_DOMAIN" ]; then
    # A free wildcard-DNS hostname keeps the domain-based Traefik router valid
    # and enables a trusted Let's Encrypt certificate once 80/443 are reachable.
    DOMAIN="$(default_panel_domain)"
    DOMAIN_CUSTOM=0
  else
    DOMAIN="$(normalize_domain "$ARG_DOMAIN")"
    valid_domain "$DOMAIN" || die "Invalid domain '$ARG_DOMAIN'. Example: panel.example.com or cloud.example.com"
    DOMAIN_CUSTOM=1
  fi

  if [ -z "$ARG_EMAIL" ]; then
    if can_prompt; then
      while :; do
        prompt_value ARG_EMAIL "Admin login email" || die "Admin email is required."
        ARG_EMAIL="$(printf '%s' "$ARG_EMAIL" | tr '[:upper:]' '[:lower:]')"
        valid_email "$ARG_EMAIL" && break
        warn "Enter a valid email address."
      done
    else
      die "--email (or CP_ADMIN_EMAIL) is required in non-interactive mode."
    fi
  fi
  ADMIN_EMAIL="$(printf '%s' "$ARG_EMAIL" | tr '[:upper:]' '[:lower:]')"
  valid_email "$ADMIN_EMAIL" || die "Invalid email '$ARG_EMAIL'."

  if [ -z "$ARG_PASSWORD" ]; then
    if can_prompt; then
      while :; do
        prompt_secret ARG_PASSWORD "Admin password (min 12 chars, upper + lower + number + symbol)" || die "Admin password is required."
        if ! valid_password "$ARG_PASSWORD"; then warn "$VALIDATION_MSG"; continue; fi
        prompt_secret PW_CONFIRM "Confirm admin password" || die "Admin password is required."
        [ "$ARG_PASSWORD" = "$PW_CONFIRM" ] || { warn "Passwords do not match."; continue; }
        break
      done
    else
      die "--password (or CP_ADMIN_PASSWORD) is required in non-interactive mode."
    fi
  fi
  valid_password "$ARG_PASSWORD" || die "$VALIDATION_MSG"
  ADMIN_PASSWORD_TO_SET="$ARG_PASSWORD"

  ADMIN_NAME="${ARG_ADMIN_NAME:-Administrator}"
  PANEL_NAME="${ARG_PANEL_NAME:-Cloud Panel}"
  ACME_EMAIL="${ARG_ACME_EMAIL:-$ADMIN_EMAIL}"
  valid_email "$ACME_EMAIL" || die "Invalid --acme-email '$ACME_EMAIL'."
  if is_reserved_example_email "$ACME_EMAIL"; then
    if [ -n "$ARG_ACME_EMAIL" ]; then
      die "--acme-email cannot use a reserved example.com/.org/.net domain: Let's Encrypt rejects it (invalidContact). Use a real address or omit --acme-email."
    fi
    warn "Admin email uses a reserved example domain; leaving ACME_EMAIL empty so Let's Encrypt can issue certificates."
    ACME_EMAIL=""
  fi
  if [ -n "$ARG_CF_TOKEN" ] && ! [[ "$ARG_CF_TOKEN" =~ ^[A-Za-z0-9_-]+$ ]]; then
    die "--cloudflare-token contains unexpected characters."
  fi

  APP_KEY="base64:$(openssl rand -base64 32 | tr -d '\n')"
  AGENT_TOKEN="$(openssl rand -hex 32)"
  DB_PASSWORD="$(openssl rand -hex 24)"
  DB_ROOT_PASSWORD="$(openssl rand -hex 24)"

  log "Writing $ENV_FILE (secrets generated locally)..."
  umask 077
  cat > "$ENV_FILE" <<EOF
# ============================================================================
# Cloud Panel — generated by install.sh on $(date -u +%Y-%m-%dT%H:%M:%SZ)
# Keep this file private (chmod 600). Re-run install.sh to update values.
# Panel metadata is stored in the bundled MySQL 8.4 container (volume cp_mysql_data).
# ============================================================================

# ---- Public panel -----------------------------------------------------------
# Direct HTTPS access: https://<PANEL_PUBLIC_IP>:<PANEL_PORT> (self-signed IP cert)
PANEL_DOMAIN=${DOMAIN}
PANEL_NAME=$(dotenv_quote "$PANEL_NAME")
PANEL_PUBLIC_IP=${PUBLIC_IP}
PANEL_PORT=${PANEL_PORT}
PANEL_NODE_LOCATION='Panel host'
PANEL_DEFAULT_DOMAIN=
PANEL_INTERNAL_DOMAIN=dev.internal
WS_PUBLIC_URL=wss://${DOMAIN}/ws

# ---- Secrets ----------------------------------------------------------------
APP_KEY=${APP_KEY}
AGENT_TOKEN=${AGENT_TOKEN}
DB_DATABASE=cloudpanel
DB_USERNAME=cloudpanel
DB_PASSWORD=${DB_PASSWORD}
DB_ROOT_PASSWORD=${DB_ROOT_PASSWORD}

# ---- Initial administrator --------------------------------------------------
# The password you entered is NOT stored in this file; it is sent to the API
# once during installation and stored only as a bcrypt hash in MySQL.
ADMIN_EMAIL=${ADMIN_EMAIL}
ADMIN_NAME=$(dotenv_quote "$ADMIN_NAME")
ADMIN_PASSWORD=

# ---- TLS / Let's Encrypt ----------------------------------------------------
ACME_EMAIL=${ACME_EMAIL}
CF_DNS_API_TOKEN=$(dotenv_quote "$ARG_CF_TOKEN")
CF_API_EMAIL=
TRAEFIK_CERT_RESOLVER=letsencrypt
TRAEFIK_DNS_CHALLENGE_RESOLVER=cloudflare

# ---- Application ------------------------------------------------------------
APP_ENV=production
APP_DEBUG=false
LOG_CHANNEL=stderr
LOG_LEVEL=info
TIMEZONE=UTC
SESSION_SECURE_COOKIE=true
SESSION_DRIVER=database
QUEUE_CONNECTION=redis
CACHE_STORE=redis
REDIS_CLIENT=predis

# ---- Backups ----------------------------------------------------------------
BACKUP_DISK=local
BACKUP_RETENTION_DAYS=14
BACKUP_S3_KEY=
BACKUP_S3_SECRET=
BACKUP_S3_REGION=
BACKUP_S3_BUCKET=
BACKUP_S3_ENDPOINT=
BACKUP_S3_USE_PATH_STYLE=false

# ---- Optional ---------------------------------------------------------------
GITHUB_TOKEN=
MAIL_MAILER=log
EOF
  chmod 600 "$ENV_FILE"
  umask 022
  ok "Configuration written to $ENV_FILE"
fi

# Best-effort DNS hint (never blocks installation).
DNS_POINTS_HERE=0
if [ "${DOMAIN_CUSTOM:-1}" = "1" ] && command -v getent >/dev/null 2>&1 && [ -n "$PUBLIC_IP" ] && [ "$PUBLIC_IP" != "127.0.0.1" ]; then
  RESOLVED="$(getent ahostsv4 "$DOMAIN" 2>/dev/null | awk '{print $1}' | sort -u | tr '\n' ' ' || true)"
  if [ -z "${RESOLVED// /}" ]; then
    warn "DNS for ${DOMAIN} does not resolve yet. https://${PUBLIC_IP}:${PANEL_PORT} works immediately; the Let's Encrypt certificate is issued automatically on the first HTTPS visit once its A record points to ${PUBLIC_IP}."
  elif ! printf '%s\n' $RESOLVED | grep -qx "$PUBLIC_IP"; then
    warn "DNS for ${DOMAIN} resolves to [${RESOLVED% }], not ${PUBLIC_IP}. If you use a proxy/CDN or NAT this is fine; otherwise update the A record. The Let's Encrypt certificate is issued automatically once the domain reaches this server."
  else
    DNS_POINTS_HERE=1
  fi
fi

if [ "$NO_START" = "1" ]; then
  ok "Configuration complete (--no-start). Start later with: cd $APP_DIR && docker compose up -d --build"
  exit 0
fi

# Open the web ports when UFW is active (SSH is preserved).
if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
  ufw allow OpenSSH >/dev/null 2>&1 || ufw allow 22/tcp >/dev/null 2>&1 || true
  ufw allow 80/tcp >/dev/null 2>&1 || true
  ufw allow 443/tcp >/dev/null 2>&1 || true
  ufw allow "${PANEL_PORT}/tcp" >/dev/null 2>&1 || true
  ok "UFW: allowed ports 22, 80, 443 and ${PANEL_PORT}"
fi

# Docker builds need temporary space for image layers and extension builds.
# On small VPS disks a previous failed build can fill the disk with build cache;
# clear unused builder cache when space is tight and fail early with a clear
# message instead of a cryptic "no space left on device" mid-build.
DOCKER_ROOT="$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || true)"
DOCKER_ROOT="${DOCKER_ROOT:-/var/lib/docker}"
DISK_PATH="$DOCKER_ROOT"
[ -d "$DISK_PATH" ] || DISK_PATH="/"
free_disk_mb() { df -Pm "$1" 2>/dev/null | awk 'NR==2 {print $4}' || true; }
FREE_MB="$(free_disk_mb "$DISK_PATH")"
if [ -n "$FREE_MB" ] && [ "$FREE_MB" -lt 6144 ]; then
  warn "Only ${FREE_MB} MB free on ${DISK_PATH} — pruning unused Docker build cache..."
  docker builder prune -af >/dev/null 2>&1 || true
  FREE_MB="$(free_disk_mb "$DISK_PATH")"
fi
if [ -n "$FREE_MB" ] && [ "$FREE_MB" -lt 3072 ]; then
  die "Not enough free disk space to build Cloud Panel (${FREE_MB} MB available on ${DISK_PATH}, about 3 GB needed). Free some space (for example: docker system df, docker image prune -a) and re-run."
fi

log "Building and starting Cloud Panel (first build can take several minutes)..."
if [ "$EXISTING" = "1" ]; then
  docker compose up -d --build
else
  # ADMIN_PASSWORD is passed only to this command's environment so the first
  # seed creates the account with the password chosen above; it is not persisted.
  ADMIN_EMAIL="$ADMIN_EMAIL" ADMIN_NAME="$ADMIN_NAME" ADMIN_PASSWORD="$ARG_PASSWORD" \
    docker compose up -d --build
fi

container_state() { # service -> health/status string
  local svc="$1" cid
  cid="$(docker compose ps -q "$svc" 2>/dev/null | head -n 1 || true)"
  [ -n "$cid" ] || { printf 'missing'; return 0; }
  docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$cid" 2>/dev/null || printf 'unknown'
}

wait_for_service() { # service timeout_seconds
  local svc="$1" timeout="${2:-420}" waited=0 state
  log "Waiting for ${svc} to become healthy..."
  while [ "$waited" -lt "$timeout" ]; do
    state="$(container_state "$svc")"
    case "$state" in
      healthy|running) ok "${svc} is ${state} (${waited}s)"; return 0 ;;
      exited|dead|missing)
        warn "${svc} stopped (${state})"
        return 1
        ;;
    esac
    sleep 3
    waited=$((waited + 3))
  done
  warn "${svc} did not become healthy within ${timeout}s"
  return 1
}

if ! wait_for_service mysql 180; then
  docker compose ps || true
  docker compose logs --tail=40 mysql || true
  die "MySQL did not start correctly."
fi
if ! wait_for_service api 480; then
  docker compose ps || true
  docker compose logs --tail=80 api || true
  die "The API failed to start."
fi
for svc in dashboard ws-gateway queue scheduler agent; do
  if ! wait_for_service "$svc" 240; then
    docker compose ps || true
    docker compose logs --tail=50 "$svc" || true
    die "$svc failed to start."
  fi
done

# Always make sure the administrator credentials entered/passed work, even if
# the API container had already seeded an account earlier.
if [ -n "$ADMIN_PASSWORD_TO_SET" ]; then
  log "Verifying administrator account ${ADMIN_EMAIL}..."
  if ! docker compose exec -T api php artisan cloud:user "$ADMIN_EMAIL" --name="$ADMIN_NAME" --password="$ADMIN_PASSWORD_TO_SET" --reset >/dev/null; then
    die "Could not set the administrator password."
  fi
  ok "Administrator login ready"
fi

# ---------------------------------------------------------------------------
# Automatic HTTPS certificate for a custom panel domain
# ---------------------------------------------------------------------------
# Traefik issues and renews Let's Encrypt certificates automatically from the
# router labels. Trigger issuance right away when DNS already points here and
# wait briefly so the installer can report whether HTTPS is active.
CERT_READY=0
panel_cert_issuer() {
  command -v openssl >/dev/null 2>&1 || return 0
  timeout 8 openssl s_client -servername "$DOMAIN" -connect 127.0.0.1:443 </dev/null 2>/dev/null \
    | openssl x509 -noout -issuer 2>/dev/null || true
}
panel_cert_trusted() {
  case "$(panel_cert_issuer)" in
    *"Let's Encrypt"*|*ZeroSSL*|*"Google Trust"*|*Buypass*|*Sectigo*|*DigiCert*|*Cloudflare*) return 0 ;;
  esac
  return 1
}
ensure_panel_certificate() {
  [ "${DOMAIN_CUSTOM:-0}" = "1" ] || return 0
  if [ "${DNS_POINTS_HERE:-0}" != "1" ]; then
    warn "Let's Encrypt HTTPS for ${DOMAIN} is automatic: it will be issued on the first HTTPS visit once the domain's DNS A record points to ${PUBLIC_IP} (keep ports 80/443 open)."
    return 0
  fi
  log "Requesting automatic Let's Encrypt certificate for ${DOMAIN}..."
  # First TLS handshake with the custom SNI starts Traefik's ACME HTTP-01 flow.
  curl -ksS --max-time 10 --resolve "${DOMAIN}:443:127.0.0.1" "https://${DOMAIN}/login" -o /dev/null >/dev/null 2>&1 || true
  local i issuer
  for i in $(seq 1 15); do
    if panel_cert_trusted; then
      issuer="$(panel_cert_issuer | sed 's/^issuer=//')"
      CERT_READY=1
      ok "HTTPS certificate issued for ${DOMAIN} (${issuer})"
      return 0
    fi
    sleep 4
  done
  warn "Let's Encrypt certificate for ${DOMAIN} is still pending. It will be issued automatically on the next HTTPS visit — check that ${DOMAIN} resolves to ${PUBLIC_IP}, ports 80/443 are open, and ACME_EMAIL is not a reserved example.com address."
}
ensure_panel_certificate

printf '\n%s%sCloud Panel is installed and running!%s\n\n' "$C_GREEN" "$C_BOLD" "$C_RESET"
printf '  %sURL%s          https://%s:%s\n' "$C_BOLD" "$C_RESET" "$PUBLIC_IP" "$PANEL_PORT"
if [ "$DOMAIN_CUSTOM" = "1" ]; then
  if [ "$CERT_READY" = "1" ]; then
    printf '  %sDomain URL%s   https://%s  (automatic HTTPS active - Let\x27s Encrypt certificate issued)\n' "$C_BOLD" "$C_RESET" "$DOMAIN"
  else
    printf '  %sDomain URL%s   https://%s  (automatic Let\x27s Encrypt HTTPS on first visit once DNS points to %s)\n' "$C_BOLD" "$C_RESET" "$DOMAIN" "$PUBLIC_IP"
  fi
else
  printf '  %sDomain URL%s   https://%s  (optional trusted HTTPS when ports 80/443 are reachable)\n' "$C_BOLD" "$C_RESET" "$DOMAIN"
fi
printf '  %sAdmin%s        %s\n' "$C_BOLD" "$C_RESET" "$ADMIN_EMAIL"
printf '  %sPassword%s     (the password you just entered)\n' "$C_BOLD" "$C_RESET"
printf '  %sDatabase%s     MySQL 8.4 container "mysql", volume cp_mysql_data\n' "$C_BOLD" "$C_RESET"
printf '  %sInstall%s      %s\n\n' "$C_BOLD" "$C_RESET" "$APP_DIR"
printf '  The direct IP address uses a self-signed certificate for %s — accept the browser\n' "$PUBLIC_IP"
printf '  warning once to sign in. Your applications get automatic Let\x27s Encrypt HTTPS when\n'
printf '  you connect a domain (Domains → Add domain, pointing its A record to %s).\n\n' "$PUBLIC_IP"
printf '  Sign in, open Settings → Security to enable 2FA, then create your first project.\n\n'
printf '  Useful commands:\n'
printf '    cd %s\n' "$APP_DIR"
printf '    docker compose ps\n'
printf '    docker compose logs -f api\n'
printf '    docker compose exec api php artisan cloud:user %s --reset   # reset admin password\n' "$ADMIN_EMAIL"
printf '\n  Update later: git pull && docker compose up -d --build\n\n'
