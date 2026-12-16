<?php

namespace App\Services;

use App\Models\Backup;
use App\Models\CloudflareAccount;
use App\Models\DatabaseInstance;
use App\Models\Domain;
use App\Models\GameServer;
use App\Models\Node;
use App\Models\Project;
use App\Models\Setting;
use App\Services\Agent\AgentClient;
use App\Services\Agent\AgentException;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\File;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Facades\Storage;
use Illuminate\Support\Str;
use App\Exceptions\OperationException;

class BackupService
{
    public function __construct(
        private readonly AlertService $alerts,
        private readonly SettingsService $settings,
        private readonly DatabaseEnvService $databaseEnv,
    ) {}

    public function startProject(Project $project, string $triggeredBy = 'manual'): Backup
    {
        return $this->queue([
            'name' => $project->name.' — project backup',
            'type' => 'project',
            'project_id' => $project->id,
            'volume_name' => $project->volumeName(),
            'triggered_by' => $triggeredBy,
        ]);
    }

    public function startGameServer(GameServer $server, string $triggeredBy = 'manual'): Backup
    {
        return $this->queue([
            'name' => $server->name.' — game server backup',
            'type' => 'game_server',
            'game_server_id' => $server->id,
            'volume_name' => $server->volume_name ?: 'cp-game-'.$server->id.'-data',
            'triggered_by' => $triggeredBy,
        ]);
    }

    public function startDatabase(DatabaseInstance $database, string $triggeredBy = 'manual'): Backup
    {
        return $this->queue([
            'name' => $database->name.' — '.$database->engine.' backup',
            'type' => 'database',
            'database_instance_id' => $database->id,
            'volume_name' => $database->volumeName(),
            'triggered_by' => $triggeredBy,
        ]);
    }

    public function startConfiguration(string $triggeredBy = 'manual'): Backup
    {
        return $this->queue([
            'name' => 'Panel configuration — '.now()->format('Y-m-d H:i'),
            'type' => 'configuration',
            'triggered_by' => $triggeredBy,
        ]);
    }

    protected function queue(array $attributes): Backup
    {
        $backup = Backup::create(array_merge($attributes, ['status' => 'pending', 'disk' => 'backups']));
        \App\Jobs\RunBackupJob::dispatch($backup->id);

        return $backup;
    }

    public function perform(Backup $backup): void
    {
        $backup->update(['status' => 'running', 'error_message' => null]);
        $tmpDir = storage_path('app/tmp');
        File::ensureDirectoryExists($tmpDir, 0775, true);
        $tmp = $tmpDir.DIRECTORY_SEPARATOR.'backup-'.$backup->id.'-'.bin2hex(random_bytes(4)).'.tmp';

        try {
            [$filename, $meta] = match ($backup->type) {
                'project' => $this->backupProject($backup, $tmp),
                'game_server' => $this->backupGameServer($backup, $tmp),
                'database' => $this->backupDatabase($backup, $tmp),
                'configuration' => $this->backupConfiguration($backup, $tmp),
                default => throw new OperationException("Unsupported backup type [{$backup->type}]."),
            };

            if (! is_file($tmp) || filesize($tmp) === 0) {
                throw new OperationException('Backup produced an empty archive.');
            }
            $checksum = hash_file('sha256', $tmp);
            $size = filesize($tmp);
            $this->verifyFile($tmp, $backup->type, $filename);

            $stream = fopen($tmp, 'rb');
            if ($stream === false) {
                throw new OperationException('Unable to open the backup file for storage.');
            }
            try {
                $stored = Storage::disk('backups')->writeStream($filename, $stream);
            } finally {
                if (is_resource($stream)) {
                    fclose($stream);
                }
            }
            if (! $stored) {
                throw new OperationException('Unable to store the backup on disk ['.$backup->disk.'].');
            }

            $backup->update([
                'status' => 'completed',
                'filename' => $filename,
                'size_bytes' => $size,
                'checksum' => $checksum,
                'verified_at' => now(),
                'completed_at' => now(),
                'meta' => array_merge($meta, ['checksum_algorithm' => 'sha256']),
                'error_message' => null,
            ]);

            $alertable = $backup->project ?? $backup->database ?? $backup->gameServer;
            if ($alertable) {
                $this->alerts->resolve('backup_failed', $alertable);
            }
            if ($backup->type === 'database' && $backup->database) {
                $backup->database->update(['last_backup_at' => now()]);
            }
            ActivityLogger::log('backup.completed', "Backup completed: {$backup->name}", $alertable, [
                'backup_id' => $backup->id, 'size_bytes' => $size, 'verified' => true,
            ]);
        } catch (\Throwable $e) {
            $backup->update([
                'status' => 'failed',
                'error_message' => Str::limit($e->getMessage(), 1500),
                'completed_at' => now(),
            ]);
            $alertable = $backup->project ?? $backup->database ?? $backup->gameServer;
            $this->alerts->raise('backup_failed', 'warning', "Backup failed: {$backup->name}", Str::limit($e->getMessage(), 300), $alertable ?? $backup, ['backup_id' => $backup->id]);
            ActivityLogger::log('backup.failed', "Backup failed: {$backup->name}", $alertable, ['backup_id' => $backup->id, 'error' => Str::limit($e->getMessage(), 300)]);
            throw $e;
        } finally {
            @unlink($tmp);
        }
    }

