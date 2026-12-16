# Troubleshooting Guide

## First checks

```bash
docker compose ps
docker compose logs --tail=100 api queue scheduler ws-gateway agent dashboard traefik
```

- API health: `curl -fsS https://<PANEL_DOMAIN>/api/health` → `{"data":{"status":"ok",...}}`
- Queue must be running (`queue` container) for deployments/provisioning/backups to leave `queued`.
- Scheduler must be running (`scheduler` container) for node heartbeats, certificate sync and scheduled backups. Without it nodes go offline after `AGENT_OFFLINE_AFTER` seconds and deployments are refused as stale.

## Installation / containers fail immediately after upload from Windows

| Symptom | Cause / fix |
|---|---|
| `install.sh: set: pipefail: invalid option name` | `install.sh` has Windows CRLF line endings. Run `sed -i 's/\r$//' install.sh` and re-run. |
| `api` container exits after a few seconds, `docker compose logs api` is empty or shows `api-entrypoint: no such file or directory` | CRLF line endings in repository files (entrypoint, Dockerfiles, nginx config). The installer now normalizes the checkout automatically; fix an existing copy with `grep -rIl $'\r' . --exclude-dir=.git --exclude-dir=data --exclude-dir=logs \| xargs -r sed -i 's/\r$//'` then `docker compose build --no-cache api && docker compose up -d`. |
| Prevent CRLF on upload | Create the upload archive with `git -c core.autocrlf=false archive --format=tar.gz -o cloud-panel.tar.gz HEAD`; `.gitattributes` enforces LF for all text files. |

Check inside the built image: `docker run --rm --entrypoint head cloud-panel-api:latest -n 1 /usr/local/bin/api-entrypoint | cat -A` should show `#!/bin/sh$` (no `^M`).

## Login and sessions

| Symptom | Cause / fix |
|---|---|
| 419 “CSRF token mismatch” | Cookie/CSRF token expired or `SANCTUM_STATEFUL_DOMAINS` doesn’t include the host you are browsing. Set it to `panel.example.com` and reload. The dashboard retries once automatically. |
| Login succeeds but next request is 401 | Session cookie not being sent. Use the same hostname (no mixing panel IP and domain), set `SESSION_DOMAIN=null`, `SESSION_SECURE_COOKIE=true` only with HTTPS. |
| “Too many login attempts” | Wait 60 s; login is limited to 5 attempts/minute per email+IP. |
| Forgot admin password | `docker compose exec api php artisan cloud:user admin@example.com --reset` (generates a strong password; `--password=...` to choose). Revokes all API tokens. |
| 2FA lost | Use a recovery code, or from the server CLI run `docker compose exec api php artisan tinker --execute="App\\Models\\User::where('email','admin@example.com')->update(['two_factor_secret'=>null,'two_factor_recovery_codes'=>null,'two_factor_confirmed_at'=>null]);"` |
| Dashboard loads blank / API errors | Check browser devtools network: requests go to `/backend/...`. Ensure `API_INTERNAL_URL=http://api:8000` (Compose) or API is running on port 8000 for local dev. |

## Nodes and agents

| Symptom | Cause / fix |
|---|---|
| Node saved as offline | Agent unreachable from the API container. From the API container test `curl http://agent:9090/livez` or for remote nodes `http://<private-ip>:9090/livez`. Check firewall/VPN, URL and token. |
| “Invalid signature” from agent | Token mismatch (trailing whitespace/newlines) or server clock skew > 5 minutes. Re-enter token in node settings, sync time with NTP. |
| Node goes offline repeatedly while agent is up | Scheduler not running. `docker compose logs scheduler`; run `php artisan cloud:poll` manually. |
| “has no recent heartbeat” at deploy | Run **Nodes → Poll agent** (or wait for scheduler). |
| Deploy refused: “Node is not available” | Node status offline or maintenance mode. Check **Nodes**; clear maintenance; poll agent. If a deploy was queued before the node went down, fix the node and redeploy. |
| Agent container restarts: Docker permission denied | `/var/run/docker.sock` must be mounted; agent container runs as root internally. On SELinux hosts use `:z` or appropriate context. |
| Remote agent helper errors about zip/unzip | `AGENT_HELPER_IMAGE` must point to the agent image (contains `zip`/`unzip`), not plain `alpine`. |

## Deployments

