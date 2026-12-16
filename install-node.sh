#!/usr/bin/env bash
# ============================================================================
# Cloud Panel — One-Command Remote Node Installer (Ubuntu 22.04/24.04 & Debian 12+)
#
# Sets up a fresh VPS as a Cloud Panel worker node in a single command:
#   1. Installs base tools + Docker Engine + Docker Compose plugin (if missing).
#   2. Optionally installs & connects Tailscale for private agent networking.
#   3. Configures UFW firewall (SSH, HTTP/HTTPS, and private-only Agent port).
#   4. Generates a cryptographically random 64-char hex AGENT_TOKEN automatically.
#   5. Builds (from --repo or local checkout) or loads the cloud-panel-agent image.
#   6. Creates the cloud-panel Docker network & starts Traefik (cp-traefik).
#   7. Installs and starts the cloud-panel-agent systemd service + waits for /health.
#   8. Sends ALL connection info (token, URL, IPs, status) back to Cloud Panel
#      automatically (when --panel-url + --join-token or --panel-api-token are given),
#      optional webhook/Telegram, saves /opt/cloud-panel-node/connection-info.json,
#      and prints a complete copy-pasteable summary.
#
# Usage:
#   sudo bash install-node.sh --repo <git-url>
#   curl -fsSL https://<panel>/install-node.sh | sudo bash -s -- \
#     --panel-url https://<panel> --join-token <token> --repo <git-url>
# ============================================================================
set -euo pipefail

ARG_REPO="${CP_REPO_URL:-}"
ARG_BRANCH="${CP_BRANCH:-main}"
ARG_IMAGE="${CP_AGENT_IMAGE:-}"
ARG_IMAGE_TAG="${CP_AGENT_IMAGE_TAG:-cloud-panel-agent:latest}"
ARG_TOKEN="${CP_AGENT_TOKEN:-}"
ARG_ROTATE_TOKEN="${CP_ROTATE_TOKEN:-0}"
ARG_NODE_NAME="${CP_NODE_NAME:-}"
ARG_LOCATION="${CP_NODE_LOCATION:-}"
ARG_ROLES="${CP_NODE_ROLES:-web,game,database,general}"
ARG_AGENT_PORT="${CP_AGENT_PORT:-9090}"
ARG_AGENT_HOST="${CP_AGENT_HOST:-}"
ARG_PUBLIC_IP="${CP_PUBLIC_IP:-}"
ARG_PANEL_URL="${CP_PANEL_URL:-}"
ARG_PANEL_IP="${CP_PANEL_IP:-}"
ARG_JOIN_TOKEN="${CP_JOIN_TOKEN:-}"
ARG_PANEL_API_TOKEN="${CP_PANEL_API_TOKEN:-}"
ARG_ACME_EMAIL="${CP_ACME_EMAIL:-}"
ARG_CF_TOKEN="${CP_CLOUDFLARE_TOKEN:-}"
ARG_TAILSCALE="${CP_INSTALL_TAILSCALE:-0}"
ARG_TAILSCALE_KEY="${CP_TAILSCALE_AUTHKEY:-}"
ARG_ALLOW_PUBLIC_AGENT="${CP_ALLOW_PUBLIC_AGENT:-0}"
ARG_SKIP_FIREWALL="${CP_SKIP_FIREWALL:-0}"
ARG_SKIP_DOCKER="${CP_SKIP_DOCKER_INSTALL:-0}"
ARG_INSECURE="${CP_INSECURE_TLS:-0}"
ARG_RESULT_WEBHOOK="${CP_RESULT_WEBHOOK:-}"
ARG_TG_BOT_TOKEN="${CP_TELEGRAM_BOT_TOKEN:-}"
ARG_TG_CHAT_ID="${CP_TELEGRAM_CHAT_ID:-}"
ARG_TRAEFIK_CONTAINER="${CP_TRAEFIK_CONTAINER:-cp-traefik}"
ARG_STATE_DIR="${CP_STATE_DIR:-/var/lib/cloud-panel/agent}"
ARG_BASE_DIR="${CP_NODE_DIR:-/opt/cloud-panel-node}"