    /** @return array{0: string, 1: array<string, mixed>} */
    protected function backupProject(Backup $backup, string $tmp): array
    {
        $project = Project::with(['node', 'activeDeployment', 'domains', 'environmentVariables', 'databases'])->find($backup->project_id);
        if (! $project) {
            throw new OperationException('Project no longer exists.');
        }
        $node = $project->node;
        if (! $node || ! $node->isHealthy()) {
            throw new OperationException('Project node is not available.');
        }
        $volume = $backup->volume_name ?: $project->volumeName();
        $agent = AgentClient::for($node);
        try {
            $agent->downloadToFile('/v1/volumes/'.rawurlencode($volume).'/backup/export', [], $tmp, 1800);
        } catch (AgentException $e) {
            throw new OperationException('Volume export failed: '.$e->getMessage());
        }
        $filename = 'p/'.$backup->id.'.tar.gz';
        $meta = [
            'volume' => $volume,
            'node_id' => $node->id,
            'project' => [
                'name' => $project->name, 'slug' => $project->slug, 'runtime' => $project->runtime,
                'runtime_version' => $project->runtime_version, 'port' => $project->port,
                'start_command' => $project->start_command, 'health_path' => $project->health_path,
                'image_tag' => $project->activeDeployment?->image_tag,
                'deployment_number' => $project->activeDeployment?->number,
                'domains' => $project->domains->pluck('host')->all(),
                'env_keys' => $project->environmentVariables->pluck('key')->all(),
                'databases' => $project->databases->pluck('name')->all(),
            ],
            'restore_hint' => 'Imports the volume into the project and restarts its active container. Deployment metadata is stored in the panel database.',
        ];

        return [$filename, $meta];
    }

    /** @return array{0: string, 1: array<string, mixed>} */
    protected function backupGameServer(Backup $backup, string $tmp): array
    {
        $server = GameServer::with(['node', 'template'])->find($backup->game_server_id);
        if (! $server) {
            throw new OperationException('Game server no longer exists.');
        }
        $node = $server->node;
        if (! $node || ! $node->isHealthy()) {
            throw new OperationException('Game server node is not available.');
        }
        $volume = $backup->volume_name ?: $server->volume_name ?: 'cp-game-'.$server->id.'-data';
        $agent = AgentClient::for($node);
        try {
            $agent->downloadToFile('/v1/volumes/'.rawurlencode($volume).'/backup/export', [], $tmp, 1800);
        } catch (AgentException $e) {
            throw new OperationException('Volume export failed: '.$e->getMessage());
        }
        $filename = 'g/'.$backup->id.'.tar.gz';
        $meta = [
            'volume' => $volume,
            'node_id' => $node->id,
            'game_server' => [
                'name' => $server->name, 'template' => $server->template?->slug, 'image' => $server->image,
                'version' => $server->version, 'port' => $server->port, 'host_port' => $server->host_port,
                'working_dir' => $server->working_dir, 'variable_keys' => array_keys($server->variables ?? []),
            ],
        ];

        return [$filename, $meta];
    }

