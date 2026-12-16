# REST API Reference

Base URL: `https://<PANEL_DOMAIN>` (or `http://localhost:8000` in local development). All responses are JSON. Successful single resources use `{"data": ...}`; lists add `meta` and `links` for pagination. Errors use `{"message": "...", "errors": {...}, "code": "..."}` with proper HTTP status codes.

## Authentication

Two mechanisms, both admin-only:

1. **Browser session (SPA):** Sanctum cookie + CSRF.
   - `GET /sanctum/csrf-cookie` sets `XSRF-TOKEN` and session cookies.
   - Send `Cookie` + `X-XSRF-TOKEN` (URL-decoded cookie value) + `Accept: application/json` + `Referer`/`Origin` for the frontend host.
2. **Personal API token:** `Authorization: Bearer <token>` (no CSRF, no cookies) — intended for `cloudctl`, scripts, curl.

Rate limit: `POST /api/auth/login` 5 failed attempts/min per email+IP.

### Auth endpoints

| Method | Path | Description |
|---|---|---|
| POST | `/api/auth/login` | `{email, password, remember?}` → `{two_factor_required, challenge?, user?}` |
| POST | `/api/auth/two-factor-challenge` | `{challenge, code}` → completes login (TOTP or recovery code) |
| GET | `/api/auth/me` | Current user + public panel settings |
| POST | `/api/auth/logout` | Logout / revoke current bearer token |
| POST | `/api/auth/password` | `{current_password, password, password_confirmation}` |
| POST | `/api/auth/two-factor/setup` | Generate pending TOTP secret + recovery codes |
| POST | `/api/auth/two-factor/enable` | `{code}` confirm and enable |
| POST | `/api/auth/two-factor/disable` | `{password, code}` |
| GET | `/api/auth/sessions` | List database sessions |
| DELETE | `/api/auth/sessions/{session}` | Revoke another session |
| GET/POST | `/api/tokens` | List / create personal token (`name, abilities?, expires_in_days?`) |
| DELETE | `/api/tokens/{id}` | Revoke token |
| GET | `/api/health` | Public liveness probe (no auth) |

### Overview, monitoring, alerts

`GET /api/overview` · `GET /api/monitoring?range=15m|1h|6h|24h|7d|30d` · `GET /api/alerts?status=open|resolved&severity=` · `POST /api/alerts/{id}/acknowledge` · `POST /api/alerts/{id}/resolve` · `GET /api/activity?search=&action=&page=`

### Projects

| Method | Path | Description |
|---|---|---|
| GET | `/api/projects?page=&search=&status=&runtime=&node_id=` | Paginated list (with node, latest/active deployments, domains count, stats) |
| POST | `/api/projects` | Create (JSON, or multipart with `source` ZIP for `zip`/`local`). Accepts `addons: ["ffmpeg", "chromium", ...]` for generated bot/web-app runtimes |
| GET | `/api/projects/{id}` | Detail incl. domains, env (masked), databases, stats, webhook_url, `addons` |
| PATCH | `/api/projects/{id}` | Update config/resources/source/build_config/addons |
| DELETE | `/api/projects/{id}?remove_volume=0\|1&force=0\|1` | Remove container (+ optional volume); blocked while deploying |
| POST | `/api/projects/{id}/deploy` | Queue deployment → `202` deployment |
| POST | `/api/projects/{id}/redeploy` | Same as deploy |
| POST | `/api/projects/{id}/rebuild` | Queue deployment with Docker `no_cache` |
| POST | `/api/projects/{id}/rollback` | `{deployment_id}` → queue rollback deployment |
| POST | `/api/projects/{id}/start|stop|restart` | Lifecycle actions (synchronous agent calls) |
| GET | `/api/projects/{id}/logs?tail=200` | Real container logs |
| GET | `/api/projects/{id}/deployments` | Paginated history (build_logs omitted) |
| GET | `/api/projects/{id}/deployments/{deploymentId}` | Deployment detail incl. build_logs |
| POST | `/api/projects/{id}/source` | Multipart `source` ZIP upload (zip/local projects) |
| GET/POST | `/api/projects/{id}/environment` | List (secrets masked) / add variable |
| PATCH/DELETE | `/api/projects/{id}/environment/{variableId}` | Update (omit value to keep secret) / delete |

### Project files

Base: `/api/projects/{id}/files` (and identical `/api/game-servers/{id}/files` for game servers):

