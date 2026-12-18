# VPS Preparation Guide

A Cloud Panel **node** is a Linux VPS running Docker Engine plus the Cloud Panel agent. The control plane never opens a Docker connection directly: every operation goes through the agent over signed HTTPS/HTTP.

## Recommended layout

- **Panel host**: runs `docker compose` (Traefik, API, queue, scheduler, gateway, dashboard, bundled local agent). Can also host workloads.
- **Additional nodes**: game nodes, database nodes, web nodes, or general-purpose nodes. Each runs Traefik (for project routing) and the agent.

## 1. Base OS and users

- Ubuntu 22.04 or 24.04 LTS, 64-bit.
- SSH key authentication only; disable password login and root login.
- Create an operations user with `sudo` and `docker` group membership.
- Keep the system updated (`unattended-upgrades` recommended).

`infrastructure/cloud-init/cloud-init.yaml` provisions all of this (Docker Engine + Compose plugin, SSH hardening, UFW rules, `/opt/cloud-panel`).

## 2. Docker Engine + Compose plugin

```bash
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker "$USER"
sudo systemctl enable --now docker
docker version && docker compose version
```

The agent requires access to `/var/run/docker.sock`. Only the agent container gets this mount; workloads never do.

## 3. Firewall

Open only what is needed:

| Port | Service | Exposure |
|---|---|---|
| 22/tcp | SSH | Your admin IP or VPN only |
| 80/tcp | Traefik HTTP (ACME HTTP-01 + redirects) | Public |
| 443/tcp | Traefik HTTPS | Public |
| game ports (e.g. 25565/tcp, 19132/udp, 7777, 30120) | Game servers | Public as needed |
| 30110/tcp etc. | Additional game ports | Only if required |
| 2022–2999/tcp (chosen SFTP ports) | SFTP sidecars | Restrict to your IP, or disable SFTP |
| 9090/tcp | Agent API | **Private only**: panel IP, WireGuard, Tailscale, private VPC |
| 5432/3306/6379 | Databases | Never public unless you explicitly enable “Expose publicly” |

Example UFW:

```bash
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow 22/tcp
sudo ufw allow 80,443/tcp
# Private overlay (Tailscale interface name shown; adjust for WireGuard e.g. wg0)
sudo ufw allow in on tailscale0 to any port 9090 proto tcp
sudo ufw allow in on tailscale0 to any port 8080 proto tcp   # panel API if remote
sudo ufw enable
```

Docker publishes container ports via iptables and can bypass UFW rules for published ports. Keep `9090` unpublished (Compose agent service has no `ports:`) and use a private overlay network or host firewall rules in the `DOCKER-USER` chain when publishing ports manually.

## 4. Install the agent

The agent image is built from this repository. Two options:

**A. Build on the node from a Git repo (script does it for you)**

```bash
git clone https://github.com/saolyhour404-dev/cloud-panel.git /opt/cloud-panel-src
sudo bash /opt/cloud-panel-src/infrastructure/cloud-init/install-agent.sh \
  --panel-repo https://github.com/saolyhour404-dev/cloud-panel.git \
  --agent-url http://<node-private-ip>:9090 \
  --token "$(openssl rand -hex 32)"
```

**B. Prebuilt image**

On your workstation / CI:

```bash
docker build -t cloud-panel-agent:latest apps/agent
docker save cloud-panel-agent:latest | gzip > agent.tar.gz
scp agent.tar.gz ops@node:/tmp/
```

On the node: `gunzip -c /tmp/agent.tar.gz | docker load`, then run the installer with `--token ... --agent-url ...` (it detects the loaded image; else pass `--panel-repo` to build).

What the installer does:

1. Checks Docker Engine + Compose plugin.
2. Ensures the `cloud-panel` Docker network exists.
3. Ensures a Traefik `cp-traefik` container exists on the node (basic HTTP-01 + Cloudflare DNS-01 config, connect it to `cloud-panel`). If you already run Traefik, set `--traefik-container <name>` and adapt its resolvers to `letsencrypt` and `cloudflare`.
4. Creates a systemd unit `cloud-panel-agent.service` running the agent container with:
   - `/var/run/docker.sock:/var/run/docker.sock`
   - `/:/host:ro,rslave` (read-only host metrics at `/host`)
   - `/var/lib/cloud-panel/agent` state directory
   - `AGENT_TRAEFIK_CONTAINER=cp-traefik`
   - `AGENT_HELPER_IMAGE=<agent image>` (used for file/archive/backup helper containers; includes `zip`, `unzip`, `tar`)
