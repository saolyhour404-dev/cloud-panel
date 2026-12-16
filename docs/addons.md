# Project Add-ons (FFmpeg, aria2, ImageMagick, Headless Browsers)

Cloud Panel can install common system packages into **bot hosting** and **web app hosting** runtime images without editing a Dockerfile. Pick add-ons in **Create project → Step 2 → Add-ons**, or later in the project's **Settings → Add-ons & system packages** tab. The API and CLI expose the same feature.

## Available add-ons

| ID | Name | Alpine packages | Debian packages | Runtime hints |
|---|---|---|---|---|
| `ffmpeg` | FFmpeg | `ffmpeg` | `ffmpeg` | `ffmpeg`, `ffprobe` on `PATH` |
| `aria2` | aria2 | `aria2` | `aria2` | `aria2c` on `PATH` |
| `imagemagick` | ImageMagick | `imagemagick` | `imagemagick` | `magick`, `convert` on `PATH` |
| `chromium` | Chromium (headless Chrome) | `chromium nss freetype harfbuzz ca-certificates font-dejavu` | `chromium fonts-liberation ca-certificates` | `CHROME_BIN`, `CHROMIUM_BIN`, `PUPPETEER_EXECUTABLE_PATH`, `PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true`; `chromium`, `chromium-browser`, `chrome`, `google-chrome` aliases in `/usr/local/bin` |
| `firefox` | Firefox (headless) | `firefox font-dejavu ca-certificates` | `firefox-esr fonts-liberation ca-certificates` | `FIREFOX_BIN`, `MOZ_HEADLESS=1`; `firefox` and `firefox-esr` aliases in `/usr/local/bin` |

Approximate image growth: FFmpeg ~120 MB, aria2 ~8 MB, ImageMagick ~45 MB, Chromium ~420 MB, Firefox ~350 MB. Actual sizes depend on the base image and package mirrors. Headless browsers are best used with at least **1 GB RAM**; Chromium/Firefox add-ons also make the first build noticeably slower, but Docker caches the layers afterwards.

## How it works

- Add-ons are stored per project as `addons: string[]` (normalized to catalog order, duplicates removed).
- When a deployment renders a generated runtime Dockerfile, the API inserts the package install commands and environment hints into the **final runtime stage** (after the last `FROM` instruction), so build-only stages stay small and add-ons are available to the running app/bot.
- Alpine-based images (`node:*-alpine`, `php:*-fpm-alpine`, `alpine:*`, custom `*-alpine`) use `apk add --no-cache`.
- Debian/Ubuntu-based images (`python:*-slim`, custom Debian/Ubuntu images) use `apt-get install -y --no-install-recommends` and clean `/var/lib/apt/lists`.
- Add-ons are baked into the image at build time: changing the selection saves immediately, then takes effect on the next **Redeploy** or **Rebuild**. Nothing is installed at container start, so runtime restarts are fast and reproducible.
- Changing add-ons does not modify your source code or require rebuilding the base image.

## Supported runtimes

Works with generated runtime Dockerfiles:

- Node.js, Next.js
- Python, Django, FastAPI, Flask
- Laravel, PHP
- Go
- Telegram bot (Node.js), Discord bot (Node.js), Telegram bot (Python), Discord bot (Python)
- Custom runtime templates whose `config.base_runtime` resolves to one of the above and whose final image is Alpine, Debian or Ubuntu based

Not available for:

- `static`, `react`, `vue` (prebuilt files served by Nginx; there is no app runtime to execute tools)
- `dockerfile`, `docker_compose`, `image` (you control the image; install packages directly in your Dockerfile/Compose/image)

The API returns HTTP `422` (`addons` validation error) if add-ons are requested for an unsupported project/runtime combination. Remove add-ons before switching an existing project to an unsupported runtime.

## Dashboard, API and CLI

- **Dashboard:** Step 2 of **Create project** has an Add-ons card with the five selectable tools. The project **Settings** tab has the same picker for existing projects; the overview shows the selected add-ons.
- **API:** `GET /api/addons` returns the catalog. Send `"addons": ["ffmpeg", "chromium"]` when creating a project (`POST /api/projects`) or updating it (`PATCH /api/projects/{id}`). The project resource always includes `addons`.
- **CLI:**

  ```bash
  cloudctl deploy --project my-bot --addons ffmpeg,chromium
  cloudctl deploy --project my-bot --addons ""     # clear add-ons
  ```

  Add-ons are validated and saved on the project before the deployment is queued.