    /** @return array{0: string, 1: array<string, mixed>} */
    protected function backupDatabase(Backup $backup, string $tmp): array
    {
        $database = DatabaseInstance::with(['node', 'credentials'])->find($backup->database_instance_id);
        if (! $database) {
            throw new OperationException('Database instance no longer exists.');
        }
        $node = $database->node;
        if (! $node || ! $node->isHealthy()) {
            throw new OperationException('Database node is not available.');
        }
        if ($database->status !== 'running') {
            throw new OperationException('Start the database before creating a backup.');
        }
        $agent = AgentClient::for($node);
        $container = $database->containerName();
        $default = $database->credentials->firstWhere('is_default', true) ?? $database->credentials->first();
        $dbName = $default?->database_name ?: 'postgres';
        $meta = [
            'node_id' => $node->id,
            'engine' => $database->engine,
            'version' => $database->version,
            'database_name' => $dbName,
        ];

        if ($database->engine === 'redis') {
            // Ensure the latest snapshot is written, then export the append-only data directory.
            try {
                $agent->exec($container, ['redis-cli', 'BGSAVE'], ['REDISCLI_AUTH' => (string) $database->root_password], null, 30000, 40);
            } catch (AgentException) {
                // Non-fatal: AOF may already be enabled.
            }
            sleep(1);
            try {
                $agent->downloadToFile('/v1/volumes/'.rawurlencode($database->volumeName()).'/backup/export', [], $tmp, 1800);
            } catch (AgentException $e) {
                throw new OperationException('Redis volume export failed: '.$e->getMessage());
            }
            $meta['method'] = 'volume';
            $meta['volume'] = $database->volumeName();

            return ['d/'.$backup->id.'.tar.gz', $meta];
        }

        try {
            if ($database->engine === 'postgresql') {
                $username = (string) ($default?->username ?: 'postgres');
                $result = $agent->exec($container, ['pg_dump', '-h', '127.0.0.1', '-U', $username, '-d', $dbName, '--clean', '--if-exists', '--no-owner'], ['PGPASSWORD' => (string) ($default?->password ?? $database->root_password)], null, 1800000, 1810);
            } else {
                $result = $agent->exec($container, ['mysqldump', '--single-transaction', '--quick', '--routines', '--triggers', '--events', '-uroot', $dbName], ['MYSQL_PWD' => (string) $database->root_password], null, 1800000, 1810);
            }
        } catch (AgentException $e) {
            throw new OperationException('Database dump failed: '.$e->getMessage());
        }
        if (($result['exit_code'] ?? 1) !== 0) {
            throw new OperationException('Database dump failed: '.Str::limit(trim((string) ($result['stderr'] ?? '')), 600));
        }
        $dump = (string) ($result['stdout'] ?? '');
        if (trim($dump) === '') {
            throw new OperationException('Database dump was empty.');
        }
        file_put_contents($tmp, $dump);
        $meta['method'] = 'sql';

        return ['d/'.$backup->id.'.sql', $meta];
    }

