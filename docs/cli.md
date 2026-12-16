# cloudctl — Developer CLI

`cloudctl` lives in `apps/cli` (TypeScript, built with `tsc`). It talks to the Cloud Panel REST API using a personal API token created during login.

## Build & install

```bash
pnpm install
pnpm --filter cloudctl build
# optional: make it available globally
pnpm --filter cloudctl link --global      # or: npm link ./apps/cli
cloudctl --help
```

Without linking: `node apps/cli/dist/index.js <command>`. Build output is ignored by git.

## Login

```bash
cloudctl login https://panel.example.com
# Email: you@example.com
# Password: ********
# Two-factor code (or recovery code): 123456   (only if 2FA is enabled)
```

Or store an existing personal API token (create one in **Settings → API tokens**):

```bash
cloudctl login https://panel.example.com --token "1|xxxxxxxx..."
```

The CLI keeps only a personal API token in `~/.cloudctl/config.json` (mode 600; Windows ignores POSIX permissions — protect your home directory). Override config location with `CLOUDCTL_CONFIG`, or bypass the file with `CLOUDCTL_URL` and `CLOUDCTL_TOKEN`.

```bash
cloudctl whoami
cloudctl logout
```

## Deploy a local folder

```bash
cd ~/code/myapp
cloudctl deploy                       # uses folder name to find (or create) a project
cloudctl deploy --project myapp       # explicit project name, slug or id
cloudctl deploy --project myapp --dir ./dist
cloudctl deploy --project myapp --include-env   # explicitly upload .env files
cloudctl deploy --project myapp --detach        # queue and return immediately
cloudctl deploy --project myapp --addons ffmpeg,chromium   # install image add-ons (empty: --addons "")
```

`--addons` accepts a comma-separated list of `ffmpeg`, `aria2`, `imagemagick`, `chromium` and `firefox`. Add-ons are saved on the project before deploying and are baked into the generated runtime image; they are available for bot and server runtimes (not static/React/Vue sites, Dockerfile/Compose projects or prebuilt images).

What happens:

1. The folder is packaged into a ZIP in memory (streamed with `archiver`).
2. Ignore rules are applied (gitignore-like):
   - Default excludes: `.git`, `.gitignore`, `node_modules`, `vendor`, `.env`, `.env.*` (except `.env.example`), `dist`, `build`, `.next`, `.nuxt`, `__pycache__`, `*.pyc`, `.venv`, `venv`, `coverage`, `.turbo`, `.cache`, `*.log`, `tmp`, `.DS_Store`, `Thumbs.db`.
   - `.env*` is excluded **unless** `--include-env` is passed. Do not upload local secrets casually.
   - Custom rules: add `.cloudctlignore` in the project root, one pattern per line (gitignore style, `!` negation supported, trailing `/` for directories). Negations apply after defaults, so you can explicitly re-include something.
   - Symlinks are skipped for safety.
3. The ZIP is uploaded to `POST /api/projects/{id}/source`.
4. A deployment is queued (`POST /api/projects/{id}/deploy`) and the CLI streams build steps + logs every 2 seconds until `success`/`failed`/`cancelled`.
5. Exit code is `0` on a live deployment, `1` on failure (logs are still printed).

If no project matches and `--project` is omitted, `cloudctl` creates a `local` project using a simple client-side runtime guess from the folder (Next/React/Vue/Node, Laravel/PHP, Go, Django, FastAPI, static) with a matching default port and health path. Telegram and Discord bots are detected as their bot presets with no HTTP health check and lightweight default limits. For precise control (custom start command, resources, env, domains), create/configure the project in the dashboard first.

## Other commands

```bash
cloudctl status [project]                  # table of projects, or details for one
cloudctl logs [project] [--follow]         # container logs (follow polls every ~2.5s)
cloudctl restart|stop|start [project]      # lifecycle actions

cloudctl domain list
cloudctl domain add app.example.com --project myapp --target 203.0.113.10
cloudctl domain add '*.example.com' --project myapp --dns-mode cloudflare \
  --account <cloudflare-account-uuid> --zone <zone-id> --target 203.0.113.10
cloudctl domain verify app.example.com

cloudctl env list --project myapp
cloudctl env set APP_ENV=production --project myapp
cloudctl env set STRIPE_SECRET=sk_live_xxx --project myapp --secret
cloudctl env unset OLD_KEY --project myapp
```

Environment changes are stored immediately but take effect on the next deployment.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Success |
| 1 | API/operation/deployment error |
| 2 | Unknown command |

## Security notes

- The CLI never stores your password. Interactive login exchanges credentials (+ optional 2FA) for a browser session only long enough to mint a personal API token, then discards the session.
- The local config contains a bearer token with your admin privileges — keep it private, use expiring tokens for temporary automations, revoke tokens in **Settings → API tokens**.
- Uploads are permission-checked on the API; ZIP archives are validated against ZIP-slip and symlink entries before extraction.
