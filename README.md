# Cloud Panel — Personal Cloud Infrastructure & Deployment Panel

Cloud Panel is a **private, self-hosted personal cloud control plane**. It gives one operator a single premium dashboard to deploy and manage:

- Web projects: Laravel, PHP, Node.js, Next.js, React/Vite, Python, Django, FastAPI, Flask, Go, static sites, Dockerfiles, Docker Compose stacks and prebuilt images
- Game servers: Minecraft Java (Vanilla, Paper, Purpur, Fabric, Forge, NeoForge, Velocity, Waterfall), Minecraft Bedrock, SA-MP, FiveM, Terraria and custom images
- Databases: PostgreSQL, MySQL, MariaDB and Redis
- Domains, Traefik routing, Let's Encrypt certificates and Cloudflare DNS
- VPS nodes running a secure Docker agent, with SSH keys, backups, monitoring, alerts, terminals, consoles and a file manager

It is **not** a hosting business: there is no registration, billing, subscriptions, reseller logic, hosting plans or multi-tenant access. Every authenticated account is an administrator, and the API is admin-only.

> Verified locally against a real Docker Engine: static-site ZIP deployment with health check, zero-downtime routing replacement, rollback, project volume backup/restore, PostgreSQL provisioning and SQL dump, Paper Minecraft + SFTP sidecar provisioning, web terminal through the WebSocket gateway, CLI deploy/rollback, and a browser smoke test of every dashboard page with zero console errors.

---

## Architecture

```
                         ┌─────────────────────────────────────────────┐
  Browser  ──HTTPS──────▶│  Traefik v3 (only public entry point)       │
                         │  :80 / :443 · Let's Encrypt · Docker labels │
                         └───────┬───────────────┬──────────────┬──────┘
                                 │               │              │
                    panel.domain│      /api/*   │     /ws      │ Host rules for projects
                                 ▼               ▼              ▼
                      ┌─────────────────┐ ┌──────────────┐ ┌────────────────────┐
                      │ Next.js 16      │ │ Laravel 12   │ │ Workload containers│
                      │ dashboard       │ │ REST API     │ │ projects, DBs,     │
                      │ (UI only)       │ │ + WS gateway │ │ game servers       │
                      └────────┬────────┘ └──────┬───────┘ └────────────────────┘
                               │ /backend rewrite│ signed HMAC-SHA256 requests
                               └─────────────────┘ │
                                                   ▼
                                   ┌──────────────────────────────┐
                                   │ Node.js agent (one per node) │
                                   │ Docker socket, builds, files │
                                   │ terminals, metrics, backups  │
                                   └──────────────────────────────┘
                                                   │
                                   MySQL · Redis · queues · scheduler
```

| Component | Path | Responsibility |
|---|---|---|
| Dashboard | `apps/dashboard` | Next.js 16, TypeScript, Tailwind CSS v4, shadcn/ui-style primitives, Lucide, TanStack Query, React Hook Form + Zod, Recharts, xterm.js. UI only — never sees agent tokens, Docker socket or infrastructure credentials. |
| Control plane API | `apps/api` | Laravel 12 REST API, Sanctum SPA sessions + personal tokens, admin-only middleware, encrypted secrets, queues, scheduler, deployment engine, domains, databases, game servers, backups, monitoring, Cloudflare, audit log. |
| Node agent | `apps/agent` | Node.js/TypeScript service on each VPS. Holds the Docker socket; builds isolated images, runs hardened containers, streams logs/terminals, manages files and volume backups. Every request is HMAC-signed by the API. |
| CLI | `apps/cli` (`cloudctl`) | Login, package + upload a local folder, deploy with live logs, status, logs, restart/stop/start, domains and env vars. |
| Shared packages | `packages/types`, `packages/shared` | API contracts and formatting/status helpers shared by dashboard and CLI. |
| Infrastructure | `install.sh`, `infrastructure/`, `docker-compose.yml` | One-command Ubuntu installer, API/dashboard Dockerfiles, Traefik config, cloud-init, agent installer, legacy Nginx example. |
| Docs | `docs/` | Installation, VPS prep, domains, Cloudflare, SSL, backups, troubleshooting, development, architecture, security, games, CLI. |

