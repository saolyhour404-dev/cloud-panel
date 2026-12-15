<?php

namespace App\Services;

use App\Models\Container;
use App\Models\GameServer;
use App\Models\GameTemplate;
use App\Models\MonitoringMetric;
use App\Services\Agent\AgentClient;
use App\Services\Agent\AgentException;
use Illuminate\Support\Str;
use App\Exceptions\OperationException;

class GameServerService
{
    public const SFTP_IMAGE = 'atmoz/sftp:alpine';

    public function __construct(
        private readonly TraefikService $traefik,
        private readonly AlertService $alerts,
        private readonly SettingsService $settings,
    ) {}

    public function containerNameFor(GameServer $server): string
    {
        return $server->container_name ?: 'cp-game-'.substr(str_replace('-', '', $server->id), 0, 12);
    }

    public function volumeNameFor(GameServer $server): string
    {
        return $server->volume_name ?: 'cp-game-'.$server->id.'-data';
    }

    public function sftpContainerNameFor(GameServer $server): string
    {
        return $server->sftp_container_name ?: 'cp-sftp-'.substr(str_replace('-', '', $server->id), 0, 12);
    }

    public function generateSftpUsername(string $name, string $slug): string
    {
        $base = strtolower(preg_replace('/[^a-zA-Z0-9]/', '', $slug ?: $name) ?? 'server');

        return substr(($base ?: 'server').'_'.bin2hex(random_bytes(2)), 0, 24);
    }

    /**
     * Create/recreate the game container and its SFTP sidecar. Data in the named
     * volume persists unless the caller explicitly removes the volume.
     */
    public function provision(GameServer $server): void
    {
        $server->loadMissing(['node', 'template']);
        $template = $server->template;
        $node = $server->node;
        if (! $template) {
            throw new OperationException('Game template is missing.');
        }
        if (! $node || ! $node->isHealthy()) {
            throw new OperationException('The selected node is not online or is in maintenance mode.');
        }
        if (! $node->hasRole('game') && ! $node->hasRole('general')) {
            throw new OperationException("Node {$node->name} does not have the game or general role.");
        }

        $agent = AgentClient::for($node);
        $containerName = $this->containerNameFor($server);
        $volumeName = $this->volumeNameFor($server);
        $sftpName = $this->sftpContainerNameFor($server);
        $server->update([
            'container_name' => $containerName,
            'volume_name' => $volumeName,
            'sftp_container_name' => $sftpName,
            'status' => 'installing',
            'install_status' => 'installing',
            'last_error' => null,
        ]);

        try {
            foreach ([$containerName, $sftpName] as $name) {
                try {
                    $agent->removeContainer($name, true);
                } catch (AgentException $e) {
                    if ($e->status !== 404) {
                        throw $e;
                    }
                }
            }

            $agent->runContainer($this->gameSpec($server), 900);
            if ($server->sftp_username && $server->sftp_password && $server->sftp_port) {
                $agent->runContainer($this->sftpSpec($server), 300);
            } else {
                $sftpName = '';
            }

            // Wait for the primary container to stay up; installers such as itzg/minecraft-server
            // stay in the running state while downloading server software.
            $deadline = now()->addSeconds(240);
            $sftpName = $sftpName ?: null;
            while (true) {
                $status = $agent->containerStatus($containerName, 10);
                $state = $status['state'] ?? 'unknown';
                $health = $status['health'] ?? null;
                if (in_array($state, ['exited', 'dead'], true)) {
                    $logs = '';
                    try {
                        $logs = Str::limit($agent->logs($containerName, 80, false), 1500);
                    } catch (\Throwable) {
                    }
                    throw new OperationException("Game server container exited during install (exit code ".($status['exitCode'] ?? '?').'): '.$logs);
                }
                if ($health === 'unhealthy') {
                    throw new OperationException('Game server container is marked unhealthy by Docker.');
                }
                $sftpOk = true;
                if ($sftpName) {
                    try {
                        $sftpStatus = $agent->containerStatus($sftpName, 10);
                        $sftpOk = (bool) ($sftpStatus['running'] ?? false);
                    } catch (\Throwable) {
                        $sftpOk = false;
                    }
                }
                if ($state === 'running' && $sftpOk && now()->greaterThan($deadline->copy()->subSeconds(238))) {
                    break;
                }
                if ($state === 'running' && $sftpOk && $status['startedAt'] && now()->diffInSeconds(\Illuminate\Support\Carbon::parse($status['startedAt'])) >= 3) {
                    break;
                }
                if (now()->greaterThan($deadline)) {
                    throw new OperationException('Game server did not reach the running state in time.');
                }
                sleep(1);
            }

            $server->update([
                'status' => 'running',
                'install_status' => 'installed',
                'host_port' => $server->host_port ?: $server->port,
                'sftp_container_name' => $sftpName,
                'last_status_at' => now(),
                'last_error' => null,
            ]);
            Container::updateOrCreate(
                ['node_id' => $node->id, 'name' => $containerName],
                [
                    'game_server_id' => $server->id,
                    'image' => $server->image,
                    'status' => 'running',
                    'state' => 'running',
                    'ports' => array_merge([['container' => $server->port, 'host' => $server->host_port ?: $server->port, 'protocol' => $template->protocol]]),
                    'last_seen_at' => now(),
                ],
            );
            $this->alerts->resolve('game_server_failed', $server);
            ActivityLogger::log('game.provisioned', "Game server {$server->name} is running", $server, ['template' => $template->slug, 'image' => $server->image, 'port' => $server->port]);
        } catch (\Throwable $e) {
            foreach (array_filter([$containerName, $sftpName]) as $name) {
                try {
                    $agent->removeContainer($name, true);
                } catch (\Throwable) {
                }
            }
            $server->update(['status' => 'error', 'install_status' => 'failed', 'last_error' => Str::limit($e->getMessage(), 1500), 'last_status_at' => now()]);
            $this->alerts->raise('game_server_failed', 'critical', "Game server failed: {$server->name}", Str::limit($e->getMessage(), 300), $server);
            ActivityLogger::log('game.failed', "Game server {$server->name} failed: ".Str::limit($e->getMessage(), 200), $server);
            throw $e;
        }
    }