`GET /?path=` list · `GET /content?path=` read (JSON, editable flag) · `PUT /content {path, content}` save · `POST /upload` multipart `file`, `path` · `GET /download?path=` ZIP download · `POST /mkdir {path}` · `POST /delete {path}` · `POST /move {from,to}` · `POST /chmod {path, mode}` · `POST /unzip {archive, destination?}` · `POST /zip-upload` multipart `file` (.zip), `destination`.

### Deployments (global)

`GET /api/deployments?status=&project_id=&search=&page=`

### Project add-ons

`GET /api/addons` lists the installable add-ons: `ffmpeg`, `aria2`, `imagemagick`, `chromium` (headless Chrome-compatible browser) and `firefox` (headless). Each entry includes `name`, `summary`, `description`, `binaries`, `env_variables`, `approx_size_mb` and `recommended_memory_mb`.

Create or update a project with `addons: ["ffmpeg", "chromium"]`. Add-ons are normalized to catalog order, deduplicated and installed into the final stage of the generated Alpine/Debian runtime image on every deploy or rebuild. They are available for Node.js, Next.js, Python, Django, FastAPI, Flask, Laravel, PHP, Go, the Telegram/Discord bot presets and compatible custom runtime templates; `static`, `react`, `vue` and `dockerfile`/`docker_compose`/`image` projects reject non-empty `addons` with HTTP 422. See [addons.md](addons.md).

### Runtime templates

`GET /api/runtime-templates` · `POST /api/runtime-templates` · `GET|PATCH|DELETE /api/runtime-templates/{id}`

### Nodes

`GET /api/nodes?role=` · `POST /api/nodes` · `GET /api/nodes/{id}` · `PATCH /api/nodes/{id}` · `DELETE /api/nodes/{id}` · `POST /api/nodes/{id}/heartbeat` · `GET /api/nodes/{id}/containers`

### Infrastructure

`GET|POST /api/infrastructure/providers` · `PATCH|DELETE /api/infrastructure/providers/{id}` · `GET|POST /api/infrastructure/ssh-keys` · `DELETE /api/infrastructure/ssh-keys/{id}`

### Domains

`GET /api/domains?project_id=&status=&search=` · `POST /api/domains` · `GET /api/domains/{id}` (includes propagation + instructions) · `PATCH /api/domains/{id}` · `DELETE /api/domains/{id}` · `POST /api/domains/{id}/verify` · `POST /api/domains/{id}/ssl` (syncs Traefik certificates and returns current status/message)

### Cloudflare & DNS

`GET|POST /api/cloudflare/accounts` · `POST /api/cloudflare/accounts/{id}/verify` · `DELETE /api/cloudflare/accounts/{id}` · `GET /api/cloudflare/accounts/{id}/zones` · `GET /api/cloudflare/accounts/{id}/zones/{zone}/records` (syncs local mirror) · `POST /api/cloudflare/accounts/{id}/records` · `PATCH|DELETE /api/cloudflare/records/{record}`

### Databases

`GET|POST /api/databases` · `GET|PATCH|DELETE /api/databases/{id}` (DELETE body `{confirm_name, remove_volume?}`) · `POST /api/databases/{id}/start|stop|restart` · `GET /api/databases/{id}/logs` · `POST /api/databases/{id}/credentials` · `POST /api/databases/{id}/credentials/{credentialId}/reveal` · `DELETE /api/databases/{id}/credentials/{credentialId}` · `POST /api/databases/{id}/projects` `{project_id, env_prefix?}` · `DELETE /api/databases/{id}/projects/{projectId}`

### Game servers

`GET /api/game-templates` · `POST /api/game-templates` · `PATCH|DELETE /api/game-templates/{id}` · `GET|POST /api/game-servers` · `GET|PATCH|DELETE /api/game-servers/{id}` (DELETE body `{confirm_name, remove_volume?}`) · `POST /api/game-servers/{id}/start|stop|restart|kill` · `POST /api/game-servers/{id}/reinstall {wipe?}` · `POST /api/game-servers/{id}/command {command}` · `GET /api/game-servers/{id}/logs` · `POST /api/game-servers/{id}/sftp/reveal` · files endpoints as above.

### Modrinth (Minecraft plugins, mods & modpacks)

Base: `/api/game-servers/{id}/modrinth`. All endpoints are admin-only and proxy the public Modrinth API v2 (`https://api.modrinth.com/v2`); downloads come only from the allowlisted Modrinth CDN and are hash-verified before being uploaded into the server volume.

