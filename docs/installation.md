# Installation Guide

Cloud Panel targets **Ubuntu 22.04 / 24.04 LTS** (Debian 12+ also works) with Docker Engine and the Docker Compose plugin. The panel's own metadata (users, projects, deployments, settings) is stored in a bundled **MySQL 8.4** container; workload databases you create from the dashboard are independent.

## 1. One-command installer (recommended)

Run **one command** on a fresh Ubuntu VPS. The installer installs Docker Engine + Compose, clones the repository, generates every secret, configures MySQL, picks a random HTTPS port for the panel, asks for your admin login, builds and starts the stack, and waits until it is healthy.

Default address after installation: **`https://<server-ip>:<random-port>`** — the panel is immediately reachable without DNS or a domain, using HTTPS with a generated self-signed certificate that includes the server IP (accept the browser warning once). If you also enter a custom domain, the panel is served at `https://<domain>` with a trusted Let's Encrypt certificate.

```bash
# Default URL (https://<server-ip>:<random-port>):
curl -fsSL https://raw.githubusercontent.com/saolyhour404-dev/cloud-panel/main/install.sh | sudo bash

# Custom panel domain (panel.example.com or cloud.example.com, etc.):
curl -fsSL https://raw.githubusercontent.com/saolyhour404-dev/cloud-panel/main/install.sh | sudo bash -s -- --domain panel.example.com
```

Or, from an existing checkout:

```bash
sudo bash install.sh
```

Before starting:

- Open inbound ports `22`, `80`, `443` and the random panel port the installer selects (or pass `--panel-port`). The installer adds UFW rules for all of them when UFW is active. Do **not** expose MySQL, Redis, the agent, the API or the WS gateway publicly.
- A custom domain is **optional** and gets an **automatic Let's Encrypt certificate** (issued and renewed by Traefik, no certbot). If you enter one (e.g. `panel.example.com` or `cloud.example.com`), point its DNS `A`/`AAAA` record at the VPS and keep ports 80/443 reachable for the HTTP-01 challenge.

The installer prompts for:

| Prompt | Notes |
|---|---|
| Admin login email | Private administrator account (lowercased) |
| Admin password | Minimum 12 characters with uppercase, lowercase, a number and a symbol; entered twice without echo |
| Custom panel domain | Optional; enter e.g. `panel.example.com` or `cloud.example.com`, or press Enter to use the default `https://<server-ip>:<random-port>` URL only. `https://` prefixes and paths are stripped automatically |

Useful installer options (also available as `CP_*` environment variables):

| Option | Purpose |
|---|---|
| `--repo URL` | Git repository to clone when the script is not run inside a checkout (default clone dir `/opt/cloud-panel`) |
| `--branch NAME` | Branch to clone (default `main`) |
| `--dir DIR` | Clone directory |
| `--domain HOST` | Optional custom panel hostname, e.g. `panel.example.com` or `cloud.example.com` (default: direct IP + port only; on a re-run pass `--domain none` to clear a custom domain) |
| `--panel-port PORT` | Direct HTTPS port (default: random free port 20000–59999; generated on first install and kept on re-runs) |
| `--email EMAIL` | Administrator login email |
| `--password PASS` | Administrator password |
| `--admin-name NAME` | Display name (default `Administrator`) |
| `--panel-name NAME` | Panel title (default `Cloud Panel`) |
| `--acme-email EMAIL` | Optional Let's Encrypt contact (defaults to the admin email; reserved example domains are skipped so ACME works without a contact email) |
| `--public-ip IP` | Public IPv4 (auto-detected by default) |
| `--cloudflare-token T` | Optional scoped Cloudflare token for wildcard certificates |
| `--non-interactive` | Read all values from flags/env vars; fail instead of prompting |
| `--skip-docker-install` | Require Docker to already be installed |
| `--no-start` | Write `.env` only; do not build/start containers |

Scripted example:

```bash
sudo bash install.sh --non-interactive \
  --email you@example.com \
  --password 'YourStrong!Password2026'
# Optional: add --domain panel.example.com (or cloud.example.com) --panel-port 34567
```

What the installer does:

1. Installs `git`, `curl`, `openssl` and Docker Engine + Compose plugin (Ubuntu/Debian Docker apt repository, with the official `get.docker.com` script as fallback).
2. Uses the current checkout, or clones `--repo` into `/opt/cloud-panel`.
3. Generates `APP_KEY`, `AGENT_TOKEN`, MySQL application password (`DB_PASSWORD`) and MySQL root password (`DB_ROOT_PASSWORD`) with `openssl rand`, and picks a random free direct HTTPS port (`PANEL_PORT`).
4. Writes `.env` with mode `600`. The admin password is **not** saved to disk — it is passed once to the API during installation and stored only as a bcrypt hash in MySQL.
5. Runs `docker compose up -d --build`, waits for `mysql`, `api`, `dashboard`, `ws-gateway`, `queue`, `scheduler` and `agent`, then verifies the admin login with `cloud:user`.
6. Prints the direct `https://<server-ip>:<panel-port>` URL (and the domain URL if configured) plus management commands. The `traefik-init` container generates a self-signed certificate for the server IP, so direct HTTPS works immediately. On a custom domain, HTTPS is automatic via Traefik + Let's Encrypt (HTTP-01, auto-renewed): when the domain's DNS already points at the server the installer triggers issuance and waits for the trusted certificate, otherwise it is issued on the first HTTPS visit once DNS points at the server — no certbot or manual certificate commands are needed.

Re-running the installer is safe: an existing `.env` keeps its secrets, database and panel port. Flags you pass are applied on top (for example `--domain new.example.com`, `--email`, `--panel-port 34567`, or `--password 'NewStrong!Pass2026'` to reset the admin password).

To reset the admin password later without the installer:

```bash
cd /opt/cloud-panel
docker compose exec api php artisan cloud:user you@example.com --reset --password='NewStrong!Pass2026'
```

## 2. Manual installation

If you prefer to configure everything yourself:

1. Create a VPS with at least 2 vCPU / 4 GB RAM for the panel itself (workloads add their own requirements). Ubuntu 22.04/24.04 LTS is the supported target.
2. Point a DNS `A`/`AAAA` record (e.g. `panel.example.com`) at the VPS.
3. Open inbound ports `22`, `80`, `443` only.
4. Install Docker Engine + the Compose plugin (`infrastructure/cloud-init/cloud-init.yaml` contains a cloud-init example).
5. `git clone` the repository (e.g. to `/opt/cloud-panel`) and `cd` into it.

```bash
cp .env.example .env
# Laravel APP_KEY
openssl rand -base64 32 | sed 's/^/base64:/'
# Agent token
openssl rand -hex 32
# Panel database passwords (MySQL app user + root)
openssl rand -hex 24
```

Edit `.env` and set at minimum:

| Variable | Notes |
|---|---|
| `PANEL_DOMAIN` | Public hostname of the dashboard / API |
| `PANEL_PUBLIC_IP` | Server public IPv4 (used for the direct IP certificate and DNS target suggestions) |
| `PANEL_PORT` | Direct HTTPS port: `https://<PANEL_PUBLIC_IP>:<PANEL_PORT>` (default `8443`; the installer picks a random port) |
| `WS_PUBLIC_URL` | `wss://<PANEL_DOMAIN>/ws` (terminal connections use same-origin `/ws` behind Traefik) |
| `APP_KEY` | `base64:...` 32-byte key |
| `AGENT_TOKEN` | Long random token shared by the bundled local agent |
| `DB_PASSWORD` | Strong password for the panel MySQL user |
| `DB_ROOT_PASSWORD` | Strong root password for the panel MySQL container |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | Initial private admin account (password must meet the 12-character complexity rule) |
| `ACME_EMAIL` | Optional Let's Encrypt contact address. Leave empty to omit it; never use reserved `@example.com`/`@example.org`/`@example.net` addresses (Let's Encrypt rejects them with `invalidContact`, leaving certificates pending) |
| `PANEL_PUBLIC_IP` | Public IP used as DNS target suggestion and game server address |
| `CF_DNS_API_TOKEN` | Optional scoped Cloudflare token (Zone:Read + DNS:Edit) for wildcard DNS-01 certificates |
| `BACKUP_DISK` | `local` (bind mount `./data/backups`) or `s3` with `BACKUP_S3_*` settings |
| `SESSION_SECURE_COOKIE` | Keep `true` in production; `false` only for plain-HTTP local tests |

If you omit `ADMIN_PASSWORD`, the first boot logs a generated one once in `docker compose logs api`; store it immediately.

