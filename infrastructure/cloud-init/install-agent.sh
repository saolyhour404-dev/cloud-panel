#!/usr/bin/env bash
# Cloud Panel node agent installer for Ubuntu LTS (also works on Debian).
# Usage:
#   sudo bash install-agent.sh --agent-url http://10.0.0.5:9090 --token "$(openssl rand -hex 32)"
# Options:
#   --panel-repo URL     Git repository containing the cloud-panel monorepo (optional, for building from source)
#   --image-tag TAG      Docker image tag for the agent (default: cloud-panel-agent:latest)
#   --state-dir DIR      Agent persistent state directory on the host (default: /var/lib/cloud-panel/agent)
#   --traefik-container  Name of the Traefik container on this node (default: cp-traefik)
#   --acme-email EMAIL   Optional Let's Encrypt contact email (omit for no contact email;
#                        reserved @example.com/.org/.net addresses are rejected by Let's Encrypt)
#   --nginx              Install Nginx as an optional advanced VHost edge (not required)
set -euo pipefail

AGENT_URL="http://10.0.0.5:9090"
AGENT_TOKEN=""
STATE_DIR="/var/lib/cloud-panel/agent"
TAG="cloud-panel-agent:latest"
REPO_URL=""
TRAEFIK_CONTAINER="cp-traefik"
ACME_EMAIL="${ACME_EMAIL:-}"
INSTALL_NGINX="no"

while [ $# -gt 0 ]; do
  case "$1" in
    --agent-url) AGENT_URL="${2:?}"; shift 2 ;;
    --token) AGENT_TOKEN="${2:?}"; shift 2 ;;
    --state-dir) STATE_DIR="${2:?}"; shift 2 ;;
    --image-tag) TAG="${2:?}"; shift 2 ;;
    --panel-repo) REPO_URL="${2:?}"; shift 2 ;;
    --traefik-container) TRAEFIK_CONTAINER="${2:?}"; shift 2 ;;
    --acme-email) ACME_EMAIL="${2:-}"; shift 2 ;;
    --nginx) INSTALL_NGINX="yes"; shift ;;
    -h|--help) grep '^#' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

if [ "$(id -u)" -ne 0 ]; then echo "Run as root (sudo)." >&2; exit 1; fi
if [ -z "$AGENT_TOKEN" ] || [ "${#AGENT_TOKEN}" -lt 24 ]; then
  echo "Provide --token with at least 24 characters, e.g. --token \"\$(openssl rand -hex 32)\"." >&2
  exit 1
fi
if [ -n "$ACME_EMAIL" ]; then
  case "$(printf '%s' "$ACME_EMAIL" | tr '[:upper:]' '[:lower:]')" in
    *@example.com|*@example.org|*@example.net)
      echo "ACME email cannot use a reserved example.com/.org/.net domain (Let's Encrypt rejects it). Omit --acme-email or pass a real address." >&2
      exit 1 ;;
  esac
fi

export DEBIAN_FRONTEND=noninteractive
if ! command -v docker >/dev/null 2>&1; then
  echo "Docker Engine is not installed. Install Docker Engine + Compose plugin first (see docs/vps-preparation.md)." >&2
  exit 1
fi
if ! docker compose version >/dev/null 2>&1; then
  echo "Docker Compose plugin (docker compose) is required." >&2
  exit 1
fi

if [ -n "$REPO_URL" ]; then
  BUILD_DIR="/opt/cloud-panel/src"
  if [ -d "$BUILD_DIR/.git" ]; then git -C "$BUILD_DIR" pull --ff-only; else git clone --depth 1 "$REPO_URL" "$BUILD_DIR"; fi
  docker build -t "$TAG" "$BUILD_DIR/apps/agent"
elif ! docker image inspect "$TAG" >/dev/null 2>&1; then
  echo "Agent image [$TAG] not found locally. Pass --panel-repo <git-url> to build it, or load it with 'docker load'." >&2
  exit 1
