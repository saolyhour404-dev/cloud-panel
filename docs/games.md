# Game Servers Guide

Game servers run as isolated Docker containers on nodes with the `game` (or `general`) role. Game definitions are **database templates**, not hardcoded backend logic: you can edit built-ins or add new ones in **Settings → Templates → Game templates**.

## Included templates

| Slug | Image | Port | Notes |
|---|---|---|---|
| `minecraft-java` | `itzg/minecraft-server:java25` | 25565/tcp | Vanilla; variables include `TYPE`, `VERSION`, `MEMORY`, `EULA`, `DIFFICULTY`, `MAX_PLAYERS`, `ONLINE_MODE`, `ENABLE_RCON`, `RCON_PASSWORD`, `MOTD` |
| `minecraft-paper` | `itzg/minecraft-server:java25` | 25565/tcp | Sets `TYPE=PAPER` |
| `minecraft-purpur` | `itzg/minecraft-server:java25` | 25565/tcp | `TYPE=PURPUR` |
| `minecraft-fabric` | `itzg/minecraft-server:java25` | 25565/tcp | `TYPE=FABRIC`; add mods to `/data/mods` via Files/SFTP |
| `minecraft-forge` | `itzg/minecraft-server:java25` | 25565/tcp | `TYPE=FORGE`; set version via `VERSION` |
| `minecraft-neoforge` | `itzg/minecraft-server:java25` | 25565/tcp | `TYPE=NEOFORGE` |
| `minecraft-velocity` | `itzg/minecraft-server:java25` | 25565/tcp | Proxy; consider `ONLINE_MODE=FALSE` behind a private network |
| `minecraft-waterfall` | `itzg/minecraft-server:java25` | 25565/tcp | BungeeCord-compatible proxy |
| `minecraft-bedrock` | `itzg/minecraft-bedrock-server:latest` | 19132/udp | `EULA`, `VERSION`, `SERVER_NAME`, `GAMEMODE`, `DIFFICULTY`, `MAX_PLAYERS` |
| `samp` | `ghcr.io/pterodactyl/games:samp` | 7777/udp (+7778/udp) | Runtime image only: upload `samp03svr`, `server.cfg`, gamemodes/scripts via Files/SFTP, working dir `/home/container`, startup `./samp03svr` |
| `fivem` | `spritsail/fivem:latest` | 30120 tcp+udp (+30110/tcp txAdmin) | Runtime image only: set `FS_KEY` (Cfx.re license) and upload server data directory via Files/SFTP |
| `terraria` | `ryshe/terraria:latest` | 7777/tcp | Variables for world name/size/difficulty/max players/password |
| `custom` | your image | 7777 | Any Docker game image; set image, startup command, port, variables |

Image tags and commands can be overridden per template or per server. `VERSION` is a free-text field with suggestions (datalist): type **any** version supported by the image (`LATEST`, `26.4`, `1.21.4`, `1.20.1`, `1.16.5`, `1.12.2`, snapshots, etc.), not just the shortlist. The server's Docker image can be changed later in **Startup & settings → Docker image** (world data is preserved; e.g. `itzg/minecraft-server:java25` for Minecraft 26.x, `java21`/`java17` for older releases).

## Creating a server

**Game Servers → New game server**:

1. Choose a template.
2. Enter a name; pick a healthy node with the `game` role.
3. Ports: game port (container) and public host port (defaults to the same value). Additional template ports (e.g. RCON, txAdmin) are published on the same numbers. The API checks the node's existing game/SFTP ports and rejects conflicts.
4. Docker image (prefilled), version, startup command override (leave empty for image default).
5. Fill template variables (defaults are prefilled; secrets use password inputs).
6. CPU, memory, disk limit; SFTP toggle and port (prefilled auto-allocated 2022–2999); backup schedule.
7. **Install game server** → `ProvisionGameServerJob` runs:
   - remove any previous containers with the server names
   - run the game container (named volume at the template working directory, e.g. `/data` or `/home/container`, TTY + stdin open for console)
   - run the SFTP sidecar (`atmoz/sftp:alpine`, volume mounted at `/home/<sftp_user>`, port mapping host SFTP port → 22)
   - wait until the game container stays running and SFTP is up (up to 240 s; the first itzg boot may download server jars while staying in `running`)
   - record container status; on failure remove new containers, set `status=error`, `last_error` with logs excerpt and raise `game_server_failed`.