    /** @return array<string, string> */
    public function resolvedVariables(GameServer $server): array
    {
        $template = $server->template;
        $values = [];
        foreach (($template?->variables ?? []) as $variable) {
            if (! empty($variable['key'])) {
                $values[$variable['key']] = (string) ($variable['default'] ?? '');
            }
        }
        foreach (($server->variables ?? []) as $key => $value) {
            if (is_string($key) && preg_match('/^[A-Z0-9_]{1,64}$/', $key) && is_scalar($value)) {
                $values[$key] = (string) $value;
            }
        }

        return $values;
    }

    public function gameSpec(GameServer $server): array
    {
        $template = $server->template;
        $protocol = $template->protocol ?: 'tcp';
        $protocols = $protocol === 'both' ? ['tcp', 'udp'] : [$protocol];
        $ports = [];
        $hostPort = (int) ($server->host_port ?: $server->port);
        foreach ($protocols as $proto) {
            $ports[] = ['container' => (int) $server->port, 'host' => $hostPort, 'protocol' => $proto];
        }
        foreach (($server->additional_ports ?? []) as $extra) {
            if (! empty($extra['port'])) {
                $extraProto = ($extra['protocol'] ?? 'tcp') === 'both' ? ['tcp', 'udp'] : [$extra['protocol'] ?? 'tcp'];
                foreach ($extraProto as $proto) {
                    $ports[] = ['container' => (int) $extra['port'], 'host' => (int) ($extra['host_port'] ?? $extra['port']), 'protocol' => $proto];
                }
            }
        }

        $env = $this->resolvedVariables($server);
        // Common environment aliases expected by popular game images.
        if (! isset($env['SERVER_PORT'])) {
            $env['SERVER_PORT'] = (string) $server->port;
        }
        if (! isset($env['PORT'])) {
            $env['PORT'] = (string) $server->port;
        }
        if ($server->max_players && ! isset($env['MAX_PLAYERS'])) {
            $env['MAX_PLAYERS'] = (string) $server->max_players;
        }

        $startup = trim((string) ($server->startup_command ?? $template->startup_command ?? ''));
        $volumeTarget = $server->working_dir ?: ($template->working_dir ?: '/data');
        if (! str_starts_with($volumeTarget, '/') || str_contains($volumeTarget, '..')) {
            $volumeTarget = '/data';
        }

        return [
            'name' => $this->containerNameFor($server),
            'image' => (string) $server->image,
            'env' => $env,
            'labels' => [
                'cloud-panel.role' => 'game',
                'cloud-panel.game_server_id' => $server->id,
                'cloud-panel.template' => $template->slug,
                'traefik.enable' => 'false',
            ],
            'cmd' => $startup !== '' ? ['/bin/sh', '-c', $startup] : null,
            'workingDir' => $volumeTarget,
            'cpuLimit' => (float) $server->cpu_limit,
            'memoryLimitMb' => (int) $server->memory_limit_mb,
            'storageLimitMb' => (int) $server->disk_limit_mb,
            'ports' => $ports,
            'network' => $this->traefik->network(),
            'networkAliases' => [$this->containerNameFor($server)],
            'restartPolicy' => 'unless-stopped',
            'healthcheck' => null,
            'volumes' => [['name' => $this->volumeNameFor($server), 'target' => $volumeTarget]],
            'tty' => true,
            'openStdin' => true,
        ];
    }