5. Restarts the unit and prints status.

Useful agent environment variables:

| Variable | Default | Description |
|---|---|---|
| `AGENT_TOKEN` | — (required, ≥24 chars) | Shared HMAC secret |
| `AGENT_PORT` / `AGENT_HOST` | `9090` / `0.0.0.0` | Listen address |
| `AGENT_STATE_DIR` | `/var/lib/cloud-panel/agent` | Temp/compose state; mount at the same path inside the container if using helper containers |
| `AGENT_HOST_ROOT` | `/` | Host root mounted read-only for real metrics |
| `AGENT_HELPER_IMAGE` | `alpine:3.20` | Use the agent image for zip/unzip support |
| `AGENT_TRAEFIK_CONTAINER` | `cp-traefik` | Container whose `/letsencrypt/acme.json` is read for certificate status |
| `PANEL_NETWORK` | `cloud-panel` | Shared workload/Traefik/agent network |
| `AGENT_MAX_UPLOAD_MB` | `512` | Maximum build/backup upload |
| `AGENT_TERMINAL_IDLE_TIMEOUT_MS` / `AGENT_TERMINAL_MAX_DURATION_MS` | `900000` / `14400000` | Terminal timers |
| `AGENT_CA_BUNDLE` | — | Optional CA file for HTTPS agent URLs |

## 5. TLS for remote agents

Keep agent traffic on WireGuard/Tailscale/private VPC. If agents must cross an untrusted network, put Traefik or Nginx with a publicly trusted (or private-CA) certificate in front of the agent, use an `https://` agent URL and set `AGENT_CA_BUNDLE` for the API. All requests remain HMAC-signed and replay-protected; TLS protects confidentiality.

## 6. Register the node in the panel

**Nodes → Add node**:

- **Name**: e.g. `hetzner-fsn1`
- **Agent URL**: e.g. `http://10.0.0.5:9090` (or `http://agent:9090` for the bundled agent)
- **Agent token**: the value used during installation
- **Roles**: web / game / database / general
- **Public IP**: used to prefill DNS targets and game/server addresses
- **Location**: human-friendly label

The panel calls the agent immediately. If unreachable, the node is saved offline with an alert; deployments will not be scheduled on it until a heartbeat succeeds.

## 7. Node labels and placement

- Project with no node selected → least-loaded healthy node with `web` or `general`.
- Database requires `database` or `general`.
- Game server requires `game` or `general`.
- Offline, stale-heartbeat or maintenance nodes are never auto-selected. Explicitly assigned unhealthy nodes fail deployment validation.
- To move a project to another node: stop it, change **Node** in its Settings, then redeploy. Images built locally on the old node are not present on the new node, so a fresh deploy is required; rollback images are node-local.

## 8. Maintaining a node

- **Maintenance mode** (Nodes → menu) blocks new placements without stopping existing workloads.
- **Poll agent** forces an immediate heartbeat/metrics/container reconcile.
- **Remove node** is allowed only when no projects, game servers or databases remain assigned.
- To decommission a VPS: move/delete workloads, remove the node in the panel, then stop the systemd unit and delete `/opt/cloud-panel`, `/var/lib/cloud-panel` on the host.

## 9. Traefik on nodes

Every node that hosts web projects or domains needs Traefik connected to the `cloud-panel` network with:

- Docker provider enabled, `exposedByDefault=false`, `network=cloud-panel`
- entrypoints `web` (:80) and `websecure` (:443)
- certificate resolvers named `letsencrypt` (HTTP-01) and `cloudflare` (DNS-01, needs `CF_DNS_API_TOKEN` in Traefik's environment)
- ACME storage at `/letsencrypt/acme.json` (so the agent can read issued certificate metadata)

The installer starts a compatible Traefik container if none exists. See `infrastructure/traefik/traefik.yml` for a reference configuration.
