# Development Guide

## Prerequisites

- Node.js 22+ and pnpm (workspace root `pnpm-workspace.yaml` covers `apps/dashboard`, `apps/agent`, `apps/cli`, `packages/*`)
- PHP 8.2+ (8.4 recommended for production image), Composer 2
- Docker Engine / Docker Desktop for real deployments
- Git, tar, zip extensions for PHP

## Install

```bash
composer install --working-dir=apps/api
pnpm install
```

Copy `apps/api/.env.example` to `apps/api/.env` (or copy the generated `.env` from a fresh Laravel install). For local development the API can run on SQLite:

```env
APP_NAME="Cloud Panel"
APP_ENV=local
APP_DEBUG=true
APP_URL=http://localhost:8000
APP_KEY=base64:...
DB_CONNECTION=sqlite
SESSION_DRIVER=database
QUEUE_CONNECTION=database
CACHE_STORE=database
SANCTUM_STATEFUL_DOMAINS=localhost:3000,localhost:8000,127.0.0.1:3000,127.0.0.1:8000
FRONTEND_URL=http://localhost:3000
CORS_ALLOWED_ORIGINS=http://localhost:3000
SESSION_DOMAIN=null
PANEL_URL=http://localhost:3000
WS_PUBLIC_URL=ws://localhost:8081
BACKUP_DISK=local
```

Then:

```bash
cd apps/api
php artisan migrate:fresh --seed
php artisan cloud:user admin@example.com --reset --password='CloudPanel!2026Secure'
```

The seeder creates runtime templates and game templates and an admin from `ADMIN_EMAIL`/`ADMIN_PASSWORD` (or prints a generated password once).

## Run services (separate terminals)

```bash
# API
cd apps/api && php artisan serve --host=127.0.0.1 --port=8000
# Queue worker (deployments, provisioning, backups)
cd apps/api && php artisan queue:work --sleep=1 --tries=1 --timeout=3600
# WebSocket gateway
cd apps/api && php artisan panel:ws-gateway --port=8081
# Scheduler (polling, cert sync, backup schedules, prune)
cd apps/api && php artisan schedule:work
```

### Agent

```bash
pnpm --filter @cloud-panel/agent build
cd apps/agent
export AGENT_TOKEN="local-dev-agent-token-0123456789abcdef"   # >= 24 chars
export AGENT_STATE_DIR="$PWD/../../data/agent"
export AGENT_HELPER_IMAGE="alpine:3.20"                        # or cloud-panel-agent:latest
export AGENT_TRAEFIK_CONTAINER="cp-traefik"
# Linux/macOS: default /var/run/docker.sock works
# Windows: Docker Desktop named pipe
export DOCKER_SOCKET="//./pipe/docker_engine"   # PowerShell: $env:DOCKER_SOCKET="//./pipe/docker_engine"
node dist/index.js
```

Add a node in the UI with agent URL `http://127.0.0.1:9090` (Windows/macOS/Linux local dev) and the same token. In local dev there is no bundled Traefik by default; for routing/SSL testing run Traefik from the Compose stack or add a Traefik container on the `cloud-panel` network. Without `schedule:work`, click **Poll agent** on the node before deploying (deployments require a fresh heartbeat < 180 s).

### Dashboard

```bash
cd apps/dashboard
# API_INTERNAL_URL defaults to http://127.0.0.1:8000 and is used by the /backend rewrite
pnpm dev            # http://localhost:3000
# production check:
pnpm build && node node_modules/next/dist/bin/next start -p 3000
```

Next.js rewrites `/backend/:path*` → `${API_INTERNAL_URL}/:path*`, so the browser only talks to one origin. Cookies are host-based (ports ignored), so `localhost:3000` and `localhost:8000` share the session cookie; always use `localhost` (not a mix of `127.0.0.1` and `localhost`) during local testing.

### CLI

```bash
pnpm --filter cloudctl build
node apps/cli/dist/index.js login http://localhost:8000
node apps/cli/dist/index.js deploy --project "My App" --dir ./my-app
```

## Project structure conventions

- **API controllers** (`app/Http/Controllers/Api`) validate HTTP input and delegate to services. Business logic lives in `app/Services`.
- **User-facing operation errors** throw `App\Exceptions\OperationException` → HTTP 422 JSON `{message, code}`. Agent errors throw `AgentException` → HTTP 502/422/413 with `logs`. Validation errors use Laravel `ValidationException` (422 with `errors`).
- **Secrets**: encrypted casts + `$hidden`. Never log secret values; add safe metadata to activity logs only.
- **Long-running work** always runs in queued jobs. API endpoints return `202` with the created record; clients poll (deployments, provisioning, backups) — never fake completion.
- **Agent protocol changes**: update both `apps/api/app/Services/Agent/AgentSigner.php` / `AgentClient.php` and `apps/agent/src/auth.ts` / `server.ts`; add tests on both sides.
- **Frontend**: pages under `src/app/(panel)/…` use `AppShell` from the `(panel)` layout; primitives live in `src/components/ui`, reusable product components in `src/components/`; data access only through `src/lib/api.ts`.
- **Shared contracts** in `packages/types` and helpers in `packages/shared` are imported by the dashboard via workspace links (transpiled by Next).