    public function sftpSpec(GameServer $server): array
    {
        $user = (string) $server->sftp_username;
        $pass = (string) $server->sftp_password;
        $volumeTarget = $server->working_dir ?: ($server->template?->working_dir ?: '/data');

        return [
            'name' => $this->sftpContainerNameFor($server),
            'image' => self::SFTP_IMAGE,
            'labels' => [
                'cloud-panel.role' => 'sftp',
                'cloud-panel.game_server_id' => $server->id,
                'traefik.enable' => 'false',
            ],
            // atmoz/sftp reads users from command arguments: user:pass:uid:gid
            'cmd' => ["{$user}:{$pass}:1000:1000"],
            'workingDir' => null,
            'cpuLimit' => 0.25,
            'memoryLimitMb' => 128,
            'storageLimitMb' => null,
            'ports' => [['container' => 22, 'host' => (int) $server->sftp_port, 'protocol' => 'tcp']],
            'network' => $this->traefik->network(),
            'networkAliases' => [$this->sftpContainerNameFor($server)],
            'restartPolicy' => 'unless-stopped',
            'healthcheck' => null,
            'volumes' => [['name' => $this->volumeNameFor($server), 'target' => "/home/{$user}"]],
        ];
    }

    public function action(GameServer $server, string $action): GameServer
    {
        $node = $server->node;
        if (! $node || ! $node->isHealthy()) {
            throw new OperationException('The game server node is not available.');
        }
        $agent = AgentClient::for($node);
        $container = $this->containerNameFor($server);
        $sftp = $server->sftp_container_name;

        try {
            if ($action === 'start') {
                $agent->containerAction($container, 'start');
                if ($sftp) {
                    try {
                        $agent->containerAction($sftp, 'start');
                    } catch (AgentException) {
                    }
                }
                $server->update(['status' => 'running', 'last_status_at' => now()]);
            } elseif ($action === 'stop') {
                try {
                    $agent->containerAction($container, 'stop', 30);
                } catch (AgentException $e) {
                    if ($e->status !== 404) {
                        throw $e;
                    }
                }
                if ($sftp) {
                    try {
                        $agent->containerAction($sftp, 'stop', 15);
                    } catch (AgentException) {
                    }
                }
                $server->update(['status' => 'offline', 'last_status_at' => now()]);
            } elseif ($action === 'restart') {
                $agent->containerAction($container, 'restart', 30);
                $server->update(['status' => 'running', 'last_status_at' => now()]);
            } elseif ($action === 'kill') {
                $agent->containerAction($container, 'kill');
                if ($sftp) {
                    try {
                        $agent->containerAction($sftp, 'kill');
                    } catch (AgentException) {
                    }
                }
                $server->update(['status' => 'offline', 'last_status_at' => now()]);
            } else {
                throw new OperationException('Unsupported game server action.');
            }
        } catch (AgentException $e) {
            throw new OperationException($e->status === 404 ? 'The game server container does not exist. Run reinstall to recreate it.' : $e->getMessage());
        }
        ActivityLogger::log('game.'.$action, "Game server {$server->name}: {$action}", $server);

        return $server->fresh();
    }