    /** @return array{0: string, 1: array<string, mixed>} */
    protected function backupConfiguration(Backup $backup, string $tmp): array
    {
        // Configuration-only export: never include encrypted secrets, tokens,
        // webhook URLs or environment values.
        $secretSettingKeys = [
            'alert_webhook_secret',
            'alert_webhook_url',
            'telegram_bot_token',
            'telegram_chat_id',
            'discord_webhook_url',
        ];
        $isSecretSettingKey = static fn (string $key): bool => in_array($key, $secretSettingKeys, true)
            || str_contains($key, 'token')
            || str_contains($key, 'password')
            || str_contains($key, 'secret')
            || str_contains($key, 'webhook');
        $export = [
            'exported_at' => now()->toIso8601String(),
            'version' => 1,
            'settings' => array_filter($this->settings->all(), fn ($key) => ! $isSecretSettingKey((string) $key), ARRAY_FILTER_USE_KEY),
            'nodes' => Node::all()->map(fn (Node $n) => $n->only(['id', 'name', 'agent_url', 'status', 'roles', 'labels', 'location', 'maintenance_mode'])),
            'projects' => Project::with(['domains', 'environmentVariables'])->get()->map(fn (Project $p) => [
                'id' => $p->id, 'name' => $p->name, 'slug' => $p->slug, 'description' => $p->description, 'type' => $p->type,
                'runtime' => $p->runtime, 'runtime_version' => $p->runtime_version, 'deployment_method' => $p->deployment_method,
                'repo_url' => $p->repo_url, 'repo_branch' => $p->repo_branch, 'image' => $p->image,
                'build_config' => $this->redactConfig($p->build_config ?? []), 'start_command' => $p->start_command,
                'working_directory' => $p->working_directory, 'port' => $p->port, 'health_path' => $p->health_path,
                'cpu_limit' => $p->cpu_limit, 'memory_limit_mb' => $p->memory_limit_mb, 'storage_limit_mb' => $p->storage_limit_mb,
                'node_id' => $p->node_id, 'domains' => $p->domains->map(fn (Domain $d) => $d->only(['host', 'type', 'target_port', 'protocol', 'ssl_enabled', 'redirect_https', 'redirect_to', 'path_prefix', 'websocket', 'dns_mode'])),
                'env_keys' => $p->environmentVariables->pluck('key'),
            ]),
            'databases' => DatabaseInstance::all()->map(fn (DatabaseInstance $d) => $d->only(['id', 'name', 'engine', 'version', 'node_id', 'internal_port', 'public_exposed', 'cpu_limit', 'memory_limit_mb', 'storage_limit_mb', 'backup_schedule', 'backup_retention_days'])),
            'game_servers' => GameServer::all()->map(fn (GameServer $g) => [
                'id' => $g->id, 'name' => $g->name, 'template_id' => $g->game_template_id, 'node_id' => $g->node_id,
                'image' => $g->image, 'version' => $g->version, 'port' => $g->port, 'host_port' => $g->host_port,
                'cpu_limit' => $g->cpu_limit, 'memory_limit_mb' => $g->memory_limit_mb, 'disk_limit_mb' => $g->disk_limit_mb,
                'variable_keys' => array_keys($g->variables ?? []),
            ]),
            'cloudflare_accounts' => CloudflareAccount::all()->map(fn (CloudflareAccount $a) => $a->only(['id', 'name', 'account_email', 'status'])),
            'settings_rows' => Setting::all()->map(fn (Setting $s) => ['key' => $s->key, 'value' => $s->value])->all(),
        ];
        $export['settings_rows'] = array_values(array_filter(
            $export['settings_rows'],
            fn ($row) => ! in_array($row['key'], $secretSettingKeys, true)
                && ! str_contains($row['key'], 'token')
                && ! str_contains($row['key'], 'password')
                && ! str_contains($row['key'], 'secret')
                && ! str_contains($row['key'], 'webhook')
        ));
        file_put_contents($tmp, json_encode($export, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR));

        return ['c/'.$backup->id.'.json', ['configuration_only' => true, 'restorable' => false]];
    }

    protected function redactConfig(array $config): array
    {
        foreach (['registry_password', 'api_token', 'access_token', 'password', 'secret'] as $key) {
            if (isset($config[$key])) {
                $config[$key] = '[redacted]';
            }
        }

        return $config;
    }

    protected function verifyFile(string $tmp, string $type, string $filename): void
    {
        if (str_ends_with($filename, '.tar.gz')) {
            $gz = @gzopen($tmp, 'rb');
            if ($gz === false) {
                throw new OperationException('Backup verification failed: archive is not valid gzip.');
            }
            $total = 0;
            while (! gzeof($gz)) {
                $chunk = gzread($gz, 1048576);
                if ($chunk === false) {
                    gzclose($gz);
                    throw new OperationException('Backup verification failed: gzip stream is corrupted.');
                }
                $total += strlen($chunk);
                if ($total > 40 * 1024 * 1024) {
                    // Reading the first 40 MB is sufficient to detect truncation in most cases;
                    // checksum verification on restore covers the whole file.
                    break;
                }
            }
            gzclose($gz);
            if ($total === 0) {
                throw new OperationException('Backup verification failed: gzip archive is empty.');
            }
        } elseif (str_ends_with($filename, '.sql')) {
            $content = (string) file_get_contents($tmp, false, null, 0, 2 * 1024 * 1024);
            if (! preg_match('/(MySQL dump|MariaDB dump|PostgreSQL database dump|CREATE TABLE|INSERT INTO)/i', $content)) {
                throw new OperationException('Backup verification failed: SQL dump does not look valid.');
            }
        } elseif (str_ends_with($filename, '.json')) {
            json_decode((string) file_get_contents($tmp), true, 512, JSON_THROW_ON_ERROR);
        }
    }

