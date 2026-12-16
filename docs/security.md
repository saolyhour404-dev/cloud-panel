# Security Model

Cloud Panel is private and self-hosted, but designed to production security standards.

## Authentication & access

- **No public registration.** Only accounts created by the admin seeder or `php artisan cloud:user` can sign in, and every route uses the `admin` middleware in addition to `auth:sanctum`.
- **Sessions:** Sanctum SPA cookie authentication through same-origin `/backend` rewrites. Cookies are HttpOnly, encrypted with `APP_KEY`, `SameSite=Lax`; set `SESSION_SECURE_COOKIE=true` in production HTTPS. Stateful domains are an explicit allow-list (`SANCTUM_STATEFUL_DOMAINS`).
- **CSRF:** Sanctum stateful middleware enforces `X-XSRF-TOKEN` for all mutating browser requests; the dashboard refreshes `/sanctum/csrf-cookie` and retries once on HTTP 419.
- **Login rate limiting:** 5 failed attempts per minute per email+IP, 2FA challenge throttled separately (8/min per IP). Login failures use a generic message and do not reveal whether an email exists.
- **2FA:** TOTP (SHA1, 6 digits, 30 s, ±1 step window) with a pending setup secret, QR provisioning URI, eight single-use recovery codes (encrypted), enable confirmation, and disable requiring both password and a valid code. Secrets are encrypted and hidden.
- **Password policy:** minimum 12 characters, mixed case, letters, numbers, symbols. Changing the password revokes other sessions (database session rows) and other personal access tokens.
- **Password reset:** server-side CLI only (`php artisan cloud:user <email> --reset`), revoking all API tokens. No public forgot-password endpoint exists by design.
- **Personal API tokens:** Sanctum tokens, SHA-256 hashed at rest, optional expiry, abilities recorded (asterisk/read/deploy/manage), shown once, revocable. CLI login exchanges a browser session for a token and stores it in `~/.cloudctl/config.json` (mode 600).
- **OAuth:** intentionally not enabled (no second login path to protect). Put the panel behind WireGuard/Tailscale/Cloudflare Access for defence in depth.

## Secrets at rest

Laravel encrypted casts (`APP_KEY`) are used for: user 2FA secret/recovery codes; node agent tokens; project `source_token`, `registry_password`, `webhook_secret`; environment variable values; Cloudflare API tokens; SSH private keys; infrastructure provider credentials; database root and user passwords; game server and project SFTP passwords and environment; domain Basic Auth users and custom SSL cert/key; notification settings (webhook URL/secret, Telegram bot token, Discord webhook URL) are encrypted at rest; `ssl` none. Secret settings are never returned publicly and configuration backup exports strip them.

API resources hide secret fields; overview/detail responses mask secret env values; build logs never intentionally include env values, tokens or passwords. Activity logs never receive secret values. Cloudflare tokens are returned only as last four characters. Agent tokens are never logged in errors (agent errors include HTTP messages, not headers).

Configuration backup export strips secret values, tokens, env values, webhook secrets and URL.

## Agent trust boundary

- The API authenticates every request to an agent with HMAC-SHA256 over timestamp, method, path+query and SHA-256 of raw body (`AgentSigner.php` ↔ `auth.ts`, tested on both sides).
- ±5 minute timestamp window limits replay; constant-time comparison; minimum token length enforced (24 chars, 32+ recommended).
- Raw upload bodies are streamed to temporary files while hashing so the signature covers every byte; upload size limits enforced; temporary files are removed.
- WebSocket upgrade requests are signed the same way; browser clients never learn agent URLs/tokens.
- Agents expose only `/livez` unauthenticated. Keep agents off the public internet; use private networking / VPN / TLS. The installer binds port 9090 on the host, so firewall it to your panel IP or overlay network.
- The agent runs with Docker socket access by necessity; it runs only the operations exposed by its API, validates all inputs with Zod (container names, image refs, ports, limits, volume names, paths, commands), and never accepts shell strings from the browser.

## Container & network isolation