Configured `docker_images` maps are metadata for assisted forms; `image` field allows any compatible image. Automatic Minecraft bootstrap needs `EULA=TRUE`.

## Managing a server

| Action | Endpoint | Behaviour |
|---|---|---|
| Start | `POST /api/game-servers/{id}/start` | Starts game + SFTP containers |
| Stop | `POST /api/game-servers/{id}/stop` | Graceful stop (30 s), SFTP stopped |
| Restart | `POST /api/game-servers/{id}/restart` | Restarts game container |
| Kill | `POST /api/game-servers/{id}/kill` | Immediate kill of game + SFTP |
| Reinstall | `POST /api/game-servers/{id}/reinstall` | Recreates containers preserving the data volume; body `{"wipe":true}` wipes the volume first |
| Command | `POST /api/game-servers/{id}/command` | Writes a single line to container stdin (audited) |
| SFTP reveal | `POST /api/game-servers/{id}/sftp/reveal` | Returns host/port/username/password (audited) |
| Logs | `GET /api/game-servers/{id}/logs?tail=250` | Docker logs |
| Delete | `DELETE /api/game-servers/{id}` | `{"confirm_name":"<name>","remove_volume":true}` |

**Console:** Game server page → Console opens an xterm.js terminal attached to the container's main process stdin/stdout through the WS gateway (`mode=console`). Quick command input and buttons (`list`, `say …`, `save-all`) post to the command endpoint. Images that read commands from stdin respond directly.

**Players:** Polling (`cloud:poll`, every minute) updates status and stats for running servers. For itzg Minecraft Java servers with `ENABLE_RCON=TRUE` and an `RCON_PASSWORD`, it runs `rcon-cli list` inside the container and parses `There are X of a max of Y players online` into `player_count`/`max_players`. This is best-effort and depends on RCON being ready.

**SFTP:** Independent sidecar credentials; the SFTP password is encrypted and only returned by the audited reveal endpoint. SFTP publishes a host port which is opened automatically in the node's host firewall when the server is provisioned, or disable SFTP if unused. The Files tab manages the same volume without opening a port.

## Files, backups, settings

- **Files tab:** browse/edit/upload/extract/download/create/delete/move/chmod inside the server volume only.
- **Backups tab:** archive the volume as `.tar.gz`; restore stops/imports/restarts.
- **Startup & settings tab:** CPU/RAM/disk, startup command, backup schedule/retention, template variables. Saving changes that affect the container recreates it with the same volume and restarts it.

## Modrinth: install plugins, mods & modpacks