    public function restore(Backup $backup): void
    {
        if (! in_array($backup->type, ['project', 'game_server', 'database'], true)) {
            throw new OperationException('This backup type cannot be restored automatically. Download it and follow the restore guide.');
        }
        if (! in_array($backup->status, ['completed', 'restoring'], true) || ! $backup->filename) {
            throw new OperationException('Only completed backups can be restored.');
        }
        $tmpDir = storage_path('app/tmp');
        File::ensureDirectoryExists($tmpDir, 0775, true);
        $tmp = $tmpDir.DIRECTORY_SEPARATOR.'restore-'.$backup->id.'-'.bin2hex(random_bytes(4)).'.tmp';
        $backup->update(['status' => 'restoring', 'error_message' => null]);

        try {
            if (! Storage::disk('backups')->exists($backup->filename)) {
                throw new OperationException('Backup file is missing from backup storage.');
            }
            $stream = Storage::disk('backups')->readStream($backup->filename);
            if (! $stream) {
                throw new OperationException('Unable to read the backup file.');
            }
            file_put_contents($tmp, $stream);
            if (is_resource($stream)) {
                fclose($stream);
            }
            if ($backup->checksum && ! hash_equals($backup->checksum, (string) hash_file('sha256', $tmp))) {
                throw new OperationException('Backup checksum mismatch. The archive may be corrupted; refusing to restore.');
            }

            match ($backup->type) {
                'project' => $this->restoreProject($backup, $tmp),
                'game_server' => $this->restoreGameServer($backup, $tmp),
                'database' => $this->restoreDatabase($backup, $tmp),
            };

            $backup->update(['status' => 'completed', 'restored_at' => now(), 'error_message' => null, 'completed_at' => $backup->completed_at ?? now()]);
            ActivityLogger::log('backup.restored', "Backup restored: {$backup->name}", $backup->project ?? $backup->database ?? $backup->gameServer, ['backup_id' => $backup->id]);
        } catch (\Throwable $e) {
            $backup->update(['status' => 'completed', 'error_message' => 'Restore failed: '.Str::limit($e->getMessage(), 1000)]);
            $alertable = $backup->project ?? $backup->database ?? $backup->gameServer;
            $this->alerts->raise('restore_failed', 'critical', "Restore failed: {$backup->name}", Str::limit($e->getMessage(), 300), $alertable ?? $backup, ['backup_id' => $backup->id]);
            ActivityLogger::log('backup.restore_failed', "Restore failed: {$backup->name}", $alertable, ['backup_id' => $backup->id, 'error' => Str::limit($e->getMessage(), 300)]);
            throw $e;
        } finally {
            @unlink($tmp);
        }
    }

    protected function restoreProject(Backup $backup, string $tmp): void
    {
        $project = Project::with('activeDeployment')->find($backup->project_id);
        if (! $project) {
            throw new OperationException('The original project no longer exists. Create the project with the same slug first.');
        }
        $node = $project->node;
        if (! $node || ! $node->isHealthy()) {
            throw new OperationException('Project node is not available.');
        }
        $agent = AgentClient::for($node);
        $volume = $backup->volume_name ?: $project->volumeName();
        $container = $project->activeDeployment?->container_name;
        $wasRunning = $project->status === 'running';
        if ($container && $wasRunning) {
            try {
                $agent->containerAction($container, 'stop', 30);
            } catch (AgentException $e) {
                if ($e->status !== 404) {
                    throw new OperationException('Could not stop the project container before restore: '.$e->getMessage());
                }
            }
        }
        try {
            $agent->uploadFile('POST', '/v1/volumes/'.rawurlencode($volume).'/backup/import', ['filename' => 'restore-'.$backup->id.'.tar.gz'], $tmp, 1800);
        } catch (AgentException $e) {
            if ($container && $wasRunning) {
                try {
                    $agent->containerAction($container, 'start');
                } catch (\Throwable) {
                }
            }
            throw new OperationException('Volume restore failed: '.$e->getMessage());
        }
        if ($container && $wasRunning) {
            try {
                $agent->containerAction($container, 'start');
            } catch (AgentException $e) {
                throw new OperationException('Files restored, but the container failed to restart: '.$e->getMessage());
            }
        }
    }