| Symptom | Cause / fix |
|---|---|
| Stuck in `queued` | `queue` worker not running or crashed. Check `docker compose logs queue`. Clear stale jobs with `php artisan queue:restart` after fixing. |
| Build fails | Open deployment logs. Common causes: wrong `build_command`/`start_command`, missing lockfile, Dockerfile path wrong, private npm/composer registry credentials, build context too large, insufficient disk on node. |
| “Git clone failed” | Private repo needs **Access token**; branch must exist; URL must be HTTPS and resolve publicly (SSRF guard blocks private/loopback addresses). Ensure API container has DNS/internet access. |
| Health check times out | The container started but `http://127.0.0.1:<port><health_path>` never returned success. Ensure the app listens on `0.0.0.0` (not `127.0.0.1`), uses the configured port, and responds 2xx/3xx. Use a lightweight endpoint; increase grace period (`health_check_grace_seconds`) for slow apps. Set an empty health path to rely on running state only. |
| Health check fails because curl/wget missing | Managed runtimes include curl or wget; custom images may not. Install curl/wget in the image, or clear the health check path for that project. |
| App is healthy in browser but fails checks | `PORT` or `HOST` binding; HTTPS redirect inside app; path returns 401/404 (health check treats ≥400 as failure unless redirect); large startup time. |
| Telegram/Discord bot or worker deploy fails | Pick a built-in **Telegram bot** / **Discord bot** preset (Node.js or Python) or leave **Health check path** empty — workers do not listen on HTTP, so the deployment checks process stability instead (auto-detected Python/Node bots also fall back to this check). A bot that exits during startup fails the deployment with its logs; use the logs tab and confirm project env vars such as `BOT_TOKEN` / `DISCORD_TOKEN` are set, not just a local `.env` file (CLI excludes `.env` by default - use `cloudctl env set` or `--include-env`). |
| Add-ons (FFmpeg, Chromium, Firefox, …) are missing inside the container | Add-ons are baked into the image at build time. Save the selection, then **Redeploy** or **Rebuild** the project; a restart alone reuses the old image. Also check the deployment log for the `Installing add-ons into the image` line and build errors from `apk`/`apt-get`. Add-ons are unavailable for static/React/Vue sites and Dockerfile/Compose/prebuilt-image projects. |
| Chromium/Puppeteer fails to launch in a bot container | Install the **Chromium (headless Chrome)** add-on, raise the memory limit to at least 1024 MB, redeploy, and either rely on `PUPPETEER_EXECUTABLE_PATH` (Puppeteer/whatsapp-web.js) or pass `process.env.CHROME_BIN` as `executablePath` (Playwright Chromium). The add-on launcher already includes `--no-sandbox --disable-dev-shm-usage`. On Alpine, Playwright's own Firefox build is not supported — use Chromium or a Python (Debian) runtime. |
| Add-on selection returns HTTP 422 `addons` | The selected add-on is unknown/duplicated, or the project uses static, React, Vue, Dockerfile, Compose or prebuilt-image mode. Remove add-ons before switching runtime/method. |
| `TelegramUnauthorizedError` / `Telegram server says - Unauthorized` in deployment logs | Telegram rejected the bot token. Create a fresh token with @BotFather, save it as `BOT_TOKEN` (or the variable your bot reads) in the project **Environment** tab, and redeploy. Also make sure the repo's `.env` does not contain a stale token baked into the image. |
| Redeploy replaced nothing / previous container still running | Check deployment status and logs; on failure the old container is intentionally kept. On success previous removal is logged (warnings if removal failed — investigate manually). |
| Rollback unavailable | Rollback requires a previous successful deployment with an image tag (all image-based runtimes/Dockerfile/prebuilt images). Compose deployments have no rollback target. |
| Rollback fails pulling image | Local images live on the original node. Ensure the project is on the same node where the image was built, or redeploy. |
| Compose deployment fails | Compose file path/service name must exist in the repo; service must build/start; inspect build logs. Compose project name is `cp-<slug>`. |

## Domains, Traefik, SSL

| Symptom | Cause / fix |
|---|---|
| Domain verification fails | TXT record `_cloud-panel-verify.<host>` must equal `cloud-panel-verify=<token>`; routing record must resolve to the configured target (wildcards skip routing check). Wait for TTL propagation. For Cloudflare mode, click Verify so records sync. |
| Domain active but site 404/502 | Container not listening on target port; Traefik not on `cloud-panel` network; container labels missing (Compose projects need redeploy); project stopped. Check `docker inspect <container> --format '{{json .Config.Labels}}'` and Traefik logs. |
| Routing change not visible | For image-based projects a sync job replaces the container (check Deployments queue/worker). For Compose projects redeploy. |
| Certificate pending | See [ssl.md](ssl.md) troubleshooting table: DNS, ports 80/443, ACME email, Traefik volume, container name for cert reading. |
| Internal `.test` domain shows HTTP only | Expected. Internal domains never request public certificates. |
| Cloudflare token rejected | Token needs `Zone:Read` + `DNS:Edit`; check **Verify token** message. Zone must be visible to the token. |
| Wildcard certificate fails | Set `CF_DNS_API_TOKEN` in Traefik environment and ensure the `cloudflare` resolver exists. |

