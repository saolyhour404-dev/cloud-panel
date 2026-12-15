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
| POST | `/api/projects` | Create (JSON, or multipart with `source` ZIP for `zip`/`local`) |
| GET | `/api/projects/{id}` | Detail incl. domains, env (masked), databases, stats, webhook_url |
| PATCH | `/api/projects/{id}` | Update config/resources/source/build_config |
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
