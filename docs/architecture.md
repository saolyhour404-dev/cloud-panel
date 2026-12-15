# Architecture & Data Flow

## Components and responsibilities

| Layer | Code | Owns | Never does |
|---|---|---|---|
| Dashboard | `apps/dashboard` | Rendering, client state (TanStack Query), forms/validation, xterm.js surfaces | Talk to Docker, hold agent/Cloudflare/provider tokens, run infrastructure commands |
| REST API | `apps/api` controllers | Auth, validation, authorization (admin-only), business rules, encrypted persistence, pagination, audit logging | Execute host commands, expose Docker socket, store plaintext secrets |
| Orchestration services | `apps/api/app/Services` | Deployment workflow, runtime rendering, Traefik labels, Cloudflare DNS, database/game provisioning, backups, monitoring, certificates | Contain HTTP concerns |
| Queues & scheduler | `apps/api/app/Jobs`, `routes/console.php` | Long-running work (deploys, rollbacks, provisioning, backups, restores, routing sync, polling/cert sync/pruning) | Return success before work completes |
| WebSocket gateway | `apps/api/app/Console/Commands/WsGatewayCommand.php` | Ticket consumption, browser↔agent frame proxy, session timers, audit | Expose agent tokens |
| Node agent | `apps/agent` | Docker Engine operations, container hardening, volume file/backup helpers, host metrics, terminal streams | Make business decisions; only obey signed API requests |
| Shared packages | `packages/types`, `packages/shared` | API contracts, formatting/status helpers | Contain secrets or runtime logic |
| CLI | `apps/cli` | Local packaging/ignore rules, token storage, API calls | Bypass API authorization |

## Deployment pipeline

Triggered by `POST /api/projects/{id}/deploy`, `rebuild`, `rollback`, GitHub webhook, or `cloudctl deploy`. `DeploymentService::queue()` acquires a short per-project cache lock, rejects concurrent live deployments (HTTP 409), selects a healthy node (explicit node must be online, non-maintenance, fresh heartbeat; otherwise least-loaded healthy node with `web` or `general` role and fresh heartbeat), creates `project_deployments` (number increments per project) + `deployment_jobs`, sets project `deploying`, and dispatches `DeployProjectJob`.

`DeployProjectJob` calls `DeploymentService::executeJob()`:

1. **Validate** node online, agent `/health` OK (Docker reachable), else fail before touching anything.
2. **Fetch source** (`SourceManager`): Git clone (`git clone --depth 1 --single-branch --branch …` with `GIT_TERMINAL_PROMPT=0`, optional token passed via an askpass helper in environment, never argv; URL checked by `SsrfGuard`), or ZIP/local archive extraction (ZIP-slip/symlink rejection, size limits, single-top-folder unwrap). Dockerfile/Compose use Git source; prebuilt image skips source.
3. **Detect framework** (`RuntimeService::detect`): composer/artisan → Laravel/PHP; package.json next/react/node + package manager; go.mod; manage.py; requirements/pyproject (Django/FastAPI/Flask/Python); index.html → static. Explicit `runtime` wins; `auto` uses detection.
4. **Render runtime template** into the workspace: Dockerfile with version/port/build placeholders plus support files (Nginx config, PHP/Laravel start script) — all from the editable `runtime_templates` row.
5. **Archive build context** (`TarService`, `tar -czf` excluding `.git`, `node_modules`, `.next/cache`) and **build** via signed raw upload to agent `POST /v1/builds`. The agent builds with Docker BuildKit/build API using the uploaded Dockerfile, labels, optional build args and `nocache`, returning streamed logs. Build context is removed afterwards.
6. **Resolve start command** (project override → build config → runtime default; `{{PORT}}` replaced; single-line validation). For prebuilt images the registry password comes from an encrypted column.
7. **Create & start container** (`POST /v1/containers/run`):
   - name `cp-<slug>-<deploymentIdHash>`;
   - env: linked database defaults → runtime defaults (`PORT`, `NODE_ENV`, Laravel migration/queue/scheduler flags) → explicit project env (wins);
   - labels: Traefik labels for all non-disabled domains + ownership/deployment labels;
   - ports exposed internally, Traefik network + alias; named volume `cp-proj-<slug>` at `/data`;
   - CPU/memory cgroup limits, restart `unless-stopped`, log rotation, health check (`curl`/`wget` against `http://127.0.0.1:<port><health_path>` when a health path is configured), safe capabilities, `no-new-privileges`, non-privileged, no host binds.
8. **Wait for health**: poll `GET /v1/containers/{name}/status` until Docker health is `healthy` (or running with no health check) within `health_check_grace_seconds`; exit/unhealthy/timeout fails with logs attached.
9. **Cut over:** mark deployment `success`, set project `active_deployment_id`, container record, status `running`; then remove the previous container. During the health window the previous container keeps serving.
10. **Failure path:** new container (if created) is force-removed; deployment marked `failed` with error + logs; previous active deployment/project stays live (`status=running`); `deployment_failed` alert + audit log. The working production container is never removed on failure.
11. **Rollback:** validates target is successful with an `image_tag`, creates a new deployment linked via `rollback_of_id`, skips source/build, runs the old image with current env/limits/labels and the target's stored start command/detected metadata, then performs the same health-gated cutover.
12. **Routing sync:** domain changes queue `sync_routing`; a replacement container gets new labels, waits healthy, then old container is removed.

Docker Compose deployments tar the source, render an override (primary service on the `cloud-panel` network, Traefik labels, env, `mem_limit`, `cpus`, restart policy), `POST /v1/compose/up` (agent extracts to its state dir and runs `docker compose -p cp-<slug> -f <file> -f override up -d --build --remove-orphans`), then health-gate on the selected container. Compose recreates containers itself, so it is not zero-downtime and has no image-tag rollback.