## 3. Start the stack

```bash
docker compose up -d --build
docker compose ps
docker compose logs -f api
```

Services started:

| Service | Purpose |
|---|---|
| `traefik` | Edge router (`:80`, `:443`, direct panel `:PANEL_PORT` → `:8443`), Let's Encrypt, Docker label provider |
| `traefik-init` | Creates `acme.json` with mode 600 before Traefik starts |
| `mysql` | Panel metadata database — MySQL 8.4, persisted in volume `cp_mysql_data` (not published) |
| `redis` | Queue, cache and broadcaster backend (not published) |
| `api` | Laravel REST API (migrate + seed + admin bootstrap on boot) |
| `queue` | Laravel queue worker (deployments, provisioning, backups, restores) |
| `scheduler` | `schedule:work` — agent polling, certificate sync, backup schedules, pruning |
| `ws-gateway` | Authenticated WebSocket gateway for terminals/consoles |
| `agent` | Bundled Docker agent for this host; registered as `local-node` |
| `dashboard` | Next.js dashboard |

First boot sequence in the `api` container:

1. Wait for MySQL (`DB_HOST=mysql`, port `3306`).
2. `php artisan migrate --force`
3. `php artisan db:seed --force` (runtime + game templates, admin if missing)
4. `php artisan cloud:ensure-local-node` (if `LOCAL_AGENT_TOKEN` is set) — creates/updates `local-node` and waits up to 30 s for the agent heartbeat
5. caches config/views, starts PHP-FPM + Nginx on port 8000

Health checks: `api /api/health`, `dashboard /login`, `mysql mysqladmin ping`, `redis PING`, `agent /livez`.

> Note: earlier revisions of this repository used PostgreSQL for the panel database. The current stack uses MySQL 8.4. There is no automatic PostgreSQL → MySQL import; back up any old panel data first (see [Backups](backups.md)).

## 4. First login

Open `https://<PANEL_DOMAIN>`, sign in with the admin credentials, then:

1. Confirm **Overview → Node health** shows `local-node` online.
2. Open **Settings → Security** and enable TOTP 2FA (recommended).
3. Open **Settings → General** and set your panel name, public default domain, internal development domain and default DNS origin target (`PANEL_PUBLIC_IP`).
4. Optionally connect Cloudflare in **Domains → Cloudflare DNS**.
5. Create your first project (**Projects → New project**). Enter an optional domain and keep **Deploy immediately after creating** enabled to build and start it in one step. When the deployment is live, use **Connect domain** on the project page — point the domain's A record at this server and the panel activates routing and requests a free Let's Encrypt certificate automatically. Use **Edit vhost** on the project or Domains page to change the port, redirects, path prefix, headers or HTTPS. You can also deploy a local folder with `cloudctl`.

## 5. Add more nodes

See [VPS Preparation](vps-preparation.md). Short version:

```bash
sudo bash infrastructure/cloud-init/install-agent.sh \
  --panel-repo https://github.com/saolyhour404-dev/cloud-panel.git \
  --agent-url http://<private-node-ip>:9090 \
  --token "<per-node token>"
```

Then **Nodes → Add node** with that URL/token, roles and optional `public_ip` label.

## 6. SMTP / notifications

Alerts appear in the dashboard and can be POSTed to a public webhook (Slack/Discord-compatible JSON with a `text` field and optional `X-Cloud-Panel-Signature` HMAC). Configure under **Settings → Alerts & notifications** and use **Send test notification**. Mail is intentionally minimal; set `MAIL_MAILER`/SMTP variables if you want Laravel mail elsewhere.

## 7. Upgrades

```bash
cd /opt/cloud-panel
git pull
docker compose build api dashboard agent
docker compose up -d
```

Or re-run `sudo bash install.sh` from the updated checkout. Migrations run automatically on `api` boot. Queue/scheduler/ws-gateway reuse the API image. Existing named volumes (MySQL panel DB, Redis, backups, agent state, Traefik ACME storage) are preserved.

## 8. Uninstall

```bash
docker compose down              # keeps volumes
docker compose down -v           # also removes panel DB (MySQL), Redis, backups volume, agent state, ACME storage
```

The host backup bind mount `./data/backups` survives `down -v`; remove it manually only when you are sure.