usage() {
  cat <<'USAGE'
Cloud Panel — One-Command Remote Node Installer

Usage:
  sudo bash install-node.sh [options]
  curl -fsSL https://<panel>/install-node.sh | sudo bash -s -- [options]

Options:
  --repo URL                 Git repository URL of Cloud Panel (to build agent from source)
  --branch NAME              Git branch to clone (default: main)
  --image REF                Prebuilt Docker image to pull for the agent (optional)
  --image-tag TAG            Local Docker tag for the agent (default: cloud-panel-agent:latest)
  --name NAME                Node name reported to Cloud Panel (default: server hostname)
  --location TEXT            Node location label, e.g. "Singapore, SG"
  --roles LIST               Comma-separated roles: web,game,database,general (default: all)
  --agent-port PORT          Agent listening port (default: 9090)
  --agent-host IP_OR_HOST    IP/host used in Agent URL (default: Tailscale IP, else Public IP)
  --public-ip IP             Override detected public IPv4 of this node
  --token SECRET             Use a specific agent token (>=24 chars). Default: random 64-char hex
  --rotate-token             Force generating a brand-new random token even on re-run
  --panel-url URL            Cloud Panel URL for automatic node registration
  --join-token TOKEN         Single-use join token generated in Cloud Panel (Nodes -> One-Command Install)
  --panel-api-token TOKEN    Alternative: Personal API token from Cloud Panel (Settings -> API tokens)
  --panel-ip IP              Panel VPS IP allowed through UFW to reach agent port 9090
  --acme-email EMAIL         Optional Let's Encrypt email for Traefik on this node
  --cloudflare-token TOKEN   Optional Cloudflare DNS API token for wildcard SSL on this node
  --tailscale                Install Tailscale automatically before configuring the agent
  --tailscale-key KEY        Tailscale auth key for unattended tailscale up
  --allow-public-agent       Allow port 9090 in UFW from any IP (only use if no VPN / static panel IP)
  --skip-firewall            Do not modify UFW firewall rules
  --skip-docker-install      Assume Docker Engine + Compose are already installed
  --insecure                 Pass -k to curl when talking to a panel using a self-signed IP cert
  --result-webhook URL       Optional webhook URL to POST the JSON connection result to
  --telegram-bot-token TOK   Optional Telegram bot token to send the connection result
  --telegram-chat-id ID      Optional Telegram chat ID to send the connection result
  -h, --help                 Show this help
USAGE
}

while [ $# -gt 0 ]; do
  case "$1" in
    --repo|--panel-repo) ARG_REPO="${2:?--repo needs a URL}"; shift 2 ;;
    --branch) ARG_BRANCH="${2:?--branch needs a name}"; shift 2 ;;
    --image) ARG_IMAGE="${2:?--image needs a Docker image reference}"; shift 2 ;;
    --image-tag) ARG_IMAGE_TAG="${2:?--image-tag needs a tag}"; shift 2 ;;
    --name) ARG_NODE_NAME="${2:?--name needs a value}"; shift 2 ;;
    --location) ARG_LOCATION="${2:?--location needs a value}"; shift 2 ;;
    --roles) ARG_ROLES="${2:?--roles needs a comma-separated list}"; shift 2 ;;
    --agent-port) ARG_AGENT_PORT="${2:?--agent-port needs a port}"; shift 2 ;;
    --agent-host) ARG_AGENT_HOST="${2:?--agent-host needs a host or IP}"; shift 2 ;;
    --agent-url)
      # Support compatibility with install-agent.sh --agent-url http://ip:port
      _raw_url="${2:?--agent-url needs a URL}"
      _no_scheme="${_raw_url#http://}"
      _no_scheme="${_no_scheme#https://}"
      _no_scheme="${_no_scheme%%/*}"
      ARG_AGENT_HOST="${_no_scheme%%:*}"
      if [[ "$_no_scheme" == *:* ]]; then ARG_AGENT_PORT="${_no_scheme##*:}"; fi
      shift 2
      ;;
    --public-ip) ARG_PUBLIC_IP="${2:?--public-ip needs an IPv4}"; shift 2 ;;
    --token) ARG_TOKEN="${2:?--token needs a value}"; shift 2 ;;
    --rotate-token) ARG_ROTATE_TOKEN=1; shift ;;
    --panel-url) ARG_PANEL_URL="${2:?--panel-url needs a URL}"; shift 2 ;;
    --join-token) ARG_JOIN_TOKEN="${2:?--join-token needs a token}"; shift 2 ;;
    --panel-api-token) ARG_PANEL_API_TOKEN="${2:?--panel-api-token needs a token}"; shift 2 ;;
    --panel-ip) ARG_PANEL_IP="${2:?--panel-ip needs an IP}"; shift 2 ;;
    --acme-email) ARG_ACME_EMAIL="${2:-}"; shift 2 ;;
    --cloudflare-token) ARG_CF_TOKEN="${2:?--cloudflare-token needs a token}"; shift 2 ;;
    --tailscale) ARG_TAILSCALE=1; shift ;;
    --tailscale-key) ARG_TAILSCALE=1; ARG_TAILSCALE_KEY="${2:?--tailscale-key needs a key}"; shift 2 ;;
    --allow-public-agent) ARG_ALLOW_PUBLIC_AGENT=1; shift ;;
    --skip-firewall) ARG_SKIP_FIREWALL=1; shift ;;
    --skip-docker-install) ARG_SKIP_DOCKER=1; shift ;;
    --insecure) ARG_INSECURE=1; shift ;;
    --result-webhook) ARG_RESULT_WEBHOOK="${2:?--result-webhook needs a URL}"; shift 2 ;;
    --telegram-bot-token) ARG_TG_BOT_TOKEN="${2:?--telegram-bot-token needs a token}"; shift 2 ;;
    --telegram-chat-id) ARG_TG_CHAT_ID="${2:?--telegram-chat-id needs an ID}"; shift 2 ;;
    --traefik-container) ARG_TRAEFIK_CONTAINER="${2:?}"; shift 2 ;;
    --state-dir) ARG_STATE_DIR="${2:?}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1 (use --help)" >&2; exit 1 ;;
  esac