## Database provisioning flow

`ProvisionDatabaseJob` → `DatabaseService::provision()`:

- validates engine/version against the whitelist, node healthy with database/general role;
- removes any same-name container (recreate) preserving named volume;
- runs the official image (`postgres:<v>-alpine`, `mysql:<v>`, `mariadb:<v>`, `redis:<v>-alpine`) with generated root password, health check, resources, volume, private network, optional host port only if explicitly exposed;
- waits for Docker `healthy` (up to 200 s);
- bootstraps the default `app` credential:
  - PostgreSQL: `psql` via agent exec with stdin SQL (DO block for role, `\gexec` for CREATE DATABASE, ownership/grants);
  - MySQL/MariaDB: `mysql -uroot` with `MYSQL_PWD` env + stdin SQL (database, user, `ALTER USER`, grants, flush);
  - Redis: default credential reuses root password; auth check with `redis-cli ping` using `REDISCLI_AUTH`;
- stores credentials encrypted (`database_credentials.password`).
- Extra users create real roles/users/ACL users with `readonly`/`readwrite`/`admin` privileges. Deleting a user drops it (non-default only).
- Limit/exposure changes recreate the container (same volume) via the same job. Delete removes container, then volume (backups kept).

## Game provisioning flow

`ProvisionGameServerJob` → `GameServerService::provision()`:

- validates node, template, image, ports (checked in controller + Docker enforcement);
- runs game container: env from template defaults + overrides + `SERVER_PORT`/`PORT`, published game + additional ports, volume at template working dir, TTY/stdin for console, resources, safe caps, Traefik disabled labels;
- optionally runs SFTP sidecar (`atmoz/sftp:alpine`, args `user:pass:1000:1000`, volume at `/home/<user>`, host SFTP port → 22);
- waits until running/stable and SFTP up, records container, or cleans up + error/alert.

## Data model (main tables)

```
users (is_admin, 2FA encrypted) ── personal_access_tokens / sessions / activity_logs
nodes (uuid, encrypted agent_token, status, roles, labels, metrics, heartbeat)
  ├─ node_agents (token_hash, version, last_seen)     ├─ ssh_credentials (encrypted key)
  ├─ projects                                         ├─ game_servers
  └─ database_instances                               └─ containers
projects
  ├─ environment_variables (encrypted value)
  ├─ project_deployments (status, step, progress, build_logs, image_tag, container_name, meta, rollback_of_id)
  ├─ deployment_jobs (type, status, payload, error)   [deploy, rollback, sync_routing]
  ├─ domains (host, target_port, TLS/redirect/path/headers, DNS mode, Cloudflare zone, status, verification_token)
  │    ├─ dns_records (local mirror + idempotent sync of Cloudflare records)
  │    └─ ssl_certificates (issuer, status, issued/expires, renewal, covered domains)
  ├─ backups (type, status, disk, filename, size, checksum, verified_at, restored_at, meta)
  └─ project_database_connections (pivot with env_prefix and default credential)
database_instances ── database_credentials (encrypted password) ── backups
game_servers ── game_templates, backups
runtime_templates, game_templates (editable/seeded)
cloudflare_accounts (encrypted token, last four, status)
infrastructure_providers (encrypted credentials), settings
monitoring_metrics (node/project/game/database, metric, value, unit, recorded_at)
alerts (deduped open alerts, severity, alertable morph, resolved_at)
terminal_sessions (ticket_hash unique, mode, status, timers metadata)
```

All UUID models use Laravel `HasUuids`; secrets use encrypted casts; models hide secret attributes from array serialization. See `apps/api/database/migrations/2026_01_01_000003_create_cloud_infrastructure_tables.php`.

## Polling, scheduler, and queues

`routes/console.php` schedules:

| Command | Cadence | Work |
|---|---|---|
| `cloud:poll` | every minute | heartbeat + metrics + container reconcile for every node, mark stale nodes offline, refresh application health/stats, DB health/stats, game status/players |
| `cloud:sync-certificates` | every 10 minutes | read Traefik ACME metadata from online agents, reconcile certificates and alerts |
| `cloud:backups:run` | every 5 minutes | dispatch due scheduled backups |
| `cloud:prune` | daily 03:30 | prune old metrics, expired backups, stale workspaces |

Queue jobs: `DeployProjectJob`, `ProvisionDatabaseJob`, `ProvisionGameServerJob`, `RunBackupJob`, `RestoreBackupJob`, `PollNodeJob`. Deploy/provision/backup jobs have `tries=1`, long timeouts, and a `failed()` hook that marks records failed without touching working containers.

## Agent protocol summary

All `/v1/*`, `/health` and `/metrics` calls require:

```
X-Agent-Timestamp: <unix seconds>
X-Agent-Signature: hex(HMAC_SHA256(token, timestamp + "\n" + METHOD + "\n" + pathWithQuery + "\n" + sha256hex(rawBody)))
```

Bodies over ~256 KB (build contexts, backups, compose sources, archive imports) are sent as raw `application/octet-stream` so the digest covers exact bytes; uploads stream to disk while hashing. WebSocket upgrades sign the GET path/query with an empty body. `/livez` is the only unauthenticated endpoint (minimal status for container health checks).

Key agent endpoints: containers (list/run/status/logs/stats/start/stop/restart/kill/remove/exec/stdin), images (pull/remove), builds (`POST /v1/builds` raw tar), compose up/down, Traefik certificate metadata, volumes (remove; files list/content/write/mkdir/delete/move/chmod/unzip/zip-upload/download; backup export/import), terminal WebSocket.