Minecraft Java servers get a **Plugins & Mods** tab that installs projects straight from the public [Modrinth API v2](https://docs.modrinth.com/api/). Nothing is uploaded by hand: the panel downloads the selected file, verifies its hashes and uploads it through the node agent into the server's persistent volume.

### Detection

The tab reads the server's `TYPE` and `VERSION` variables (Startup & settings) and maps the server software to the right Modrinth loaders and destination folder:

| Server `TYPE` | Modrinth loaders used | Installs into | Available project types |
|---|---|---|---|
| `PAPER`, `PURPUR`, `SPIGOT`, `BUKKIT`, `FOLIA` | `paper`, `purpur`, `spigot`, `bukkit`, `folia` | `plugins/` | Plugins |
| `VELOCITY` | `velocity` | `plugins/` | Plugins |
| `WATERFALL`, `BUNGEECORD` | `waterfall`, `bungeecord` | `plugins/` | Plugins |
| `FABRIC`, `QUILT` | `fabric` (Quilt also accepts `quilt`) | `mods/` | Mods + Modpacks |
| `FORGE`, `NEOFORGE` | `forge` / `neoforge` | `mods/` | Mods + Modpacks |

- `VANILLA` servers (and unknown types) show a clear message explaining that a Paper/Purpur/Fabric/Forge/NeoForge template is required. A server with `TYPE=MODRINTH` is supported when `MODRINTH_LOADER` is set to `fabric`, `quilt`, `forge` or `neoforge`.
- **Minecraft version:** a concrete `VERSION` variable (for example `1.21.4`, `26.4`, or a Forge value like `1.20.1-47.2.0` → `1.20.1`) is used directly. When `VERSION=LATEST` the panel reads the version printed by the running server's boot logs (Paper/Vanilla/Fabric/Forge/NeoForge) and caches it for a few minutes. If the version is still unknown, the UI defaults to **All versions** and you can pick a specific Minecraft version in the filter dropdown while browsing.

### Browsing and installing

- **Search** calls Modrinth `/v2/search` with facets built server-side: `project_type:<type>`, `categories:<loader>` (OR across all loaders compatible with the detected software) and `versions:<minecraft version>`. Sort by relevance, downloads, followers, newest or recently updated.
- **Install dialog** calls `/v2/project/{id}` and `/v2/project/{id}/version` and lists versions for the server loader, filtered by Minecraft version. Untick *Only versions compatible…* to see versions for other Minecraft releases. Each row shows release channel, supported Minecraft versions, loaders, file name/size and how many required dependencies will be installed automatically.
- **Upload:** clicking **Install** calls `POST /api/game-servers/{id}/modrinth/install` with the selected `version_id`. The API downloads the primary file from the allowlisted Modrinth CDN, verifies its SHA-512 and SHA-1 against the version metadata, and uploads it with a signed agent request into `plugins/<filename>` or `mods/<filename>` (parent folders are created automatically). Only `.jar` and `.zip` files up to 100 MB are accepted; filenames are sanitized.
- **Dependencies:** Modrinth `required` dependencies are resolved recursively (latest compatible version for the server loader/Minecraft version, or the exact `version_id` when Modrinth specifies one). Dependencies already installed at that version are skipped. Optional/embedded dependencies are ignored; inaccessible or incompatible dependencies are reported as warnings in the response and toast. Resolution stops after 25 installations or a dependency depth of 8.
- **Compatibility guard:** the backend rejects any version whose Modrinth loaders do not intersect the server's loader set (for example a Fabric-only build on Paper) and refuses oversize files or files without an allowed CDN URL. Version metadata is always re-fetched from Modrinth; the browser never supplies a download URL.
- **Restart:** files are written into the volume while the container may be running. Restart the server after installing, updating or removing something so the software loads the change.

### Installed files, updates and removal

The **Installed** tab lists the actual contents of `plugins/` or `mods/` from the server volume (`GET /api/game-servers/{id}/modrinth/installed`) and merges them with the panel's tracking table:

- Projects installed from Modrinth show their icon, title, version, file path and install date. Files added manually through the Files tab or SFTP appear as **Manual file** and can still be removed here.
- Tracking rows whose file disappeared from the volume are pruned automatically. Removing a file through the Installed tab deletes it from the volume and drops its tracking row.
- **Check for updates** (on by default) asks Modrinth for the newest version compatible with the server loader and detected Minecraft version for every tracked project and shows an **Update to x.y.z** button. Updating installs the newer version and deletes the previous file of the same project so duplicate plugin jars do not pile up.
- Supported paths for removal are limited to `plugins/<file>` and `mods/<file>`; traversal such as `..`, absolute paths and other volume files are rejected (use the Files tab for those).

### Modpacks (.mrpack)

Fabric, Quilt, Forge and NeoForge servers also get a **Modpacks** tab:

1. Search Modrinth modpacks with the `modpack` project type facet, choose a version and click **Install modpack** (`POST /api/game-servers/{id}/modrinth/modpacks`).
2. The API validates that the version supports the server loader and that the server's detected Minecraft version is listed in the modpack version's `game_versions` (change `VERSION` and let the server reinstall/restart to match first). It then creates a queued record and dispatches `InstallModpackJob` — a running queue worker is required, which the bundled Compose stack provides.
3. The job downloads the `.mrpack` (SHA-verified), reads `modrinth.index.json` (`formatVersion` 1, `game: minecraft`) and processes its `files`:
   - entries with `env.server = "unsupported"` (client-only mods) are skipped and never downloaded;
   - every other file is downloaded from its allowlisted Modrinth CDN URL into a temporary file, verified (SHA-512/SHA-1), and uploaded to its path relative to the server root (for example `mods/fabric-api.jar`), keeping the modpack's folder layout inside the volume only;
   - absolute paths, drive letters, `..` traversal and reserved temp paths are rejected and the job fails safely.
4. `overrides/` and `server-overrides/` are applied on top of the server files (`server-overrides/` wins when both contain the same path); `client-overrides/` is ignored. Override files are streamed from the archive and uploaded the same way. Limits: 6000 archive entries, 3000 index files, 1 GB total overrides, 100 MB per file.
5. The **Modpacks** tab polls the record every 2.5 seconds while it is queued/installing and shows a progress bar, current file, summary (files installed, overrides applied, client-only files skipped) and the full installation log. Failed jobs show the error message. Restart the server after completion to load the pack (and make sure the server's `TYPE`/`VERSION` match the modpack's loader and Minecraft version).

### Configuration & practical notes

| Variable | Default | Purpose |
|---|---|---|
| `MODRINTH_API_URL` | `https://api.modrinth.com/v2` | Modrinth API base URL |
| `MODRINTH_USER_AGENT` | `cloud-panel/1.0.0 (self-hosted Minecraft server panel)` | Required uniquely identifying User-Agent sent to Modrinth |
| `MODRINTH_DOWNLOAD_HOSTS` | `cdn.modrinth.com,cdn-raw.modrinth.com` | Comma-separated allowlist of HTTPS hosts files may be downloaded from |

- The API container needs outbound HTTPS access to `api.modrinth.com` and the Modrinth CDN. Modrinth allows 300 requests per minute per IP; the panel surfaces `429` errors clearly.
- Downloads are streamed to `storage/app/modrinth/` inside the API container; single files are deleted right after upload, modpack work directories are removed in a `finally` block, and `php artisan cloud:prune` removes abandoned temp files older than 24 hours.
- Installed files are tracked in `game_server_modrinth_installs`, modpack jobs in `game_server_modpack_installs` (run `php artisan migrate` after updating). Endpoints are admin-only and documented in [docs/api.md](api.md#modrinth-minecraft-plugins-mods--modpacks).
- Modpacks overwrite matching override paths in the volume (for example configs); take a server backup before installing a large pack if you want to keep existing configuration.

## Custom templates

**Settings → Templates → Game templates → New game template** fields:

- `slug`, `name`, `game`, `description`, `icon`
- `default_image`, `docker_images` (JSON map for reference), `default_port`, `additional_ports` (JSON `[{"port":25575,"protocol":"tcp","purpose":"RCON"}]`)
- `protocol`: `tcp`, `udp`, or `both`
- `startup_command` (optional override; executed as `/bin/sh -c` inside the container), `stop_command`, `working_dir` (also the volume mount path)
- `variables` JSON array: `key`, `label`, `default`, `description`, `type` (`string|number|boolean|select`), `options`, `secret`, `required`
- `supports_players`, `supports_rcon`, `default_version`, `version_options`

Variable keys must match `^[A-Z0-9_]{1,64}$`. Environment values are strings; values with keys are rendered into container env.

## Resource limits and security

- CPU and RAM enforced via Docker cgroups; disk limit is tracked via label/alerting (local volumes do not support portable hard quotas).
- Containers are non-privileged, drop all capabilities and add only a safe subset, `no-new-privileges`, json-file log rotation, isolated user-defined network, no host bind mounts, no Docker socket.
- Only the ports listed on the server are published; everything else stays internal.
- Public game ports (primary TCP/UDP protocol, additional ports such as RCON/query and the SFTP port) are opened automatically in the node's host firewall when the server is provisioned: UFW when it is active, otherwise firewalld. Rules that are no longer used are removed on delete, and firewall failures are logged without failing the server installation. Set `AGENT_FIREWALL_ENABLED=false` on an agent to disable this. Cloud-provider firewalls/security groups are outside the host and must be opened separately.

## Troubleshooting

- **Container exits immediately / error status:** open Logs tab. Common causes: `EULA` not `TRUE`, Java heap (`MEMORY`) larger than the container memory limit, bad Forge/NeoForge version, missing SA-MP/FiveM files or license key.
- **`UnsupportedClassVersionError ... class file version 69.0 ... up to 65.0`:** the Minecraft version requires Java 25 but the server is still on the `java21` image. Edit the game server and change the image to `itzg/minecraft-server:java25` (world data is preserved), or redeploy with the updated templates. Minecraft 26.x requires Java 25; older versions can stay on `java21`/`java17`.
- **Port already allocated:** the API checks both panel records and containers already published on the node, then automatically moves the server to a free public port and retries if Docker still reports a bind conflict. If the new port differs, players connect on the port shown on the server page.
- **SFTP connection refused:** verify the SFTP sidecar is running (`docker ps | grep cp-sftp`), check the SFTP port on the server page (it can be reassigned automatically when occupied), and reveal credentials again. Auto-opened host firewall rules require an active UFW or firewalld on the node.
- **Player count stays empty:** enable `ENABLE_RCON=TRUE` with a password on itzg Java servers; Bedrock/other images don't expose RCON player counts here.