| Method | Path | Description |
|---|---|---|
| GET | `/context` | Detected server software (`loader`, `loader_label`), `kind` (`plugin`/`mod`), compatible Modrinth `loaders`, allowed `project_types`, `install_folder` (`plugins`/`mods`), `modpack` flag, detected `game_version` + `game_version_source` (`variable`/`logs`/`unknown`), recent release `game_versions`, `supported` + `reason` when the server type cannot load plugins/mods |
| GET | `/search?query=&project_type=plugin\|mod\|modpack&game_version=&index=relevance\|downloads\|follows\|newest\|updated&offset=&limit=` | Search Modrinth with server-side facets (project type, loader categories for the detected server software, Minecraft version). `game_version=any` disables the version facet; omit it to use the detected version. Returns trimmed `hits`, `total_hits`, `offset`, `limit`, `filters` |
| GET | `/projects/{projectIdOrSlug}?game_version=&project_type=` | Project details + versions filtered by the server's loaders and Minecraft version (`game_version=any` shows all versions). Returns `project`, `versions` (files + dependencies, no download URLs), `filters`, and `install` (`mode` `file`/`modpack`, `folder`, `allowed`, `compatible`, `reason`) |
| POST | `/install` | Body `{version_id}` or `{project_id}`, optional `game_version`, `include_dependencies` (default `true`). Downloads the primary file, verifies SHA-512/SHA-1, uploads to `plugins/<file>` or `mods/<file>`, resolves required Modrinth dependencies recursively, replaces the previous file on updates. Returns `{installed: [...], warnings: [...], removed: [...], folder, restart_required, message}`. Rejects versions whose loaders do not match the server |
| GET | `/installed?check_updates=1` | Lists files currently in the server's `plugins/` or `mods/` folder merged with Modrinth tracking rows; prunes stale rows; with `check_updates=1` adds `update_available` + `latest_version` for each tracked project |
| POST | `/uninstall` | Body `{path}` (`plugins/<file>` or `mods/<file>` only). Deletes the file from the volume and its tracking row. Path traversal is rejected |
| GET | `/modpacks` | Latest 10 modpack installations for the server (newest first) with `status`, `total_files`, `completed_files`, `current_step`, `summary`, `error`, truncated `log` |
| POST | `/modpacks` | Body `{version_id}` of a `.mrpack` version. Validates modpack loader + detected Minecraft version, creates a queued installation record and dispatches `InstallModpackJob` (queue worker required) → `202`. Progress is polled via `GET /modpacks` |

`game_version` accepts `any` or a version matching `[A-Za-z0-9][A-Za-z0-9._-]{0,31}` (for example `1.21.4`). Invalid project types for the detected server software return `422`.

### Containers

`GET /api/containers?page=&search=&status=&node_id=` (reconciles with online agents) · `GET /api/containers/{id}` · `POST /api/containers/{id}/action {action: start|stop|restart|kill}` · `GET /api/containers/{id}/logs` · `GET /api/containers/{id}/stats` · `DELETE /api/containers/{id}` (unmanaged containers only)

### Backups

`GET|POST /api/backups` · `GET|DELETE /api/backups/{id}` · `GET /api/backups/{id}/download` · `POST /api/backups/{id}/verify` · `POST /api/backups/{id}/restore`

### Terminal

`POST /api/terminal/tickets {project_id? , game_server_id?, mode: shell|console}` → `{ticket, session_id, expires_at, websocket_url}` · `GET /api/terminal/sessions`

WebSocket: connect to `${websocket_url}?ticket=...`; JSON frames:
- client → gateway: `{type:'input', data}`, `{type:'resize', cols, rows}`, `{type:'ping'}`
- gateway → client: `{type:'ready', mode, container}`, `{type:'output', data}`, `{type:'exit', code}`, `{type:'error', code, message}`, `{type:'pong'}`

### Settings

`GET /api/settings` · `PUT /api/settings` · `POST /api/settings/test-webhook`

### Webhook

`POST /api/webhooks/github/{projectId}` — no session; GitHub HMAC signature `X-Hub-Signature-256` with the project's webhook secret. Handles `ping`, `push` on the tracked branch when `auto_deploy` is enabled and deployment method is `github`. Queues a deployment and returns `202`; ignored events also return `202`.