## Databases

| Symptom | Fix |
|---|---|
| Provisioning stuck/error | Open database detail → Logs; error shown at top. Common: port conflict (if public), invalid engine/version, node missing database role, image pull failure, insufficient memory (MySQL needs ≥512 MB comfortably). |
| `Database did not become healthy` | Inspect logs tab; increase memory; initial MySQL initialization can take longer on slow nodes (retry provisioning). |
| App cannot connect | Link database to project (database → Overview → Connect project), redeploy the project, verify env vars exist in project Environment and container env. Host is the internal container name, port e.g. 5432/3306/6379. |
| Password reveal fails | Database container stopped or node offline; start the database/node. |
| User creation fails | Database must be running; username lowercase start letter; password 12–128 chars of allowed set. |
| Delete database blocked | Wait for provisioning to finish; type exact database name; volume deletion error requires node online. |

## Game servers

| Symptom | Fix |
|---|---|
| Install fails with validation/agent error | Ensure agent/API are on current code (rebuild/restart after pulling). Check error text at top of server page / Logs tab. |
| Minecraft exits / EULA | Set `EULA=TRUE`; keep `MEMORY` below container memory limit. |
| SA-MP / FiveM not joining | Upload server files via Files/SFTP; FiveM needs `FS_KEY`; check startup command `./samp03svr` and port mappings. |
| Console shows nothing | Some images don’t attach console to stdin/stdout; check Logs tab and image docs. Minecraft family works. |
| SFTP unreachable | Sidecar must be running; host SFTP port open in firewall; reveal credentials. Disable SFTP if not needed to avoid exposing a port. |

## Backups

| Symptom | Fix |
|---|---|
| Backup remains `pending` | Queue worker down. |
| Backup failed | Check Backups error. Node offline/DB stopped, volume missing, database dump command error (see error text), or storage disk/bind mount permission issue. |
| Restore fails checksum | Archive modified/corrupted; do not restore. Use an earlier backup. |
| S3 errors | Check `BACKUP_S3_*`, bucket permissions, endpoint/region, path-style for MinIO/R2. |

## Web terminal / gateway

| Symptom | Fix |
|---|---|
| WebSocket connection failed | `WS_PUBLIC_URL` must be reachable from the browser (`wss://<PANEL_DOMAIN>/ws` in Compose). Check `ws-gateway` container logs and Traefik router `/ws`. Ensure `SESSION_SECURE_COOKIE` doesn’t block API auth; WS itself uses tickets. |
| “Invalid or expired ticket” | Tickets live 60 s and are single-use. Reconnect. |
| Mixed content / ws:// on HTTPS | Replace `ws://` URL with `wss://` via `WS_PUBLIC_URL`. The UI auto-upgrades ws→wss on HTTPS pages. |
| Gateway exits / class errors | Rebuild the API image after code updates; gateway uses `cboden/ratchet` + `ratchet/pawl` from Composer. |

## Frontend

| Symptom | Fix |
|---|---|
| Next.js build fails on a fresh server | Ensure Node 22+ / pnpm 10+; API must not be required at build time. Build with Dockerfile for production. |
| API 500 in dashboard | Check `docker compose logs api` and `storage/logs/laravel.log`. `APP_DEBUG=false` hides details in HTTP responses. |
| Login page loads but API calls 404 | In Compose, dashboard must be rebuilt when changing `NEXT_PUBLIC_API_BASE`/`API_INTERNAL_URL` (build args). |

## Diagnostics commands

```bash
docker compose ps
docker compose logs --tail=200 api
docker compose exec api php artisan about
docker compose exec api php artisan queue:failed
docker compose exec api php artisan cloud:poll
docker compose exec api php artisan cloud:sync-certificates
docker compose exec api php artisan cloud:prune
docker compose exec api tail -n 100 storage/logs/laravel.log
docker compose exec mysql sh -c 'exec mysqldump -u root -p"$MYSQL_ROOT_PASSWORD" --single-transaction --routines --events cloudpanel' > /tmp/panel-backup.sql
```