### Trust boundaries

- The browser talks only to Traefik → Next.js/Laravel/gateway. It never talks to Docker or an agent directly.
- The Laravel API signs every agent request: `HMAC-SHA256(token, timestamp + method + path?query + sha256(raw body))`, with a 5-minute replay window. See `apps/api/app/Services/Agent/AgentSigner.php` and `apps/agent/src/auth.ts`.
- Agents are not published publicly. Keep port 9090 on WireGuard/Tailscale/private VPC, or put agent TLS in front.
- Terminal/console sessions use single-use, hashed, 60-second tickets consumed by a separate WebSocket gateway process. Idle/max timers and audit logging are enforced server-side.
- Workload containers run without `--privileged`, with all capabilities dropped and only a safe subset added, `no-new-privileges`, CPU/memory cgroup limits, log rotation and no host bind mounts. The Docker socket is never mounted into workloads.
- Secrets (agent tokens, Cloudflare tokens, env values, DB passwords, SSH keys, source tokens, webhook secrets) use Laravel encrypted casts and are hidden from serialization and logs.

---

## Feature highlights

### Projects & deployment engine
- Deployment methods: GitHub, GitLab, generic Git URL, ZIP upload, local folder (`cloudctl`), Dockerfile, Docker Compose, prebuilt image.
- Full pipeline in `DeploymentService`: validate → fetch/extract source → detect framework → render runtime template → build isolated image on the agent → apply env/storage/limits/network → Traefik labels → start → health check → cut over → remove old container.
- **Blue/green cutover:** the new container carries the same Traefik router labels; the old production container is only removed after the new one reports healthy. On failure the new container is removed, logs/error are preserved, the previous active deployment keeps serving and an alert is raised.
- **Rollback** starts a new deployment from a previous successful image (kept on the node) with the same health-gated cutover.
- Build logs are streamed live from the node agent into the deployment record while the image builds and displayed live in the UI/CLI.
- **Runtime auto-detection:** inspects the source tree for Node/Next/Vite (npm, pnpm, yarn lockfiles), Laravel/PHP, Go, Django (WSGI module), FastAPI/Flask (module + app variable), plain Python entrypoints, Dockerfiles, static sites and `Procfile` `web:` commands. The detected install, build, entrypoint and start commands are written to the deployment log and project overview; `{{PORT}}` is resolved automatically. A `package.json` used only for asset tooling (for example Tailwind) does not turn a plain HTML or PHP site into a Node app.
- **Static HTML & frontend hosting:** plain HTML/CSS/JS sites and built frontends (Vite, React, Vue, Svelte, Astro, Angular) are served by the bundled Nginx runtime with optional SPA fallback and clean URLs (`/about` → `about.html`). ZIP archives created on Windows with backslash folder separators and nested folders are extracted correctly, and a single top-level folder in an archive is unwrapped automatically.
- **One-click app catalog:** deploy popular self-hosted apps as managed prebuilt-image projects with auto-generated secrets, health checks, resource limits and optional domain wiring — n8n, Vaultwarden, Uptime Kuma, Gitea, PocketBase, MinIO, Ghost, Metabase, Redis Insight, code-server, Grafana, IT-Tools, Syncthing, Memos and Excalidraw.
- **Auto-deploy webhooks:** GitHub push webhooks (`X-Hub-Signature-256`), GitLab push webhooks (`X-Gitlab-Token`) and a generic signed webhook (`X-Cloud-Panel-Signature: sha256=…`) trigger deployments for the tracked branch, in addition to secret CI/CD deploy hook URLs.
- **Background workers & bots:** Dedicated built-in runtime presets **Telegram bot (Node.js)**, **Discord bot (Node.js)**, **Telegram bot (Python)** and **Discord bot (Python)** host long-running bots with no HTTP server — pick the preset, upload/connect the bot source, add `BOT_TOKEN` / `DISCORD_TOKEN` under Environment variables and deploy (no domain needed). Auto-detect also recognizes bots from Python/Node dependencies and entrypoints (`bot.py`, `aiogram`, `discord.js`, `telegraf`, …). Instead of failing on the default `/` HTTP probe, the deployment verifies the process stays up without restarting; exits during startup fail fast with container logs and a token diagnostic (`TelegramUnauthorizedError` → check `BOT_TOKEN` in project env). Clear the health path manually for other worker processes; Compose services also receive a Docker health check when a health path is configured.
- **Add-ons for bot & web app hosting:** select **FFmpeg**, **aria2**, **ImageMagick**, **Chromium (headless Chrome)** and/or **Firefox (headless)** in step 2 of the project wizard or later under **Settings → Add-ons & system packages** (also `--addons ffmpeg,chromium` in `cloudctl`). Add-ons are installed at image build time into the final Alpine (`apk`) or Debian (`apt`) runtime stage — no Dockerfile editing or manual shell commands needed — and reapplied on every deploy/rebuild. Chromium ships a Docker-safe launcher (`--no-sandbox --disable-dev-shm-usage`) and exports `CHROME_BIN`, `CHROMIUM_BIN`, `PUPPETEER_EXECUTABLE_PATH` and `PUPPETEER_SKIP_CHROMIUM_DOWNLOAD`; Firefox exports `FIREFOX_BIN` and `MOZ_HEADLESS=1`. Works for Node/Next.js bots and web apps (Puppeteer, whatsapp-web.js, Playwright Chromium), Python/Django/FastAPI/Flask apps, Laravel/PHP, Go and all bot presets. Static/React/Vue sites and Dockerfile/Compose/prebuilt-image projects manage their own packages. See [docs/addons.md](docs/addons.md).
- **Faster repeat deploys:** dependency layers are cached (Composer installs from `composer.json`/lock only, Python installs from `requirements.txt` before copying source), local `vendor`/`node_modules`/`.venv` folders are excluded from the upload context, Docker build output streams while it runs, and health checks poll every second with fast-start intervals.
- Runtime templates are database rows (editable in Settings → Templates), seeded with Laravel, PHP, Node, Next.js, React, Python, Django, FastAPI, Flask, Go, Static and the four Telegram/Discord bot presets (Node.js and Python). Placeholders allow version/port/build command customization. New custom templates can be added without backend changes.
- **Selectable runtime versions (all real base images):**
  - Laravel — PHP 8.6, 8.5, 8.4, 8.3, 8.2 (default 8.5)
  - PHP — PHP 8.6, 8.5, 8.4, 8.3, 8.2, 8.1 (default 8.5)
  - Node.js / Next.js / React — Node.js 26, 24, 22, 20, 18 (default 24)
  - Python / Django / FastAPI / Flask — Python 3.15, 3.14, 3.13, 3.12, 3.11, 3.10 (default 3.13; Gunicorn/Uvicorn installed automatically for the frameworks)
  - Go — 1.27, 1.26, 1.25, 1.24, 1.23, 1.22 (default 1.27)
  - Static websites use bundled Nginx 1.27; Dockerfile / Compose / prebuilt image runtimes use the version defined by your own image.
  - Existing installs are upgraded by a forward-only migration (`2026_01_02_000001_upgrade_builtin_runtime_templates`) that preserves customized Dockerfiles.