fi

mkdir -p "$STATE_DIR"
# The state directory is mounted at the same path inside the agent so helper
# containers created through the Docker API can bind-mount staging archives.
if ! docker network inspect cloud-panel >/dev/null 2>&1; then
  docker network create --label cloud-panel.managed=true cloud-panel >/dev/null
fi

# Create (or update) the Traefik edge router on this node when it does not exist.
if ! docker ps -a --format '{{.Names}}' | grep -qx "$TRAEFIK_CONTAINER"; then
  echo "Traefik container [$TRAEFIK_CONTAINER] not found. Starting a basic edge instance..."
  mkdir -p /opt/cloud-panel/traefik/letsencrypt /opt/cloud-panel/traefik/dynamic/certs
  chmod 700 /opt/cloud-panel/traefik/dynamic/certs
  [ -f /opt/cloud-panel/traefik/letsencrypt/acme.json ] || install -m 600 /dev/null /opt/cloud-panel/traefik/letsencrypt/acme.json
  cat > /opt/cloud-panel/traefik/docker-compose.yml <<YAML
services:
  traefik:
    image: traefik:v3.8
    container_name: ${TRAEFIK_CONTAINER}
    restart: unless-stopped
    command:
      - --providers.docker=true
      - --providers.docker.exposedbydefault=false
      - --providers.docker.network=cloud-panel
      - --providers.file.directory=/etc/traefik/dynamic
      - --providers.file.watch=true
      - --entrypoints.web.address=:80
      - --entrypoints.websecure.address=:443
      - --certificatesresolvers.letsencrypt.acme.email=${ACME_EMAIL:-}
      - --certificatesresolvers.letsencrypt.acme.storage=/letsencrypt/acme.json
      - --certificatesresolvers.letsencrypt.acme.httpchallenge.entrypoint=web
      - --certificatesresolvers.cloudflare.acme.email=${ACME_EMAIL:-}
      - --certificatesresolvers.cloudflare.acme.storage=/letsencrypt/acme.json
      - --certificatesresolvers.cloudflare.acme.dnschallenge.provider=cloudflare
    environment:
      - CF_DNS_API_TOKEN=${CF_DNS_API_TOKEN:-}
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
  (cd /opt/cloud-panel/traefik && docker compose up -d)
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
  -p 9090:9090 \\
  -e AGENT_PORT=9090 \\
  -e AGENT_NODE_NAME=$(hostname) \\
  -e AGENT_TOKEN=$AGENT_TOKEN \\
  -e AGENT_PUBLIC_HOST=$AGENT_URL \\
  -e AGENT_STATE_DIR=$STATE_DIR \\
  -e AGENT_HELPER_IMAGE=$TAG \\
  -e AGENT_TRAEFIK_CONTAINER=$TRAEFIK_CONTAINER \\
  -e AGENT_TRAEFIK_DYNAMIC_DIR=/etc/traefik/dynamic \\
  -e AGENT_HOST_ROOT=/host \\
  -v /var/run/docker.sock:/var/run/docker.sock \\
  -v /:/host:ro,rslave \\
  -v $STATE_DIR:$STATE_DIR \\
  -v /opt/cloud-panel/traefik/dynamic:/etc/traefik/dynamic \\
  $TAG
ExecStop=/usr/bin/docker stop -t 10 cloud-panel-agent

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable cloud-panel-agent.service
systemctl restart cloud-panel-agent.service
sleep 2
systemctl --no-pager --lines=10 status cloud-panel-agent.service || true

echo
echo "Agent started. It listens on :9090 and the private cloud-panel Docker network."
echo "Do NOT open port 9090 to the public internet. Allow it only from the panel over WireGuard/Tailscale or a private VPC (see ufw rules in docs/vps-preparation.md)."
echo "Add the node in Cloud Panel with:"
echo "  Agent URL: ${AGENT_URL}"
echo "  Token:     (the token you passed to this installer)"