    public function sendCommand(GameServer $server, string $command): void
    {
        $node = $server->node;
        if (! $node || ! $node->isHealthy()) {
            throw new OperationException('The game server node is not available.');
        }
        try {
            AgentClient::for($node)->sendStdin($this->containerNameFor($server), $command);
        } catch (AgentException $e) {
            throw new OperationException($e->status === 409 ? $e->getMessage() : 'Unable to send command: '.$e->getMessage());
        }
        ActivityLogger::log('game.command', "Command sent to {$server->name}", $server, ['command' => Str::limit($command, 120)]);
    }

    /** Remove containers and optionally the data volume. */
    public function destroy(GameServer $server, bool $removeVolume = true): void
    {
        $node = $server->node;
        if ($node) {
            $agent = AgentClient::for($node);
            foreach (array_filter([$this->containerNameFor($server), $server->sftp_container_name]) as $name) {
                try {
                    $agent->removeContainer($name, true);
                } catch (AgentException $e) {
                    if ($e->status !== 404) {
                        throw $e;
                    }
                }
                Container::where('node_id', $node->id)->where('name', $name)->delete();
            }
            if ($removeVolume) {
                try {
                    $agent->removeVolume($this->volumeNameFor($server));
                } catch (AgentException $e) {
                    throw new OperationException('Containers removed, but data volume deletion failed: '.$e->getMessage());
                }
            }
        }
        ActivityLogger::log('game.deleted', "Game server {$server->name} deleted", $server, ['volume_removed' => $removeVolume]);
        $server->delete();
    }

    public function refreshStatus(GameServer $server): void
    {
        $node = $server->node;
        if (! $node || ! $node->isHealthy()) {
            if ($server->status === 'running') {
                $server->update(['status' => 'error', 'last_error' => 'Node unavailable', 'last_status_at' => now()]);
            }

            return;
        }
        $agent = AgentClient::for($node);
        $name = $this->containerNameFor($server);
        try {
            $status = $agent->containerStatus($name);
            $state = (string) ($status['state'] ?? 'unknown');
            $newStatus = match ($state) {
                'running' => 'running',
                'restarting' => 'starting',
                'paused' => 'offline',
                'created' => 'offline',
                default => $server->install_status === 'installed' ? 'offline' : 'error',
            };
            $update = ['status' => $newStatus, 'last_status_at' => now()];
            if ($newStatus === 'running') {
                $update['last_error'] = null;
                $this->alerts->resolve('game_server_failed', $server);
                $stats = $agent->stats($name);
                MonitoringMetric::insert([
                    ['game_server_id' => $server->id, 'metric' => 'cpu_percent', 'value' => (float) ($stats['cpu_percent'] ?? 0), 'unit' => '%', 'recorded_at' => now()],
                    ['game_server_id' => $server->id, 'metric' => 'memory_used_mb', 'value' => (float) ($stats['memory_usage_mb'] ?? 0), 'unit' => 'MB', 'recorded_at' => now()],
                ]);
                $this->refreshPlayers($server, $agent, $update);
            } elseif ($state === 'exited' && $server->install_status === 'installed' && $server->status === 'running') {
                $update['status'] = 'offline';
            }
            $server->update($update);
        } catch (AgentException $e) {
            if ($e->status === 404) {
                $server->update(['status' => 'error', 'last_error' => 'Container missing; run reinstall.', 'last_status_at' => now()]);
            }
        }
    }

    protected function refreshPlayers(GameServer $server, AgentClient $agent, array &$update): void
    {
        $template = $server->template;
        if (! $template?->supports_players || ! $template->supports_rcon) {
            return;
        }
        if (! str_starts_with((string) $server->image, 'itzg/minecraft-server')) {
            return;
        }
        $variables = $this->resolvedVariables($server);
        if (strtoupper($variables['ENABLE_RCON'] ?? 'TRUE') !== 'TRUE') {
            return;
        }
        try {
            $result = $agent->exec($this->containerNameFor($server), ['rcon-cli', 'list'], ['RCON_PASSWORD' => (string) ($variables['RCON_PASSWORD'] ?? '')], null, 5000, 15);
            if (($result['exit_code'] ?? 1) === 0 && preg_match('/There are (\d+) of a max(?: of)? (\d+) players online/i', (string) $result['stdout'], $m)) {
                $update['player_count'] = (int) $m[1];
                $update['max_players'] = (int) $m[2];
            }
        } catch (\Throwable) {
            // Player queries are best-effort and depend on RCON being ready.
        }
    }
}