done

if [ -t 1 ] && [ "${NO_COLOR:-}" = "" ]; then
  C_RESET=$'\033[0m'; C_BOLD=$'\033[1m'; C_DIM=$'\033[2m'
  C_GREEN=$'\033[32m'; C_YELLOW=$'\033[33m'; C_RED=$'\033[31m'; C_BLUE=$'\033[34m'; C_CYAN=$'\033[36m'
else
  C_RESET=""; C_BOLD=""; C_DIM=""; C_GREEN=""; C_YELLOW=""; C_RED=""; C_BLUE=""; C_CYAN=""
fi

log()  { printf '%s==>%s %s\n' "$C_BLUE$C_BOLD" "$C_RESET" "$*"; }
ok()   { printf '%s  ✓%s %s\n' "$C_GREEN" "$C_RESET" "$*"; }
warn() { printf '%s  !%s %s\n' "$C_YELLOW" "$C_RESET" "$*" >&2; }
die()  { printf '%serror:%s %s\n' "$C_RED$C_BOLD" "$C_RESET" "$*" >&2; exit 1; }

if [ "$(id -u)" -ne 0 ]; then
  die "Run as root: sudo bash install-node.sh"
fi

if [ -n "$ARG_ACME_EMAIL" ]; then
  case "$(printf '%s' "$ARG_ACME_EMAIL" | tr '[:upper:]' '[:lower:]')" in
    *@example.com|*@example.org|*@example.net)
      die "ACME email cannot use reserved example.com/.org/.net domains (Let's Encrypt rejects them)." ;;
  esac
fi

export DEBIAN_FRONTEND=noninteractive

# ---------------------------------------------------------------------------
# 1. OS check & base packages
# ---------------------------------------------------------------------------
OS_ID=""; OS_LIKE=""; PRETTY_NAME=""
if [ -r /etc/os-release ]; then
  # shellcheck disable=SC1091
  . /etc/os-release
  OS_ID="${ID:-}"; OS_LIKE="${ID_LIKE:-}"; PRETTY_NAME="${PRETTY_NAME:-$OS_ID}"
fi
case "${OS_ID} ${OS_LIKE}" in
  *ubuntu*|*debian*) ;;
  *) warn "Tested on Ubuntu 22.04/24.04 LTS & Debian 12+. Detected: ${PRETTY_NAME:-unknown}. Continuing anyway..." ;;
esac

log "Installing base tools (curl, git, openssl, ca-certificates)..."
if command -v apt-get >/dev/null 2>&1; then
  apt-get update -qq
  apt-get install -y -qq curl git openssl ca-certificates gnupg lsb-release jq >/dev/null 2>&1 || \
    apt-get install -y -qq curl git openssl ca-certificates gnupg >/dev/null 2>&1
fi
ok "Base packages ready"

# ---------------------------------------------------------------------------
# 2. Docker Engine + Compose plugin
# ---------------------------------------------------------------------------
if ! command -v docker >/dev/null 2>&1; then
  if [ "$ARG_SKIP_DOCKER" = "1" ]; then
    die "Docker Engine is not installed and --skip-docker-install was set."
  fi
  log "Installing Docker Engine + Docker Compose plugin..."
  curl -fsSL https://get.docker.com | sh >/dev/null
  systemctl enable --now docker >/dev/null 2>&1 || true
  ok "Docker Engine installed"
else
  systemctl enable --now docker >/dev/null 2>&1 || true
  ok "Docker Engine already installed ($(docker --version | awk '{print $3}' | tr -d ','))"
fi

if ! docker compose version >/dev/null 2>&1; then
  die "Docker Compose plugin ('docker compose') is required."
fi

# ---------------------------------------------------------------------------
# 3. Optional Tailscale private overlay
# ---------------------------------------------------------------------------
if [ "$ARG_TAILSCALE" = "1" ]; then
  if ! command -v tailscale >/dev/null 2>&1; then
    log "Installing Tailscale..."
    curl -fsSL https://tailscale.com/install.sh | sh >/dev/null
  fi
  if [ -n "$ARG_TAILSCALE_KEY" ]; then
    log "Connecting node to Tailscale..."
    tailscale up --authkey="$ARG_TAILSCALE_KEY" --accept-routes=false || warn "Tailscale up returned non-zero; check 'tailscale status'."
  else
    warn "Tailscale installed. Run 'sudo tailscale up' if not already authenticated."
  fi
fi

# ---------------------------------------------------------------------------
# 4. Detect IPs, hostname & generate/preserve random AGENT_TOKEN
# ---------------------------------------------------------------------------
mkdir -p "$ARG_BASE_DIR" "$ARG_STATE_DIR"
chmod 700 "$ARG_BASE_DIR"

NODE_HOSTNAME="$(hostname -s 2>/dev/null || hostname || echo 'node')"
NODE_NAME="${ARG_NODE_NAME:-$NODE_HOSTNAME}"