### Game servers
- Templates in `game_templates` (seeded, editable, extensible): Minecraft Java family, Bedrock, SA-MP, FiveM, Terraria, custom.
- Each server: start/stop/restart/kill, live console (xterm.js + WebSocket), stdin command endpoint and quick commands, file manager, optional SFTP sidecar (`atmoz/sftp:alpine`) with its own credentials and port, persistent volume, backups/restore, logs, player counts through RCON where supported (`rcon-cli list` for itzg images), variables, startup override, CPU/RAM/disk limits.
- Images: `itzg/minecraft-server:java25` (default; `java21` and `java17` also selectable), `itzg/minecraft-bedrock-server:latest`, `ghcr.io/pterodactyl/games:samp`, `spritsail/fivem:latest`, `ryshe/terraria:latest`. SA-MP/FiveM runtime images need your server files/license key — the UI explains this.
- **Modrinth installer for Minecraft Java (plugins, mods & modpacks):** a dedicated **Plugins & Mods** tab on Minecraft Java servers talks to the public [Modrinth API v2](https://docs.modrinth.com/api/). The panel detects the server software and target Minecraft version, searches Modrinth with loader + game-version facets, lists compatible versions, downloads the chosen file, verifies its SHA-512/SHA-1 hash, and uploads it through the node agent directly into the server volume — `plugins/` for Paper/Purpur/Spigot/Bukkit/Folia/Velocity/Waterfall/BungeeCord servers and `mods/` for Fabric/Quilt/Forge/NeoForge servers. Required Modrinth dependencies are resolved and installed automatically; updating a project removes the previous file. The **Installed** view reads the real folder from the volume, tracks projects and versions (plus manually uploaded files), checks for newer compatible versions, updates in one click and removes files. **Modpacks (.mrpack)** can be browsed and installed with a queued background job with live progress/log: server-side files from `modrinth.index.json` are hash-verified and uploaded relative to the server root, then `overrides/` and `server-overrides/` are applied (`client-overrides/` and client-only files are skipped; unsafe paths are rejected). Downloads only come from an allowlisted Modrinth CDN host and all files stay confined to the server's volume. See [docs/games.md](docs/games.md#modrinth-install-plugins-mods--modpacks).

### Databases
- PostgreSQL 17/16/15, MySQL 8.4/8.0, MariaDB 11.4/10.11, Redis 7.4/7.2.
- Real provisioning job: run container → wait Docker health → create app user/database (`psql` or `mysql` via agent exec; Redis ACL/auth check) → store generated credentials encrypted.
- Internal hostname on the private `cloud-panel` Docker network; no host port unless explicitly published. Linked projects automatically receive `DB_*` / `REDIS_*` variables on deploy (explicit project env wins).
- Extra users with read-only/read-write/admin privileges, password reveal (audited), start/stop/restart, recreate-on-limit-change preserving the data volume, logs, health polling, scheduled/manual backups.

### Domains, Traefik, Cloudflare, SSL
- Manual DNS verification: if the hostname already resolves to the node's public IP (A/AAAA/CNAME) it verifies in one click; TXT ownership challenge remains a fallback and is required for wildcards.
- **Edit vhost** dialog per domain: container port, path prefix, redirect/forward URL, health check path, DNS origin, TLS/force-HTTPS toggles and custom response headers — applied live without downtime.
- Cloudflare mode creates/verifies records and activates routing automatically; pending certificates are polled automatically and the scheduler reconciles them every minute.
- Internal development hosts (`*.localhost`, `*.test`, `*.internal`, configured suffix) are HTTP-only and never claim a public certificate.
- Cloudflare integration uses **scoped API tokens only** (never Global API Keys): verify token, list zones, list/create/update/delete A/AAAA/CNAME/TXT records (incl. wildcards), automatic routing + TXT verification record for domains, optional proxying.
- Traefik labels generated per domain: host/path rules, per-domain port, HTTP→HTTPS redirects, redirect-only domains, response header middleware, WebSocket-transparent routing, health checks, wildcard DNS-01 resolver (`cloudflare`).
- Certificate status is read from Traefik's `acme.json` by the agent: only public certificate metadata is returned; the API parses issuer/expiry and only marks a certificate `active` after it actually exists. Alerts for pending, expiring and expired certificates.
- Domain changes trigger a zero-downtime replacement container so labels are applied (plain image-based projects; Compose projects apply routing labels on redeploy).

### Nodes & infrastructure
- Agent heartbeat every poll cycle persists real CPU, memory, disk, network, load, container counts and node usage history. Offline/maintenance nodes are never selected for new deployments; maintenance blocks placement; stale heartbeats are detected.
- Add/edit/remove nodes, roles (web/game/database/general), labels (`public_ip` drives DNS targets), locations, maintenance mode, live container listing, per-node detail page.
- **Host security controls:** per-node firewall management (inspect UFW/firewalld rules, add allow/deny rules with optional source IP/CIDR, delete rules) and fail2ban controls (jail status, banned IPs, one-click unban, start/stop/restart) through the signed agent. Published game-server ports are opened automatically.
- **Docker disk cleanup:** per-node Docker disk usage breakdown and safe prune (stopped containers, dangling/all unused images, build cache, optional unused volumes) with reclaimed-space reporting.
- SSH key pairs (RSA-3072) generated on the API, private key encrypted, fingerprint + public key shown once.
- Infrastructure provider records (Hetzner, DigitalOcean, Vultr, Linode, generic SSH) with encrypted credentials and JSON defaults.
- Cloud-init and `infrastructure/cloud-init/install-agent.sh` bootstrap Ubuntu LTS VPS nodes.
- Bundled Compose stack self-registers its local agent node on boot (`cloud:ensure-local-node`).

### Backups
- Targets: project persistent volume (`/data`), game server volume, database (pg_dump / mysqldump / Redis volume export), full panel configuration export (secrets excluded).
- Stored on the `backups` filesystem disk: local host bind mount `./data/backups` or any S3-compatible bucket.
- SHA-256 checksums, gzip/SQL/JSON verification, manual verify action, download, restore with checksum validation, retention pruning, per-resource schedules (`hourly`, `every_6_hours`, `daily`, `weekly`).

### Monitoring, alerts, terminal & files
- Overview, project/game/database stats, node metrics, historical charts (`15m`–`30d` bucketed server-side), container reconcile, application health/restart-loop checks, DB and game health refresh, alert dedupe/resolve/acknowledge.
- **Notification channels:** Telegram bot, Discord webhook, custom signed JSON webhook and email via your own SMTP server, each with an enable toggle and minimum severity filter (`info` / `warning` / `critical`); test each channel from Settings.
- Secure xterm.js web terminal for project shells **and process consoles** (attach to container stdin/stdout) plus game consoles via the WS gateway.
- File manager with browsing, text editing, multi-file drag-and-drop upload, ZIP upload/extract, download as ZIP, new file/folder, copy path, rename/move, chmod, delete; confined to the workload's named volume.
- **Project SFTP drop folder:** enable an optional SFTP sidecar per project (auto-allocated port, generated credentials, reveal/rotate/disable, encrypted password). Uploads land directly in the project's persistent volume and appear in the file manager; the sidecar follows the project across deploy/start/stop/restart/delete.

### Security & account
- Private admin-only login, no registration route, rate-limited login (5/min per email+IP), optional TOTP 2FA with QR code/recovery codes, **passkeys (WebAuthn)** with Face ID / Touch ID / Windows Hello / hardware keys (pure-PHP verification, single-use challenges, origin + RP ID checks, signature counter replay protection), HttpOnly encrypted session cookies + CSRF, session list/revoke, personal API tokens with abilities/expiry, password change revoking other sessions/tokens, CLI password reset (`php artisan cloud:user`).
- SSRF guard for Git URLs and webhooks (private/loopback/reserved ranges rejected), archive ZIP-slip and symlink rejection, strict path normalization for files, argument-array process execution, commands executed only inside isolated containers.
- Optional OAuth is intentionally **not enabled** (no second login path). No customer billing or tenant code exists anywhere in the repository.

---

## Quick start — one command on Ubuntu 22.04/24.04 LTS

On a fresh Ubuntu VPS, the installer sets up **everything**: Docker Engine + Compose plugin, the application source, all secrets, the MySQL 8.4 panel database, the bundled local node agent, a random direct HTTPS port and the private admin login. It asks for your admin email and admin password (plus an optional custom domain), then starts and health-checks the whole stack.

```bash
# One command on a fresh Ubuntu VPS — default URL: https://<server-ip>:<random-port>
curl -fsSL https://raw.githubusercontent.com/saolyhour404-dev/cloud-panel/main/install.sh | sudo bash

# Or set your own panel domain in the same command (e.g. panel.example.com or cloud.example.com):
curl -fsSL https://raw.githubusercontent.com/saolyhour404-dev/cloud-panel/main/install.sh | sudo bash -s -- --domain panel.example.com
```

Or, from an existing checkout:

```bash
sudo bash install.sh
```

What you'll be asked:

1. **Admin email** and **admin password** — the private login for the panel. The password must be at least 12 characters with upper/lowercase letters, a number and a symbol. It is stored only as a bcrypt hash in MySQL, never in `.env`.
2. **Panel domain (optional)** — enter your own hostname such as `panel.example.com` or `cloud.example.com` (its DNS `A` record must point to the VPS), or press Enter to use the default URL only. The panel is immediately reachable at **`https://<server-ip>:<random-port>`** with a generated self-signed IP certificate (accept the browser warning once). With a custom domain, **HTTPS is automatic**: Traefik requests and renews a trusted Let's Encrypt certificate via HTTP-01 (the installer triggers and verifies it immediately when DNS already points to the VPS, otherwise it is issued automatically on the first HTTPS visit once DNS is ready — no certbot or manual certificate steps).

Non-interactive / scripted install:

```bash
sudo bash install.sh --non-interactive \
  --email you@example.com \
  --password 'YourStrong!Password2026'
# Optional custom domain: add --domain panel.example.com (or cloud.example.com)
# Otherwise the default direct URL https://<ip>:<random-port> is used.
```

Re-running `install.sh` keeps existing secrets and data, keeps the selected random port, applies any flags you pass (for example `--password` to reset the admin password, `--domain cloud.example.com` to change the hostname, `--domain none` to clear a custom domain, `--panel-port` to change the direct port), and brings the stack up to date. See [docs/installation.md](docs/installation.md) for all options and the manual install path.

Open the printed `https://<server-ip>:<random-port>` address and sign in with the admin email/password you entered. On boot the API runs migrations against MySQL, seeds runtime/game templates, creates the admin, and registers the bundled local agent as the `local-node` (roles: web, game, database, general) once it responds.

### Easy deploy, domains & HTTPS

- **Create & deploy in one step**: the New Project wizard has an optional domain field and an "Deploy immediately after creating" switch (on by default). It builds and starts the container right away.
- **Connect a domain after deploy**: when a deployment is live, the project page shows **Connect domain**. Enter `app.example.com`; if its DNS `A` record already points at your server, routing activates immediately and Traefik requests a free Let's Encrypt certificate automatically. If DNS is not ready yet, the panel shows the exact `A` record to create and a Verify button.
- **Cloudflare one-click DNS**: connect a scoped Cloudflare token under **Domains → Cloudflare DNS**; adding a domain in Cloudflare mode creates the DNS records and activates routing automatically.
- **Edit vhost & HTTPS**: every domain has an **Edit vhost** dialog to change the container port, path prefix, forwarding URL, health check path, DNS origin, force-HTTPS/TLS toggles and custom response headers. Changes are applied to the live container without downtime.
- **Certificate status**: pending certificates are polled automatically and update to active once Let's Encrypt finishes; the scheduler refreshes every minute.

Add a second VPS as a node: run `infrastructure/cloud-init/install-agent.sh` there and add the node under **Nodes** with the agent URL and token. Full guide: [docs/vps-preparation.md](docs/vps-preparation.md).

### Remote nodes on separate VPS (summary)

```bash
# On the node VPS (after installing Docker + Compose)
git clone https://github.com/saolyhour404-dev/cloud-panel.git /opt/cloud-panel-src
sudo bash /opt/cloud-panel-src/infrastructure/cloud-init/install-agent.sh \
  --panel-repo https://github.com/saolyhour404-dev/cloud-panel.git \
  --agent-url http://<private-node-ip>:9090 \
  --token "<same AGENT_TOKEN or per-node token>"
```

Then in the panel: **Nodes → Add node**, enter `http://<private-node-ip>:9090`, the token, choose roles/location/public IP. Keep 9090 private.

---

## Local development (without Compose)

Tested on Windows with Docker Desktop, Node 24, PHP 8.5, Composer 2.10. The production target remains Linux/Ubuntu + Docker Compose.

```bash
# 1. Dependencies
composer install --working-dir=apps/api
pnpm install
pnpm --filter @cloud-panel/agent build
pnpm --filter cloudctl build

# 2. API (uses SQLite by default in apps/api/.env)
cd apps/api
php artisan migrate:fresh --seed
php artisan cloud:user admin@example.com --reset --password='YourStrong!Password1'
php artisan serve --host=127.0.0.1 --port=8000
# separate terminals:
php artisan queue:work --sleep=1 --tries=1 --timeout=3600
php artisan panel:ws-gateway --port=8081
php artisan schedule:work

# 3. Agent (Windows: Docker Desktop named pipe; Linux/macOS: /var/run/docker.sock)
cd apps/agent
$env:AGENT_TOKEN="local-dev-agent-token-0123456789abcdef"    # >= 24 chars
$env:AGENT_STATE_DIR="$PWD/../../data/agent"
$env:DOCKER_SOCKET="//./pipe/docker_engine"                  # omit on Linux/macOS
$env:AGENT_HELPER_IMAGE="alpine:3.20"                       # or cloud-panel-agent:latest
node dist/index.js

# 4. Dashboard
cd ../dashboard
# API_INTERNAL_URL defaults to http://127.0.0.1:8000
pnpm build && node node_modules/next/dist/bin/next start -p 3000
# or: pnpm dev
```

Then log in at `http://localhost:3000`, add a node with URL `http://127.0.0.1:9090` and the same token, and deploy. Note: locally without `schedule:work`, run **Nodes → Poll agent** before deploying so the heartbeat is fresh.

See [docs/development.md](docs/development.md) for more.

---

## Repository layout

```
cloud-panel/
├── apps/
│   ├── dashboard/          # Next.js 16 frontend
│   ├── api/                # Laravel 12 API, WS gateway, jobs, commands
│   ├── agent/              # Node.js Docker agent (+ vitest tests)
│   └── cli/                # cloudctl
├── packages/
│   ├── types/              # shared API contracts
│   └── shared/             # formatting + status helpers
├── infrastructure/
│   ├── docker/             # API/dashboard Dockerfiles, nginx, php.ini, entrypoint
│   ├── traefik/            # static reference config + dynamic route example
│   ├── cloud-init/         # Ubuntu cloud-init + install-agent.sh
│   └── templates/          # systemd unit + nginx templates
├── docker-compose.yml
├── .env.example
├── docs/
└── README.md
```

## Documentation

- [Installation](docs/installation.md)
- [Architecture & data flow](docs/architecture.md)
- [VPS preparation](docs/vps-preparation.md)
- [Domains & Traefik routing](docs/domains.md)
- [Cloudflare DNS](docs/cloudflare.md)
- [SSL certificates](docs/ssl.md)
- [Backups & restore](docs/backups.md)
- [Game servers](docs/games.md)
- [Project add-ons (FFmpeg, aria2, ImageMagick, headless Chrome/Firefox)](docs/addons.md)
- [CLI (cloudctl)](docs/cli.md)
- [Security model](docs/security.md)
- [Troubleshooting](docs/troubleshooting.md)
- [Development guide](docs/development.md)

## Testing & verification

```bash
cd apps/api && php artisan test                # feature/unit tests (auth, 2FA, tokens, projects, SSRF, Traefik labels, ZIP-slip, runtime detection, game servers, files, Modrinth installs & modpacks)
pnpm --filter @cloud-panel/agent test         # 9 agent tests (HMAC signing, replay window, HTTP auth, validation)
pnpm --filter @cloud-panel/agent typecheck
pnpm --filter cloudctl typecheck
pnpm --filter dashboard exec tsc --noEmit
pnpm --filter dashboard build
```

### Known practical limits (honest notes)

- **Storage limits** are applied as labels and tracked/alerts, but Docker local named volumes have no portable hard quota. Enforce hard quotas with XFS project quotas or a CSI/storage driver if you need them. CPU and memory limits are hard cgroup limits.
- **Compose deployments** are built and started with `docker compose`; they are not zero-downtime and cannot be rolled back to an image tag. Rollback is available for image-based deployments (all regular runtimes, Dockerfile and prebuilt images).
- **Git providers** support public/HTTPS repositories with optional token auth; auto-deploy webhooks are implemented for GitHub push events, GitLab push events and generic HMAC-signed webhooks.
- **Infrastructure providers** are credential records/extension points; the panel does not call provider APIs to create billable VPS instances. Nodes are installed with the provided cloud-init/agent installer.
- **OAuth login** is intentionally omitted; the private panel uses password + optional TOTP + passkeys + optional VPN/access gateway.
- **SA-MP / FiveM** templates provide working runtime images but require you to upload server files and (for FiveM) provide a Cfx.re license key.
- For the optional SFTP sidecar, game servers publish the configured SFTP port on the node. Restrict it with the host firewall, or disable SFTP when unused.
