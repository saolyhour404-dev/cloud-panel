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

**SFTP:** Independent sidecar credentials; the SFTP password is encrypted and only returned by the audited reveal endpoint. SFTP publishes a host port — restrict it via host firewall or disable SFTP if unused. The Files tab manages the same volume without opening a port.

## Files, backups, settings

- **Files tab:** browse/edit/upload/extract/download/create/delete/move/chmod inside the server volume only.
- **Backups tab:** archive the volume as `.tar.gz`; restore stops/imports/restarts.
- **Startup & settings tab:** CPU/RAM/disk, startup command, backup schedule/retention, template variables. Saving changes that affect the container recreates it with the same volume and restarts it.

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

## Troubleshooting

- **Container exits immediately / error status:** open Logs tab. Common causes: `EULA` not `TRUE`, Java heap (`MEMORY`) larger than the container memory limit, bad Forge/NeoForge version, missing SA-MP/FiveM files or license key.
- **`UnsupportedClassVersionError ... class file version 69.0 ... up to 65.0`:** the Minecraft version requires Java 25 but the server is still on the `java21` image. Edit the game server and change the image to `itzg/minecraft-server:java25` (world data is preserved), or redeploy with the updated templates. Minecraft 26.x requires Java 25; older versions can stay on `java21`/`java17`.
- **Port already allocated:** choose another public host port; the API pre-checks known game/SFTP ports, Docker catches the rest.
- **SFTP connection refused:** verify the SFTP sidecar is running (`docker ps | grep cp-sftp`), the host firewall allows the port, and reveal credentials again.
- **Player count stays empty:** enable `ENABLE_RCON=TRUE` with a password on itzg Java servers; Bedrock/other images don't expose RCON player counts here.