detect_public_ip() {
  local ip=""
  for endpoint in "https://api.ipify.org" "https://ipv4.icanhazip.com" "https://ifconfig.me/ip"; do
    ip="$(curl -4fsS --max-time 4 "$endpoint" 2>/dev/null | tr -d '[:space:]' || true)"
    if [[ "$ip" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then
      echo "$ip"
      return 0
    fi
  done
  return 1
}

PUBLIC_IP="${ARG_PUBLIC_IP:-$(detect_public_ip || true)}"
TAILSCALE_IP=""
if command -v tailscale >/dev/null 2>&1; then
  TAILSCALE_IP="$(tailscale ip -4 2>/dev/null | head -n1 | tr -d '[:space:]' || true)"
fi
PRIVATE_IP="$(hostname -I 2>/dev/null | awk '{print $1}' | tr -d '[:space:]' || true)"

AGENT_CONNECT_HOST="$ARG_AGENT_HOST"
if [ -z "$AGENT_CONNECT_HOST" ]; then
  if [ -n "$TAILSCALE_IP" ]; then
    AGENT_CONNECT_HOST="$TAILSCALE_IP"
  elif [ -n "$PUBLIC_IP" ]; then
    AGENT_CONNECT_HOST="$PUBLIC_IP"
  else
    AGENT_CONNECT_HOST="${PRIVATE_IP:-127.0.0.1}"
  fi
fi

AGENT_URL="http://${AGENT_CONNECT_HOST}:${ARG_AGENT_PORT}"

# Random token generation (preserve existing token on re-runs unless --rotate-token or --token given)
TOKEN_FILE="${ARG_BASE_DIR}/agent.token"
TOKEN_SOURCE="generated"
if [ -n "$ARG_TOKEN" ]; then
  AGENT_TOKEN="$ARG_TOKEN"
  TOKEN_SOURCE="provided"
elif [ "$ARG_ROTATE_TOKEN" != "1" ] && [ -s "$TOKEN_FILE" ]; then
  AGENT_TOKEN="$(tr -d '[:space:]' < "$TOKEN_FILE")"
  TOKEN_SOURCE="existing"
else
  AGENT_TOKEN="$(openssl rand -hex 32)"
  TOKEN_SOURCE="random"
fi

if [ "${#AGENT_TOKEN}" -lt 24 ]; then
  die "AGENT_TOKEN must be at least 24 characters."
fi
printf '%s\n' "$AGENT_TOKEN" > "$TOKEN_FILE"
chmod 600 "$TOKEN_FILE"
ok "Agent token ready (${TOKEN_SOURCE}, ${#AGENT_TOKEN} chars)"

# ---------------------------------------------------------------------------
# 5. Build or pull the Cloud Panel Agent Docker image
# ---------------------------------------------------------------------------
CURL_TLS_FLAGS=()
if [ "$ARG_INSECURE" = "1" ]; then
  CURL_TLS_FLAGS+=(-k)
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || pwd)"

if [ -n "$ARG_IMAGE" ]; then
  log "Pulling agent image ${ARG_IMAGE}..."
  docker pull "$ARG_IMAGE"
  docker tag "$ARG_IMAGE" "$ARG_IMAGE_TAG"
  ok "Pulled and tagged ${ARG_IMAGE_TAG}"
elif [ -f "${SCRIPT_DIR}/apps/agent/Dockerfile" ]; then
  log "Building agent image from local checkout (${SCRIPT_DIR}/apps/agent)..."
  docker build -t "$ARG_IMAGE_TAG" "${SCRIPT_DIR}/apps/agent"
  ok "Built ${ARG_IMAGE_TAG}"
elif [ -n "$ARG_REPO" ]; then
  SRC_DIR="${ARG_BASE_DIR}/src"
  log "Fetching Cloud Panel source from ${ARG_REPO} (branch: ${ARG_BRANCH})..."
  if [ -d "${SRC_DIR}/.git" ]; then
    git -C "$SRC_DIR" fetch --depth 1 origin "$ARG_BRANCH"
    git -C "$SRC_DIR" checkout -f FETCH_HEAD
  else
    rm -rf "$SRC_DIR"
    git clone --depth 1 --branch "$ARG_BRANCH" "$ARG_REPO" "$SRC_DIR"
  fi
  log "Building agent Docker image (${ARG_IMAGE_TAG})..."
  docker build -t "$ARG_IMAGE_TAG" "${SRC_DIR}/apps/agent"
  ok "Built ${ARG_IMAGE_TAG}"
elif [ -n "$ARG_PANEL_URL" ] && { [ -n "$ARG_JOIN_TOKEN" ] || [ -n "$ARG_PANEL_API_TOKEN" ]; }; then
  BUNDLE_DIR="${ARG_BASE_DIR}/agent-src"
  BUNDLE_TAR="${ARG_BASE_DIR}/agent-bundle.tar.gz"
  BUNDLE_URL="${ARG_PANEL_URL%/}/api/nodes/agent-bundle.tar.gz"
  log "Downloading agent source bundle directly from Cloud Panel (no Git repo needed)..."
  rm -rf "$BUNDLE_DIR" "$BUNDLE_TAR"
  mkdir -p "$BUNDLE_DIR"
  if [ -n "$ARG_JOIN_TOKEN" ]; then
    curl -fsSL "${CURL_TLS_FLAGS[@]}" --max-time 60 -H "X-Join-Token: ${ARG_JOIN_TOKEN}" "$BUNDLE_URL" -o "$BUNDLE_TAR"
  else
    curl -fsSL "${CURL_TLS_FLAGS[@]}" --max-time 60 -H "Authorization: Bearer ${ARG_PANEL_API_TOKEN}" "$BUNDLE_URL" -o "$BUNDLE_TAR"
  fi
  tar -xzf "$BUNDLE_TAR" -C "$BUNDLE_DIR"
  rm -f "$BUNDLE_TAR"
  log "Building agent Docker image (${ARG_IMAGE_TAG})..."
  docker build -t "$ARG_IMAGE_TAG" "$BUNDLE_DIR"
  ok "Built ${ARG_IMAGE_TAG} from Cloud Panel bundle"
elif docker image inspect "$ARG_IMAGE_TAG" >/dev/null 2>&1; then
  ok "Using existing local Docker image ${ARG_IMAGE_TAG}"
else
  die "Agent image [${ARG_IMAGE_TAG}] not found. Use the one-click /join/<token> command from Cloud Panel, or pass --repo / --image."
fi

# ---------------------------------------------------------------------------
# 6. Docker network + Traefik edge router
# ---------------------------------------------------------------------------
if ! docker network inspect cloud-panel >/dev/null 2>&1; then
  log "Creating Docker network 'cloud-panel'..."
  docker network create --label cloud-panel.managed=true cloud-panel >/dev/null
fi
ok "Docker network 'cloud-panel' ready"

if ! docker ps -a --format '{{.Names}}' | grep -qx "$ARG_TRAEFIK_CONTAINER"; then
  log "Starting Traefik edge router (${ARG_TRAEFIK_CONTAINER}) on :80/:443..."
  mkdir -p "${ARG_BASE_DIR}/traefik/letsencrypt" "${ARG_BASE_DIR}/traefik/dynamic/certs"
  chmod 700 "${ARG_BASE_DIR}/traefik/dynamic/certs"
  [ -f "${ARG_BASE_DIR}/traefik/letsencrypt/acme.json" ] || install -m 600 /dev/null "${ARG_BASE_DIR}/traefik/letsencrypt/acme.json"
  cat > "${ARG_BASE_DIR}/traefik/docker-compose.yml" <<YAML
services:
  traefik:
    image: traefik:v3.8
    container_name: ${ARG_TRAEFIK_CONTAINER}
    restart: unless-stopped
    command:
      - --providers.docker=true
      - --providers.docker.exposedbydefault=false
      - --providers.docker.network=cloud-panel
      - --providers.file.directory=/etc/traefik/dynamic
      - --providers.file.watch=true
      - --entrypoints.web.address=:80
      - --entrypoints.websecure.address=:443
      - --certificatesresolvers.letsencrypt.acme.email=${ARG_ACME_EMAIL:-}
      - --certificatesresolvers.letsencrypt.acme.storage=/letsencrypt/acme.json
      - --certificatesresolvers.letsencrypt.acme.httpchallenge.entrypoint=web
      - --certificatesresolvers.cloudflare.acme.email=${ARG_ACME_EMAIL:-}
      - --certificatesresolvers.cloudflare.acme.storage=/letsencrypt/acme.json
      - --certificatesresolvers.cloudflare.acme.dnschallenge.provider=cloudflare
    environment:
      - CF_DNS_API_TOKEN=${ARG_CF_TOKEN:-}
    ports:
      - "80:80"
      - "443:443"
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
      - ./letsencrypt:/letsencrypt
      - ./dynamic:/etc/traefik/dynamic:ro
    networks:
      - cloud-panel
networks:
  cloud-panel:
    external: true
    name: cloud-panel
YAML
  (cd "${ARG_BASE_DIR}/traefik" && docker compose up -d >/dev/null)
  ok "Traefik (${ARG_TRAEFIK_CONTAINER}) started"
else
  docker start "$ARG_TRAEFIK_CONTAINER" >/dev/null 2>&1 || true
  ok "Traefik (${ARG_TRAEFIK_CONTAINER}) already present"
fi

# ---------------------------------------------------------------------------
# 7. Firewall (UFW)
# ---------------------------------------------------------------------------
FIREWALL_NOTE="skipped"
if [ "$ARG_SKIP_FIREWALL" != "1" ] && command -v ufw >/dev/null 2>&1; then
  log "Configuring UFW firewall rules..."
  ufw allow 22/tcp >/dev/null 2>&1 || true
  ufw allow 80/tcp >/dev/null 2>&1 || true
  ufw allow 443/tcp >/dev/null 2>&1 || true
  if [ -n "$TAILSCALE_IP" ]; then
    ufw allow in on tailscale0 to any port "$ARG_AGENT_PORT" proto tcp >/dev/null 2>&1 || true
    FIREWALL_NOTE="ufw active (22, 80, 443 public; ${ARG_AGENT_PORT} via tailscale0)"
  fi
  if [ -n "$ARG_PANEL_IP" ]; then
    ufw allow from "$ARG_PANEL_IP" to any port "$ARG_AGENT_PORT" proto tcp >/dev/null 2>&1 || true
    FIREWALL_NOTE="ufw active (22, 80, 443 public; ${ARG_AGENT_PORT} from ${ARG_PANEL_IP})"
  fi
  if [ "$ARG_ALLOW_PUBLIC_AGENT" = "1" ]; then
    ufw allow "${ARG_AGENT_PORT}/tcp" >/dev/null 2>&1 || true
    FIREWALL_NOTE="ufw active (22, 80, 443, ${ARG_AGENT_PORT} open)"
  elif [ -z "$TAILSCALE_IP" ] && [ -z "$ARG_PANEL_IP" ]; then
    # Derive Panel IP from --panel-url if it is an IPv4
    _panel_host="${ARG_PANEL_URL#http://}"; _panel_host="${_panel_host#https://}"; _panel_host="${_panel_host%%/*}"; _panel_host="${_panel_host%%:*}"
    if [[ "$_panel_host" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then
      ufw allow from "$_panel_host" to any port "$ARG_AGENT_PORT" proto tcp >/dev/null 2>&1 || true
      FIREWALL_NOTE="ufw active (22, 80, 443 public; ${ARG_AGENT_PORT} from ${_panel_host})"
    else
      FIREWALL_NOTE="ufw active (22, 80, 443; remember to allow ${ARG_AGENT_PORT} from Panel IP or Tailscale)"
    fi
  fi
  if ufw status | grep -qi "inactive"; then
    ufw --force enable >/dev/null 2>&1 || true
  fi
  ok "Firewall configured: ${FIREWALL_NOTE}"
fi

# ---------------------------------------------------------------------------
# 8. Install & start cloud-panel-agent systemd unit
# ---------------------------------------------------------------------------
log "Configuring cloud-panel-agent systemd service..."
AGENT_BIND_SPEC="${ARG_AGENT_PORT}:${ARG_AGENT_PORT}"
if [ -n "$TAILSCALE_IP" ] && [ "$AGENT_CONNECT_HOST" = "$TAILSCALE_IP" ] && [ "$ARG_ALLOW_PUBLIC_AGENT" != "1" ]; then
  AGENT_BIND_SPEC="${TAILSCALE_IP}:${ARG_AGENT_PORT}:${ARG_AGENT_PORT}"
fi

cat > /etc/systemd/system/cloud-panel-agent.service <<UNIT
[Unit]
Description=Cloud Panel Node Agent
After=docker.service network-online.target
Requires=docker.service
Wants=network-online.target

[Service]
Restart=always
RestartSec=5
ExecStartPre=-/usr/bin/docker rm -f cloud-panel-agent
ExecStart=/usr/bin/docker run --rm --name cloud-panel-agent \\
  --network cloud-panel \\
  -p ${AGENT_BIND_SPEC} \\
  -e AGENT_PORT=${ARG_AGENT_PORT} \\
  -e AGENT_NODE_NAME=${NODE_NAME} \\
  -e AGENT_TOKEN=${AGENT_TOKEN} \\
  -e AGENT_PUBLIC_HOST=${AGENT_URL} \\
  -e AGENT_STATE_DIR=${ARG_STATE_DIR} \\
  -e AGENT_HELPER_IMAGE=${ARG_IMAGE_TAG} \\
  -e AGENT_TRAEFIK_CONTAINER=${ARG_TRAEFIK_CONTAINER} \\
  -e AGENT_TRAEFIK_DYNAMIC_DIR=/etc/traefik/dynamic \\
  -e AGENT_HOST_ROOT=/host \\
  -v /var/run/docker.sock:/var/run/docker.sock \\
  -v /:/host:ro,rslave \\
  -v ${ARG_STATE_DIR}:${ARG_STATE_DIR} \\
  -v ${ARG_BASE_DIR}/traefik/dynamic:/etc/traefik/dynamic \\
  ${ARG_IMAGE_TAG}
ExecStop=/usr/bin/docker stop -t 10 cloud-panel-agent

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable cloud-panel-agent.service >/dev/null 2>&1
systemctl restart cloud-panel-agent.service

log "Waiting for agent health check on port ${ARG_AGENT_PORT}..."
AGENT_HEALTHY=0
HEALTH_CHECK_HOST="127.0.0.1"
if [[ "$AGENT_BIND_SPEC" == *:*:* ]]; then
  HEALTH_CHECK_HOST="${AGENT_BIND_SPEC%%:*}"
fi
for _i in $(seq 1 20); do
  if curl -fsS --max-time 2 "http://${HEALTH_CHECK_HOST}:${ARG_AGENT_PORT}/livez" >/dev/null 2>&1; then
    AGENT_HEALTHY=1
    break
  fi
  sleep 1
done

if [ "$AGENT_HEALTHY" != "1" ]; then
  warn "Agent did not respond to /livez within 20s. Check: journalctl -u cloud-panel-agent -n 40"
else
  ok "Agent is healthy and listening on ${AGENT_URL}"
fi

# ---------------------------------------------------------------------------
# 9. Build JSON connection payload & save locally (chmod 600)
# ---------------------------------------------------------------------------
json_escape() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/\t/\\t/g' -e ':a;N;$!ba;s/\n/\\n/g'
}

ROLES_JSON="["
_first=1
IFS=',' read -r -a _roles_arr <<< "$ARG_ROLES"
for _r in "${_roles_arr[@]}"; do
  _r="$(printf '%s' "$_r" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"
  case "$_r" in
    web|game|database|general)
      [ "$_first" = "1" ] || ROLES_JSON="${ROLES_JSON},"
      ROLES_JSON="${ROLES_JSON}\"${_r}\""
      _first=0
      ;;
  esac
done
[ "$_first" = "1" ] && ROLES_JSON='["web","game","database","general"]' || ROLES_JSON="${ROLES_JSON}]"

INFO_FILE="${ARG_BASE_DIR}/connection-info.json"
cat > "$INFO_FILE" <<JSON
{
  "name": "$(json_escape "$NODE_NAME")",
  "hostname": "$(json_escape "$NODE_HOSTNAME")",
  "agent_url": "$(json_escape "$AGENT_URL")",
  "agent_token": "$(json_escape "$AGENT_TOKEN")",
  "public_ip": "$(json_escape "$PUBLIC_IP")",
  "tailscale_ip": "$(json_escape "$TAILSCALE_IP")",
  "private_ip": "$(json_escape "$PRIVATE_IP")",
  "location": "$(json_escape "$ARG_LOCATION")",
  "roles": ${ROLES_JSON},
  "agent_port": ${ARG_AGENT_PORT},
  "agent_healthy": $([ "$AGENT_HEALTHY" = "1" ] && echo "true" || echo "false"),
  "traefik_container": "$(json_escape "$ARG_TRAEFIK_CONTAINER")",
  "installed_at": "$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
}
JSON
chmod 600 "$INFO_FILE"

# ---------------------------------------------------------------------------
# 10. Auto-register node & send results back to Cloud Panel / Webhook / Telegram
# ---------------------------------------------------------------------------
PANEL_REG_STATUS="not_configured"
PANEL_REG_DETAIL=""

if [ -n "$ARG_PANEL_URL" ] && [ -n "$ARG_JOIN_TOKEN" ]; then
  log "Sending node credentials & registering automatically with Cloud Panel..."
  REG_URL="${ARG_PANEL_URL%/}/api/nodes/register"
  REG_PAYLOAD="$(cat <<JSON
{
  "join_token": "$(json_escape "$ARG_JOIN_TOKEN")",
  "name": "$(json_escape "$NODE_NAME")",
  "hostname": "$(json_escape "$NODE_HOSTNAME")",
  "agent_url": "$(json_escape "$AGENT_URL")",
  "agent_token": "$(json_escape "$AGENT_TOKEN")",
  "public_ip": "$(json_escape "$PUBLIC_IP")",
  "location": "$(json_escape "$ARG_LOCATION")",
  "roles": ${ROLES_JSON}
}
JSON
)"
  REG_HTTP_CODE=""
  REG_BODY="$(curl -sS "${CURL_TLS_FLAGS[@]}" -w "\n%{http_code}" --max-time 25 \
    -X POST "$REG_URL" \
    -H "Content-Type: application/json" \
    -H "Accept: application/json" \
    -d "$REG_PAYLOAD" 2>&1 || true)"
  REG_HTTP_CODE="$(printf '%s' "$REG_BODY" | tail -n1)"
  REG_RESP="$(printf '%s' "$REG_BODY" | sed '$d')"
  if [ "$REG_HTTP_CODE" = "201" ] || [ "$REG_HTTP_CODE" = "200" ]; then
    PANEL_REG_STATUS="registered"
    PANEL_REG_DETAIL="$REG_RESP"
    ok "Node automatically registered in Cloud Panel! (HTTP ${REG_HTTP_CODE})"
  else
    PANEL_REG_STATUS="failed"
    PANEL_REG_DETAIL="HTTP ${REG_HTTP_CODE}: ${REG_RESP}"
    warn "Auto-registration returned HTTP ${REG_HTTP_CODE}. You can still add the node manually using the details below."
    warn "Response: ${REG_RESP}"
  fi
