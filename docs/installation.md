# Installation Guide

Cloud Panel targets **Ubuntu 22.04 / 24.04 LTS** with Docker Engine and the Docker Compose plugin. Everything runs from the repository root with `docker-compose.yml`.

## 1. Prepare the host

1. Create a VPS with at least 2 vCPU / 4 GB RAM for the panel itself (workloads add their own requirements).
2. Point a DNS `A`/`AAAA` record (e.g. `panel.example.com`) at the VPS. Traefik requests a Let's Encrypt certificate for it on first access.
3. Open inbound ports `22`, `80`, `443` only. Do **not** expose PostgreSQL, Redis, the agent, the API or the WS gateway directly.
4. Install Docker Engine + Compose plugin (`infrastructure/cloud-init/cloud-init.yaml` contains a cloud-init example).
5. `git clone` this repository to `/opt/cloud-panel` and `cd` into it.

## 2. Configure `.env`

```bash
cp .env.example .env
# Laravel APP_KEY
docker run --rm php:8.4-cli-alpine php -r "echo 'base64:'.base64_encode(random_bytes(32)).PHP_EOL;"
# Agent token
openssl rand -hex 32
```

Edit `.env` and set at minimum:

| Variable | Notes |
|---|---|
| `PANEL_DOMAIN` | Public hostname of the dashboard / API |
| `WS_PUBLIC_URL` | `wss://<PANEL_DOMAIN>/ws` |
| `APP_KEY` | `base64:...` 32-byte key |
| `AGENT_TOKEN` | Long random token shared by the bundled local agent |
| `DB_PASSWORD` | Strong password for the panel PostgreSQL |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | Initial private admin account (password must meet the 12-char complexity rule) |
| `ACME_EMAIL` | Let's Encrypt contact address |
| `PANEL_PUBLIC_IP` | Public IP used as DNS target suggestion and game server address |
| `CF_DNS_API_TOKEN` | Optional scoped Cloudflare token (Zone:Read + DNS:Edit) for wildcard DNS-01 certificates |
| `BACKUP_DISK` | `local` (bind mount `./data/backups`) or `s3` with `BACKUP_S3_*` settings |
| `SESSION_SECURE_COOKIE` | Keep `true` in production; `false` only for plain-HTTP local tests |

If you omit `ADMIN_PASSWORD`, the first boot logs a generated one once in `docker compose logs api`; store it immediately. Generate a password hash with no plaintext in `.env` by leaving it empty and reading the log.

## 3. Start the stack

```bash
docker compose up -d --build
docker compose ps
docker compose logs -f api
```

Services started:

| Service | Purpose |
|---|---|
| `traefik` | Edge router (`:80`, `:443`), Let's Encrypt, Docker label provider |
| `traefik-init` | Creates `acme.json` with mode 600 before Traefik starts |
| `postgres` | Panel metadata database (not published) |
| `redis` | Queue, cache and broadcaster backend (not published) |
| `api` | Laravel REST API (migrate + seed + admin bootstrap on boot) |
| `queue` | Laravel queue worker (deployments, provisioning, backups, restores) |
| `scheduler` | `schedule:work` — agent polling, certificate sync, backup schedules, pruning |
| `ws-gateway` | Authenticated WebSocket gateway for terminals/consoles |
| `agent` | Bundled Docker agent for this host; registered as `local-node` |
| `dashboard` | Next.js dashboard |

First boot sequence in the `api` container:

1. Wait for PostgreSQL.
2. `php artisan migrate --force`
3. `php artisan db:seed --force` (runtime + game templates, admin if missing)
4. `php artisan cloud:ensure-local-node` (if `LOCAL_AGENT_TOKEN` is set) — creates/updates `local-node` and waits up to 30 s for the agent heartbeat
5. caches config/views, starts PHP-FPM + Nginx on port 8000

Health checks: `api /api/health`, `dashboard /login`, `postgres pg_isready`, `redis PING`, `agent /livez`.

## 4. First login

Open `https://<PANEL_DOMAIN>`, sign in with the admin credentials, then:

1. Confirm **Overview → Node health** shows `local-node` online.
2. Open **Settings → Security** and enable TOTP 2FA (recommended).
3. Open **Settings → General** and set your panel name, public default domain, internal development domain and default DNS origin target (`PANEL_PUBLIC_IP`).
4. Optionally connect Cloudflare in **Domains → Cloudflare DNS**.
5. Create your first project (**Projects → New project**) or deploy a local folder with `cloudctl`.

## 5. Add more nodes

See [VPS Preparation](vps-preparation.md). Short version:

```bash
sudo bash infrastructure/cloud-init/install-agent.sh \
  --panel-repo <repo-url> \
  --agent-url http://<private-node-ip>:9090 \
  --token "<per-node token>"
```

Then **Nodes → Add node** with that URL/token, roles and optional `public_ip` label.

## 6. SMTP / notifications

Alerts appear in the dashboard and can be POSTed to a public webhook (Slack/Discord-compatible JSON with a `text` field and optional `X-Cloud-Panel-Signature` HMAC). Configure under **Settings → Alerts & notifications** and use **Send test notification**. Mail is intentionally minimal; set `MAIL_MAILER`/SMTP variables if you want Laravel mail elsewhere.

## 7. Upgrades

```bash
git pull
docker compose build api dashboard agent
docker compose up -d
```

Migrations run automatically on `api` boot. Queue/scheduler/ws-gateway reuse the API image. Existing named volumes (panel DB, backups, agent state, Traefik ACME storage) are preserved.

## 8. Uninstall

```bash
docker compose down              # keeps volumes
docker compose down -v           # also removes panel DB, backups volume, agent state, ACME storage
```

The host backup bind mount `./data/backups` survives `down -v`; remove it manually only when you are sure.
