# Backup & Restore Guide

Backups are stored **outside the workload containers they protect**, on the panel's `backups` filesystem disk. The default Compose setup mounts the host directory `./data/backups` into the API container.

## What can be backed up

| Type | Method | File | Restore |
|---|---|---|---|
| Project | Stream project persistent volume (`cp-proj-<slug>`, mounted at `/data`) as `.tar.gz` through the agent staging volume | `p/<id>.tar.gz` | Stops active project container, imports archive into volume (wiping current volume contents), restarts container |
| Game server | Stream the game data volume as `.tar.gz` (includes world data, configs, plugins, uploaded files) | `g/<id>.tar.gz` | Stops game container, imports archive, restarts if it was running |
| Database — PostgreSQL | `pg_dump -h 127.0.0.1 -U <app> -d <db> --clean --if-exists --no-owner` via agent exec | `d/<id>.sql` | `psql -v ON_ERROR_STOP=1` into the app database |
| Database — MySQL / MariaDB | `mysqldump --single-transaction --quick --routines --triggers --events` via agent exec | `d/<id>.sql` | `mysql` into the app database |
| Database — Redis | `BGSAVE` then export append-only data volume | `d/<id>.tar.gz` | Stops Redis, imports volume, starts Redis |
| Configuration | JSON export of panel settings, nodes (no tokens), projects, domains, DB/game definitions and env **keys**; no secrets | `c/<id>.json` | Download only (reference for rebuild); cannot be auto-restored |

Each backup records: name, type, status, related resource, archive path, size, SHA-256 checksum, verification timestamp, restore timestamp, error, trigger (`manual`/`schedule`), metadata snapshot and completion time.

## Creating backups

**Dashboard:** Backups → Create backup → choose type + target. Database backups require the database to be running. Project/game backups export the persistent volume; applications should flush any writes you care about beforehand (databases use consistent dump flags / BGSAVE).

**Scheduled backups:** set a schedule per resource (Projects/Game server Settings; Databases Settings): `hourly`, `every_6_hours`, `daily`, `weekly`. The scheduler runs `php artisan cloud:backups:run` every 5 minutes and dispatches due backups, avoiding duplicates while one is pending/running. Retention is per resource (`backup_retention_days`) or the panel default from Settings.

## Verification

- On completion the API verifies the archive format (gzip stream for `.tar.gz`, SQL markers for dumps, valid JSON for configuration), computes SHA-256 and stores size/checksum/verified_at.
- **Verify checksum** re-reads the stored archive and compares SHA-256 with the recorded checksum. A mismatch marks an error and refuses restore.
- Restore re-validates the checksum before touching any workload.

## Restore

Backups → resource menu → **Restore backup** (or from Project/Game/Database Backups tabs).

1. Job `RestoreBackupJob` downloads the archive from the `backups` disk.
2. Checksum is compared with `checksum`.
3. Workload-specific restore runs:
   - **Volume restore** streams the archive to the agent's `/v1/volumes/{volume}/backup/import`; the agent places it in a dedicated staging volume, then a helper container clears the target volume and extracts the archive. Existing files are replaced.
   - **SQL restore** pipes the dump to `psql`/`mysql` inside the running database container; PostgreSQL dumps are created with `--clean --if-exists` and restored with `ON_ERROR_STOP=1`.
4. Status returns to `completed`, `restored_at` is set and an activity log is written. Failures set `error_message` and raise a `restore_failed` alert.

Notes:

- **Exact snapshot only:** a volume restore replaces everything in the volume with the archive. Writes after the backup are lost.
- Project restore restarts the active container. If the project has no active deployment, files are restored to the volume; deploy the project to use them.
- Database restore uses the database's current default app credentials and database name. If the database instance was deleted and recreated, keep the same engine and default database name; Redis dumps are volume-level and engine-specific.
- Configuration backups are intentionally not auto-restorable because they contain no secrets (tokens, env values, DB passwords, agent tokens). Use them to document/rebuild.
- Deleting a project/database/game server keeps existing backup records (their resource foreign key becomes null) and archive files, so you can still download or restore after recreating the resource with the same slug/name.

## Storage backends

`.env`:

```env
BACKUP_DISK=local             # default bind mount ./data/backups
# or:
BACKUP_DISK=s3
BACKUP_S3_KEY=...
BACKUP_S3_SECRET=...
BACKUP_S3_REGION=eu-central-1
BACKUP_S3_BUCKET=my-cloud-panel-backups
BACKUP_S3_ENDPOINT=https://s3.eu-central-1.amazonaws.com   # or MinIO/R2 endpoint
BACKUP_S3_USE_PATH_STYLE=true                               # for MinIO
```

The `backups` disk is configured in `apps/api/config/filesystems.php`. For local disk, the Compose bind mount `./data/backups:/var/www/html/storage/app/backups` keeps archives on the host outside Docker volumes. Back up that directory or enable S3 for off-site protection.

## Retention & pruning

`php artisan cloud:prune` runs daily at 03:30 via the scheduler and:

- deletes completed backups older than the resource retention (or panel default `backup_retention_days`)
- prunes monitoring metrics older than 30 days
- removes abandoned build workspaces older than 24 hours

Running backups/restores are never pruned.

## CLI / API quick reference

```bash
# create a project backup
curl -X POST https://panel.example.com/api/backups \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"type":"project","project_id":"<uuid>"}'

# download (cookie session in browser, or token)
curl -L -H "Authorization: Bearer $TOKEN" https://panel.example.com/api/backups/<id>/download -o backup.tar.gz

# restore
curl -X POST -H "Authorization: Bearer $TOKEN" https://panel.example.com/api/backups/<id>/restore
```

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/backups` | List/filter backups |
| POST | `/api/backups` | Start backup (`project`, `database`, `game_server`, `configuration`) |
| GET | `/api/backups/{id}` | Details |
| GET | `/api/backups/{id}/download` | Download archive |
| POST | `/api/backups/{id}/verify` | Re-verify checksum |
| POST | `/api/backups/{id}/restore` | Queue restore |
| DELETE | `/api/backups/{id}` | Delete archive + record |

## Disaster recovery checklist

1. Keep `APP_KEY` somewhere safe — encrypted secrets (env values, DB passwords, tokens, SSH keys) are unreadable without it.
2. Keep the panel MySQL dump (`docker compose exec mysql sh -c 'exec mysqldump -u root -p"$MYSQL_ROOT_PASSWORD" --single-transaction --routines --events cloudpanel' > panel.sql`) and `./data/backups` (or S3 bucket) off-site.
3. Keep `.env` / Compose config safely stored.
4. To rebuild: restore panel DB or reinstall + reconfigure, mount/copy `./data/backups`, recreate missing workloads, then restore from backups.