elif [ -n "$ARG_PANEL_URL" ] && [ -n "$ARG_PANEL_API_TOKEN" ]; then
  log "Registering node with Cloud Panel using Personal API Token..."
  REG_URL="${ARG_PANEL_URL%/}/api/nodes"
  LABELS_JSON="{}"
  if [ -n "$PUBLIC_IP" ]; then
    LABELS_JSON="{\"public_ip\":\"$(json_escape "$PUBLIC_IP")\"}"
  fi
  REG_PAYLOAD="$(cat <<JSON
{
  "name": "$(json_escape "$NODE_NAME")",
  "agent_url": "$(json_escape "$AGENT_URL")",
  "agent_token": "$(json_escape "$AGENT_TOKEN")",
  "location": "$(json_escape "$ARG_LOCATION")",
  "roles": ${ROLES_JSON},
  "labels": ${LABELS_JSON},
  "is_local": false
}
JSON
)"
  REG_BODY="$(curl -sS "${CURL_TLS_FLAGS[@]}" -w "\n%{http_code}" --max-time 25 \
    -X POST "$REG_URL" \
    -H "Content-Type: application/json" \
    -H "Accept: application/json" \
    -H "Authorization: Bearer ${ARG_PANEL_API_TOKEN}" \
    -d "$REG_PAYLOAD" 2>&1 || true)"
  REG_HTTP_CODE="$(printf '%s' "$REG_BODY" | tail -n1)"
  REG_RESP="$(printf '%s' "$REG_BODY" | sed '$d')"
  if [ "$REG_HTTP_CODE" = "201" ] || [ "$REG_HTTP_CODE" = "200" ]; then
    PANEL_REG_STATUS="registered"
    PANEL_REG_DETAIL="$REG_RESP"
    ok "Node automatically registered in Cloud Panel! (HTTP ${REG_HTTP_CODE})"
  else
    PANEL_REG_STATUS="failed"
    PANEL_REG_DETAIL="HTTP ${REG_HTTP_CODE}: ${REG_RESP}"
    warn "API registration returned HTTP ${REG_HTTP_CODE}: ${REG_RESP}"
  fi