## Tests & checks

```bash
# Laravel: 24 tests (in-memory SQLite)
cd apps/api && php artisan test

# Agent: 9 vitest tests
pnpm --filter @cloud-panel/agent test
pnpm --filter @cloud-panel/agent typecheck

# CLI build/typecheck
pnpm --filter cloudctl build

# Dashboard typecheck + production build
pnpm --filter dashboard exec tsc --noEmit
pnpm --filter dashboard build
```

PHP 8.5 emits deprecation notices for `PDO::MYSQL_ATTR_SSL_CA` from the framework/Doctrine; tests still pass (shown as “deprecated” in output). Use PHP 8.4 in production (`infrastructure/docker/api.Dockerfile`).

Optional browser smoke test (requires Playwright + Chrome + running API/dashboard with seeded data): `node scripts/ui-smoke.cjs` logs in and screenshots every page into `data/screens/`.

Real runtime/version matrix test (requires the running local stack, an online local agent, and a personal API token):

```bash
# default versions + static (11 real Docker builds/deploys/health checks)
CP_TOKEN=<personal-api-token> RT_GROUPS=core node scripts/runtime-matrix.mjs
# every selectable version of Node, Next, React, PHP, Laravel, Python, Django, FastAPI, Flask and Go
CP_TOKEN=<personal-api-token> RT_GROUPS=all node scripts/runtime-matrix.mjs
# or a subset
CP_TOKEN=<personal-api-token> RT_GROUPS=python,go node scripts/runtime-matrix.mjs
```

Each case creates a throwaway ZIP project through the API, triggers a real deployment, waits for Docker health verification, stores logs under `data/runtime-matrix-logs/`, then removes the project, container and volume. Results are written to `data/runtime-matrix-results.json`. The latest full matrix run passed all **57/57** combinations (static + every selectable Node, Next.js, React, PHP, Laravel, Python, Django, FastAPI, Flask and Go version).

## Adding a runtime template

1. Settings → Templates → Runtime templates → **New runtime template** (or insert into `runtime_templates`).
2. Provide `slug` (e.g. `rust`), Dockerfile with placeholders (`{{PORT}}`, `{{BUILD_STEPS}}`, etc.), default commands/port/versions.
3. Create a project choosing **Auto-detect**? For a custom slug select it explicitly via the API (`runtime: "rust"`) or extend the dashboard runtime picker (it lists any row from `GET /api/runtime-templates`). `RuntimeService::availableRuntimes()` accepts any stored template slug.
4. Deploy: `RuntimeService::render` renders the Dockerfile, writes `.cloud-panel/Dockerfile`, and the pipeline proceeds normally.

## Adding a game template

Settings → Templates → Game templates → **New game template**; no code changes required. For extra health/player parsing logic, extend `GameServerService::refreshPlayers`.

## Database schema changes

Add a new Laravel migration under `apps/api/database/migrations` (do not edit applied production migrations unless you also provide an upgrade path). Update models, controllers, `packages/types`, dashboard forms if fields are exposed, and tests.

## Building production images

```bash
docker build -f infrastructure/docker/api.Dockerfile -t cloud-panel-api:latest .
docker build -f infrastructure/docker/dashboard.Dockerfile -t cloud-panel-dashboard:latest .
docker build -t cloud-panel-agent:latest apps/agent
docker compose up -d --build
```

The API Dockerfile installs PHP extensions (pdo_pgsql, pdo_mysql, bcmath, intl, zip, opcache, pcntl), Nginx, Composer, git/tar/zip and runs migrations/seed/local-node bootstrap via `infrastructure/docker/api-entrypoint.sh`. The dashboard Dockerfile builds Next in the monorepo and runs `next start`.

## Cleanup of test resources

Local integration tests may leave containers, images, volumes and database rows. Clean up from the dashboard or:

```bash
docker ps -a --filter "name=cp-" --format "{{.Names}}"
docker rm -f <names>
docker volume ls --filter "name=cp-"
docker volume rm <names>
# remove test rows via dashboard or:
cd apps/api && php artisan migrate:fresh --seed
```