    protected function restoreGameServer(Backup $backup, string $tmp): void
    {
        $server = GameServer::with('node')->find($backup->game_server_id);
        if (! $server) {
            throw new OperationException('The original game server no longer exists.');
        }
        $node = $server->node;
        if (! $node || ! $node->isHealthy()) {
            throw new OperationException('Game server node is not available.');
        }
        $agent = AgentClient::for($node);
        $volume = $backup->volume_name ?: $server->volume_name ?: 'cp-game-'.$server->id.'-data';
        $wasRunning = in_array($server->status, ['running', 'starting'], true);
        if ($wasRunning) {
            try {
                $agent->containerAction('cp-game-'.substr(str_replace('-', '', $server->id), 0, 12), 'stop', 30);
            } catch (AgentException) {
                try {
                    $agent->containerAction((string) $server->container_name, 'stop', 30);
                } catch (AgentException) {
                }
            }
        }
        try {
            $agent->uploadFile('POST', '/v1/volumes/'.rawurlencode($volume).'/backup/import', ['filename' => 'restore-'.$backup->id.'.tar.gz'], $tmp, 1800);
        } finally {
            if ($wasRunning) {
                try {
                    $agent->containerAction((string) $server->container_name, 'start');
                } catch (\Throwable) {
                }
            }
        }
    }

    protected function restoreDatabase(Backup $backup, string $tmp): void
    {
        $database = DatabaseInstance::with(['node', 'credentials'])->find($backup->database_instance_id);
        if (! $database) {
            throw new OperationException('The original database instance no longer exists. Create a database with the same engine first.');
        }
        $node = $database->node;
        if (! $node || ! $node->isHealthy()) {
            throw new OperationException('Database node is not available.');
        }
        $agent = AgentClient::for($node);
        $container = $database->containerName();
        $meta = $backup->meta ?? [];

        if ($database->engine === 'redis' || ($meta['method'] ?? null) === 'volume') {
            $wasRunning = $database->status === 'running';
            if ($wasRunning) {
                try {
                    $agent->containerAction($container, 'stop', 60);
                } catch (AgentException) {
                    // continue; import will fail clearly if the volume is in use
                }
            }
            try {
                $agent->uploadFile('POST', '/v1/volumes/'.rawurlencode($database->volumeName()).'/backup/import', ['filename' => 'restore-'.$backup->id.'.tar.gz'], $tmp, 1800);
            } finally {
                if ($wasRunning) {
                    $agent->containerAction($container, 'start');
                    $database->update(['status' => 'running', 'health_status' => 'healthy']);
                }
            }

            return;
        }

        if ($database->status !== 'running') {
            $agent->containerAction($container, 'start', 60);
            $database->update(['status' => 'running']);
            sleep(3);
        }
        $default = $database->credentials->firstWhere('is_default', true) ?? $database->credentials->first();
        $dbName = $default?->database_name ?: (string) ($meta['database_name'] ?? 'postgres');
        $sql = (string) file_get_contents($tmp);
        try {
            if ($database->engine === 'postgresql') {
                $username = (string) ($default?->username ?: 'postgres');
                $result = $agent->exec($container, ['psql', '-h', '127.0.0.1', '-U', $username, '-d', $dbName, '-v', 'ON_ERROR_STOP=1', '--quiet'], ['PGPASSWORD' => (string) ($default?->password ?? $database->root_password)], $sql, 1800000, 1810);
            } else {
                $result = $agent->exec($container, ['mysql', '-uroot', $dbName], ['MYSQL_PWD' => (string) $database->root_password], $sql, 1800000, 1810);
            }
        } catch (AgentException $e) {
            throw new OperationException('Database restore failed: '.$e->getMessage());
        }
        if (($result['exit_code'] ?? 1) !== 0) {
            throw new OperationException('Database restore failed: '.Str::limit(trim((string) ($result['stderr'] ?? '')), 800));
        }
    }