fi

if [ -n "$ARG_RESULT_WEBHOOK" ]; then
  log "Sending JSON connection details to webhook..."
  if curl -fsS --max-time 15 -X POST "$ARG_RESULT_WEBHOOK" -H "Content-Type: application/json" --data-binary "@${INFO_FILE}" >/dev/null 2>&1; then
    ok "Connection info delivered to webhook"
  else
    warn "Could not deliver connection info to webhook (${ARG_RESULT_WEBHOOK})"
  fi
fi

if [ -n "$ARG_TG_BOT_TOKEN" ] && [ -n "$ARG_TG_CHAT_ID" ]; then
  log "Sending connection summary to Telegram..."
  TG_MSG="$(printf 'Cloud Panel Node Ready\nName: %s\nAgent URL: %s\nPublic IP: %s\nToken: %s\nRoles: %s\nPanel Sync: %s' \
    "$NODE_NAME" "$AGENT_URL" "${PUBLIC_IP:-n/a}" "$AGENT_TOKEN" "$ARG_ROLES" "$PANEL_REG_STATUS")"
  if curl -fsS --max-time 15 -X POST "https://api.telegram.org/bot${ARG_TG_BOT_TOKEN}/sendMessage" \
    --data-urlencode "chat_id=${ARG_TG_CHAT_ID}" \
    --data-urlencode "text=${TG_MSG}" >/dev/null 2>&1; then
    ok "Connection summary sent to Telegram"
  else
    warn "Could not send Telegram notification"
  fi