- Workloads are never privileged (`Privileged: false`), drop **all** Linux capabilities and add only: `CHOWN`, `DAC_OVERRIDE`, `FSETID`, `FOWNER`, `KILL`, `SETGID`, `SETUID`, `SETPCAP`, `NET_BIND_SERVICE`, `SYS_CHROOT`.
- `SecurityOpt: no-new-privileges:true`; no host bind mounts are accepted by the agent's run schema; named volumes only.
- CPU (`NanoCpus`) and memory (`Memory` + `MemorySwap` equal, no swap) are hard cgroup limits. Storage limits are tracked via labels/alerts (see README limits).
- json-file log rotation (`max-size=10m`, `max-file=3`).
- User-defined `cloud-panel` bridge network provides DNS isolation; database ports are not published unless explicitly enabled.
- The Docker socket is mounted only into the agent (and Traefik, read-only, for its Docker provider). It is never available to workloads, dashboard, API or browser.
- Helper containers for file/backup operations are ephemeral, non-privileged, capability-restricted, networkless unless zip/unzip needs package installation, mount only the intended named volume and a dedicated staging volume, and are force-removed in `finally`.
- The host-firewall helper used to open/close published game ports is ephemeral and tightly scoped: host networking, host root mounted at `/host`, only `NET_ADMIN`, `NET_RAW`, `SYS_CHROOT`, `DAC_OVERRIDE`, `CHOWN` and `FOWNER` capabilities, a fixed script with validated ports that runs the host's own UFW/firewalld, and force-removal immediately after the command finishes. Set `AGENT_FIREWALL_ENABLED=false` to disable it.
- File access is confined to one workload's named Docker volume. Paths are normalized: no `..`, no absolute host paths, no NUL, reserved internal prefix blocked, names validated, `chmod` octal validated, symlinks in uploaded archives rejected, ZIP extraction rejects traversal entries and enforces entry/total-size limits. Command arguments are passed as positional parameters, never interpolated into shell strings. Host paths are never accepted from the browser.

## Command execution & SSRF

- The API only runs host-level processes via argument arrays (`git`, `tar`) with timeouts; Git clone never uses a shell and strips tokens from logs. All user commands (start, build, game console) run inside isolated containers only.
- Git URLs must be http/https without embedded credentials, resolve exclusively to public IPs, and reject loopback, link-local, private and reserved ranges (`SsrfGuard`). Tokens are supplied via an askpass helper environment variable, not argv.
- Alert webhook URLs and Cloudflare API base are validated; webhooks to private/loopback hosts are rejected. DNS management calls only `CLOUDFLARE_API_BASE`.
- The agent's `/v1/containers/{name}/exec` is internal (signed API only) and used server-side for database SQL/backup operations and RCON player queries. The browser cannot pass arbitrary commands to it.

## Terminal & file audit

- Tickets: random 72-char value, stored as SHA-256 hash, 60 s TTL, single-use atomic consume. Bound to a specific container/mode/node/user.
- Gateway: idle timeout 15 min, max 4 h, 128 KB message limit, JSON control frames only. Browser→gateway→agent frames; agent terminates Docker exec/attach on close.
- Every terminal open/end and every file mutation/download, secret reveal, backup operation, deployment, domain change, node change, or auth event is written to `activity_logs` with user, IP, user agent and safe properties.

## Audit log

`activity_logs` records auth events, project lifecycle, deployments, env changes, domain/DNS/Cloudflare changes, database/game actions, credential reveals, backup/restore, file operations, terminal sessions, node changes, settings changes and alerts. Secret values are never included.

## Hardening checklist for production

1. Strong unique `APP_KEY`, `AGENT_TOKEN`, `DB_PASSWORD`, admin password; rotate on suspicion (`PHP artisan cloud:user --reset` revokes tokens).
2. Enable TOTP 2FA.
3. `APP_ENV=production`, `APP_DEBUG=false`, `SESSION_SECURE_COOKIE=true`, HTTPS only.
4. Restrict ports to 22/80/443 + required game/SFTP ports; keep 9090, 5432, 3306, 6379, 8000, 8081, 3000 internal.
5. Put the panel behind VPN/Tailscale or an access gateway; keep agents on private networks.
6. Use scoped Cloudflare tokens; never Global API Keys.
7. Back up `APP_KEY`, panel DB and backup storage off-site; test restores.
8. Keep Docker Engine, host OS, Composer and pnpm dependencies updated; run `composer audit` and `pnpm audit` periodically.

## Reporting

This is a personal project. If you fork/expose it, review `docs/security.md` and run an independent audit before exposing it to untrusted networks.