## Using the tools in your project

### Headless Chromium (Puppeteer / whatsapp-web.js)

The Chromium add-on installs a wrapper at `/usr/local/bin/cloud-panel-chrome` that launches the system browser with `--no-sandbox --disable-dev-shm-usage "$@"`. Containers run with all Linux capabilities dropped, so Chromium's own sandbox cannot be used; the wrapper supplies the Docker-safe flags automatically.

Puppeteer automatically reads `PUPPETEER_EXECUTABLE_PATH`:

```js
const puppeteer = require('puppeteer');

const browser = await puppeteer.launch({ headless: true });
```

`whatsapp-web.js` (also uses Puppeteer) works with the same env var, or pass it explicitly:

```js
const { Client } = require('whatsapp-web.js');

const client = new Client({
  puppeteer: {
    headless: true,
    executablePath: process.env.CHROME_BIN,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
  },
});
```

Playwright Chromium: pass the system binary explicitly:

```js
const { chromium } = require('playwright');

const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN,
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});
```

Python Playwright:

```python
import os
from playwright.sync_api import sync_playwright

with sync_playwright() as p:
    browser = p.chromium.launch(
        executable_path=os.environ["CHROME_BIN"],
        args=["--no-sandbox", "--disable-dev-shm-usage"],
    )
```

### Headless Firefox

Firefox is installed in headless mode (`MOZ_HEADLESS=1`) and exposed as `FIREFOX_BIN` (a symlink to `firefox-esr` on Debian or `firefox` on Alpine). Use it where a system Firefox binary is expected (for example Selenium/WebDriver-style automation, or Puppeteer's `browser: 'firefox'` support):

```js
const browser = await puppeteer.launch({
  browser: 'firefox',
  executablePath: process.env.FIREFOX_BIN,
  headless: true,
});
```

Stock Firefox packages are not Playwright's patched Firefox build; use Chromium for Playwright unless you bundle Playwright's own Firefox in your app.

### FFmpeg, aria2 and ImageMagick

All three install standard command-line binaries on `PATH`:

```js
const { execFile } = require('node:child_process');

execFile('ffmpeg', ['-version'], (err, stdout) => console.log(stdout));
execFile('aria2c', ['--version'], (err, stdout) => console.log(stdout));
execFile('magick', ['-version'], (err, stdout) => console.log(stdout));
```

```python
import subprocess

subprocess.run(["ffmpeg", "-version"], check=True)
subprocess.run(["aria2c", "--version"], check=True)
subprocess.run(["magick", "-version"], check=True)
```

You can also run them from the panel **Terminal → Shell** inside the project container, for example:

```bash
ffmpeg -version
aria2c --version
magick -version
cloud-panel-chrome --version
cloud-panel-firefox --version
```

## Notes and limitations

- **Alpine vs Debian:** Node.js, Next.js, PHP/Laravel, Go and their bot presets use Alpine Linux; Python, Django, FastAPI and Flask use Debian slim. Playwright's bundled browsers target glibc, so on Alpine use Puppeteer/whatsapp-web.js or pass the system Chromium binary via `executablePath`. Python runtimes are a good choice for Playwright-heavy projects.
- **Memory:** Chromium and Firefox need more than typical 256 MB bot allocations. Raise **Memory limit** to at least 1024 MB in the project wizard or Settings before deploying a browser bot.
- **No interactive GUI:** the containers have no X server/display; browsers run headless only.
- **Build failures:** if an add-on package is unavailable for a custom base image, the Docker build log in the deployment view shows the exact `apk`/`apt-get` error. Built-in templates are tested against their base images.
- **Security:** add-ons are chosen from a fixed allowlist and never accept arbitrary package names or shell commands. Chromium runs with `--no-sandbox` because container sandboxing is unavailable; keep workloads isolated and avoid navigating to untrusted pages with access to sensitive local endpoints.