fi

# ---------------------------------------------------------------------------
# 11. Print complete connection summary
# ---------------------------------------------------------------------------
printf '\n%s============================================================================%s\n' "$C_GREEN$C_BOLD" "$C_RESET"
printf '%s  Cloud Panel Node Setup Complete!%s\n' "$C_GREEN$C_BOLD" "$C_RESET"
printf '%s============================================================================%s\n\n' "$C_GREEN$C_BOLD" "$C_RESET"

printf '  %-18s %s%s%s\n' "Node Name:"        "$C_BOLD" "$NODE_NAME" "$C_RESET"
printf '  %-18s %s%s%s\n' "Agent URL:"        "$C_CYAN" "$AGENT_URL" "$C_RESET"
printf '  %-18s %s%s%s\n' "Agent Token:"      "$C_YELLOW$C_BOLD" "$AGENT_TOKEN" "$C_RESET"
printf '  %-18s %s\n'     "Public IPv4:"      "${PUBLIC_IP:-not detected}"
[ -n "$TAILSCALE_IP" ] && printf '  %-18s %s\n' "Tailscale IP:" "$TAILSCALE_IP"
[ -n "$PRIVATE_IP" ]   && printf '  %-18s %s\n' "Private IP:"   "$PRIVATE_IP"
[ -n "$ARG_LOCATION" ] && printf '  %-18s %s\n' "Location:"     "$ARG_LOCATION"
printf '  %-18s %s\n'     "Roles:"            "$ARG_ROLES"
printf '  %-18s %s\n'     "Agent Health:"     "$([ "$AGENT_HEALTHY" = "1" ] && echo "OK (listening on :${ARG_AGENT_PORT})" || echo "Check logs: journalctl -u cloud-panel-agent")"
printf '  %-18s %s\n'     "Traefik:"          "${ARG_TRAEFIK_CONTAINER} (:80 / :443)"
printf '  %-18s %s\n'     "Firewall:"         "${FIREWALL_NOTE}"
printf '  %-18s %s\n'     "Panel Auto-Join:"  "${PANEL_REG_STATUS}"
printf '  %-18s %s\n'     "Saved JSON:"       "${INFO_FILE} (chmod 600)"

printf '\n%s--- Copy & Paste JSON (Nodes -> Add node -> Quick Paste JSON) --------------%s\n' "$C_DIM" "$C_RESET"
cat "$INFO_FILE"
printf '%s----------------------------------------------------------------------------%s\n\n' "$C_DIM" "$C_RESET"