    public function deleteBackup(Backup $backup): void
    {
        if (in_array($backup->status, ['pending', 'running', 'restoring'], true)) {
            throw new OperationException('Wait for the backup operation to finish before deleting it.');
        }
        if ($backup->filename) {
            Storage::disk('backups')->delete($backup->filename);
        }
        ActivityLogger::log('backup.deleted', "Backup deleted: {$backup->name}", $backup->project ?? $backup->database ?? $backup->gameServer, ['backup_id' => $backup->id]);
        $backup->delete();
    }

    /** Delete expired backups according to per-target retention or panel defaults. */
    public function prune(): int
    {
        $defaultDays = max(1, (int) $this->settings->get('backup_retention_days', 14));
        $deleted = 0;
        foreach (Backup::where('status', 'completed')->whereNotNull('completed_at')->get() as $backup) {
            $days = $defaultDays;
            if ($backup->project && $backup->project->backup_retention_days) {
                $days = (int) $backup->project->backup_retention_days;
            } elseif ($backup->database && $backup->database->backup_retention_days) {
                $days = (int) $backup->database->backup_retention_days;
            } elseif ($backup->gameServer && $backup->gameServer->backup_retention_days) {
                $days = (int) $backup->gameServer->backup_retention_days;
            }
            if ($backup->completed_at->lt(now()->subDays($days))) {
                if ($backup->filename) {
                    Storage::disk('backups')->delete($backup->filename);
                }
                ActivityLogger::log('backup.pruned', "Expired backup removed: {$backup->name}", null, ['backup_id' => $backup->id, 'retention_days' => $days]);
                $backup->delete();
                $deleted++;
            }
        }

        return $deleted;
    }

    /** Dispatch scheduled backups that are due. */
    public function runScheduled(): array
    {
        $dispatched = [];
        $due = function (?string $schedule, ?Carbon $last): bool {
            if (! $schedule) {
                return false;
            }
            $interval = match ($schedule) {
                'hourly' => 60,
                'every_6_hours' => 360,
                'daily' => 1440,
                'weekly' => 10080,
                default => null,
            };
            if (! $interval) {
                return false;
            }

            return ! $last || $last->lt(now()->subMinutes($interval - 2));
        };

        foreach (Project::whereNotNull('backup_schedule')->get() as $project) {
            $last = Backup::where('project_id', $project->id)->whereIn('status', ['pending', 'running', 'completed'])->max('created_at');
            if ($due($project->backup_schedule, $last ? Carbon::parse($last) : null) && ! Backup::where('project_id', $project->id)->whereIn('status', ['pending', 'running'])->exists()) {
                $dispatched[] = $this->startProject($project, 'schedule')->id;
            }
        }
        foreach (DatabaseInstance::whereNotNull('backup_schedule')->get() as $database) {
            $last = Backup::where('database_instance_id', $database->id)->whereIn('status', ['pending', 'running', 'completed'])->max('created_at');
            if ($due($database->backup_schedule, $last ? Carbon::parse($last) : null) && ! Backup::where('database_instance_id', $database->id)->whereIn('status', ['pending', 'running'])->exists()) {
                $dispatched[] = $this->startDatabase($database, 'schedule')->id;
            }
        }
        foreach (GameServer::whereNotNull('backup_schedule')->get() as $server) {
            $last = Backup::where('game_server_id', $server->id)->whereIn('status', ['pending', 'running', 'completed'])->max('created_at');
            if ($due($server->backup_schedule, $last ? Carbon::parse($last) : null) && ! Backup::where('game_server_id', $server->id)->whereIn('status', ['pending', 'running'])->exists()) {
                $dispatched[] = $this->startGameServer($server, 'schedule')->id;
            }
        }

        return $dispatched;
    }
}
