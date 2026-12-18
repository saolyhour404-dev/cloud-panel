<?php

namespace App\Services;

use App\Models\Container;
use App\Models\GameServer;
use App\Models\GameTemplate;
use App\Models\MonitoringMetric;
use App\Models\Node;
use App\Services\Agent\AgentClient;
use App\Services\Agent\AgentException;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Str;
use App\Exceptions\OperationException;

class GameServerService
{
    public const SFTP_IMAGE = 'atmoz/sftp:alpine';

    public function __construct(
        private readonly TraefikService $traefik,
        private readonly AlertService $alerts,
        private readonly SettingsService $settings,
        private readonly HostPortService $hostPorts,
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

            // Remember the previously published ports so firewall rules for ports
            // that get reassigned below can be cleaned up after the restart.
            $previousPorts = $this->firewallPorts($server);

            // Another container on the node (for example a Minecraft server started
            // outside the panel) may already publish one of the ports recorded for
            // this server. Move our ports before Docker rejects the bind.
            $this->ensureHostPortsAvailable($server, $node);

            $attempts = 0;
            while (true) {
                try {
                    $agent->runContainer($this->gameSpec($server), 900);
                    break;
                } catch (AgentException $e) {
                    if (! $this->isPortConflict($e)) {
                        throw $e;
                    }
                    $attempts++;
                    if ($attempts > 3) {
                        throw new OperationException('No free public port could be bound for this game server: '.$e->getMessage());
                    }
                    // The container list did not show the conflict (race or a host
                    // process); move the offending port(s) and try again.
                    $conflictPorts = $this->conflictPorts($e->getMessage());
                    if ($this->reassignHostPorts($server, $node, $conflictPorts) === [] && $conflictPorts !== []) {
                        $this->reassignHostPorts($server, $node, []);
                    }
                }
            }

            if ($server->sftp_username && $server->sftp_password && $server->sftp_port) {
                $this->ensureSftpPortAvailable($server, $node);
                $sftpAttempts = 0;
                while (true) {
                    try {
                        $agent->runContainer($this->sftpSpec($server), 300);
                        break;
                    } catch (AgentException $e) {
                        if (! $this->isPortConflict($e)) {
                            throw $e;
                        }
                        $sftpAttempts++;
                        if ($sftpAttempts > 2) {
                            throw new OperationException('No free SFTP port could be bound for this game server: '.$e->getMessage());
                        }
                        $this->reassignSftpPort($server, $node);
                    }
                }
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

            // Open the final public ports in the host firewall (UFW/firewalld) and
            // close rules for any ports that were moved during this provisioning run.
            $this->applyFirewall($server, $node, $agent, $previousPorts);

            $server->update([
                'status' => 'running',
                'install_status' => 'installed',
                'host_port' => $server->host_port ?: $server->port,
                'sftp_container_name' => $sftpName,
                'last_status_at' => now(),
                'last_error' => null,
            ]);
            $recordedPorts = [['container' => (int) $server->port, 'host' => (int) ($server->host_port ?: $server->port), 'protocol' => $template->protocol]];
            foreach (($server->additional_ports ?? []) as $extra) {
                if (is_array($extra) && ! empty($extra['port'])) {
                    $recordedPorts[] = ['container' => (int) $extra['port'], 'host' => (int) ($extra['host_port'] ?? $extra['port']), 'protocol' => $extra['protocol'] ?? 'tcp'];
                }
            }
            Container::updateOrCreate(
                ['node_id' => $node->id, 'name' => $containerName],
                [
                    'game_server_id' => $server->id,
                    'image' => $server->image,
                    'status' => 'running',
                    'state' => 'running',
                    'ports' => $recordedPorts,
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

    /**
     * Public ports this game server publishes on the node (primary protocol(s),
     * extra ports such as RCON/query and the SFTP sidecar).
     *
     * @return array<int, array{port: int, protocol: string}>
     */
    public function firewallPorts(GameServer $server): array
    {
        $server->loadMissing('template');
        $ports = [];
        $add = function (int $port, string $protocol) use (&$ports): void {
            if ($port < 1 || $port > 65535) {
                return;
            }
            $protocols = $protocol === 'both' ? ['tcp', 'udp'] : [$protocol];
            foreach ($protocols as $proto) {
                $proto = in_array($proto, ['tcp', 'udp'], true) ? $proto : 'tcp';
                $ports["{$port}/{$proto}"] = ['port' => $port, 'protocol' => $proto];
            }
        };

        $add((int) ($server->host_port ?: $server->port), (string) ($server->template?->protocol ?: 'tcp'));
        foreach (($server->additional_ports ?? []) as $extra) {
            if (is_array($extra) && ! empty($extra['port'])) {
                $add((int) ($extra['host_port'] ?? $extra['port']), (string) ($extra['protocol'] ?? 'tcp'));
            }
        }
        if ($server->sftp_username && $server->sftp_password && $server->sftp_port) {
            $add((int) $server->sftp_port, 'tcp');
        }

        return array_values($ports);
    }

    /**
     * Open the server's current public ports in the node firewall and revoke
     * rules for ports it no longer uses. Failures are logged and never fail
     * provisioning because Docker publishing may still work without them.
     *
     * @param  array<int, array{port: int, protocol: string}>  $previousPorts
     */
    protected function applyFirewall(GameServer $server, Node $node, AgentClient $agent, array $previousPorts = []): void
    {
        $wanted = $this->firewallPorts($server);
        $wantedKeys = [];
        foreach ($wanted as $entry) {
            $wantedKeys[$entry['port'].'/'.$entry['protocol']] = true;
        }

        $stale = [];
        if ($previousPorts !== []) {
            $used = $this->hostPorts->usedPorts($node, $server->id);
            foreach ($previousPorts as $entry) {
                $key = $entry['port'].'/'.$entry['protocol'];
                if (isset($wantedKeys[$key]) || isset($stale[$key]) || isset($used[$entry['port']])) {
                    continue;
                }
                $stale[$key] = $entry;
            }
        }

        try {
            if ($stale !== []) {
                $agent->firewallRevoke(array_values($stale));
            }
            if ($wanted !== []) {
                $result = $agent->firewallAllow($wanted);
                if (is_array($result) && ($result['managed'] ?? true) === false) {
                    Log::info('Host firewall not updated for game server', [
                        'game_server_id' => $server->id,
                        'ports' => array_keys($wantedKeys),
                        'reason' => $result['message'] ?? null,
                    ]);
                }
            }
        } catch (\Throwable $e) {
            Log::warning('Firewall update failed for game server', [
                'game_server_id' => $server->id,
                'ports' => array_map(fn (array $entry) => $entry['port'].'/'.$entry['protocol'], $wanted),
                'error' => $e->getMessage(),
            ]);
            ActivityLogger::log('game.firewall_failed', "Could not update host firewall rules for {$server->name}: ".Str::limit($e->getMessage(), 200), $server);
        }
    }

    protected function revokeFirewall(GameServer $server, Node $node, AgentClient $agent): void
    {
        $ports = $this->firewallPorts($server);
        if ($ports === []) {
            return;
        }
        $used = $this->hostPorts->usedPorts($node, $server->id);
        $revoke = array_values(array_filter($ports, fn (array $entry) => ! isset($used[$entry['port']])));
        if ($revoke === []) {
            return;
        }
        try {
            $agent->firewallRevoke($revoke);
        } catch (\Throwable $e) {
            Log::warning('Firewall revoke failed for game server', ['game_server_id' => $server->id, 'error' => $e->getMessage()]);
        }
    }

    /** @return int[] Host ports the game container will bind. */
    protected function gameHostPorts(GameServer $server): array
    {
        $ports = [(int) ($server->host_port ?: $server->port)];
        foreach (($server->additional_ports ?? []) as $extra) {
            if (is_array($extra) && ! empty($extra['port'])) {
                $ports[] = (int) ($extra['host_port'] ?? $extra['port']);
            }
        }

        return array_values(array_unique(array_filter($ports, fn (int $port) => $port > 0)));
    }

    /**
     * If a port recorded for this server is already reserved in the panel or
     * published by another container on the node, allocate a free replacement.
     */
    protected function ensureHostPortsAvailable(GameServer $server, Node $node): void
    {
        $ignored = [$this->containerNameFor($server), (string) $server->sftp_container_name];
        $used = $this->hostPorts->merge(
            $this->hostPorts->databasePorts($node, $server->id),
            $this->hostPorts->liveContainerPorts($node, $ignored),
        );
        if ($used === []) {
            return;
        }
        $conflicts = array_values(array_intersect($this->gameHostPorts($server), array_keys($used)));
        if ($conflicts !== []) {
            $this->reassignHostPorts($server, $node, $conflicts);
        }
    }

    /**
     * Replace the occupied host ports recorded on the server with freshly
     * allocated free ports. When $ports is given, only those ports are moved.
     *
     * @param  int[]  $ports
     * @return array<int, array{0: int, 1: int}> List of [old, new] port changes.
     */
    protected function reassignHostPorts(GameServer $server, Node $node, array $ports = []): array
    {
        $oldPrimary = (int) ($server->host_port ?: $server->port);
        $extras = $server->additional_ports ?? [];
        $oldExtras = [];
        foreach ($extras as $index => $extra) {
            if (is_array($extra) && ! empty($extra['port'])) {
                $oldExtras[$index] = (int) ($extra['host_port'] ?? $extra['port']);
            }
        }

        $current = array_values(array_unique(array_merge([$oldPrimary], array_values($oldExtras))));
        $targets = $ports === [] ? $current : array_values(array_intersect($current, $ports));
        if ($targets === []) {
            return [];
        }

        // Reserve everything used elsewhere and every port the server currently
        // holds so replacements always differ from the conflicting ports.
        $ignored = [$this->containerNameFor($server), (string) $server->sftp_container_name];
        $used = $this->hostPorts->merge(
            $this->hostPorts->databasePorts($node, $server->id),
            $this->hostPorts->liveContainerPorts($node, $ignored),
            array_fill_keys($current, 'current server port'),
            $server->sftp_port ? [(int) $server->sftp_port => 'current server SFTP port'] : [],
        );

        $changes = [];
        $update = [];

        if (in_array($oldPrimary, $targets, true)) {
            try {
                $newPrimary = $this->hostPorts->allocate($used, $oldPrimary);
            } catch (OperationException $e) {
                throw new OperationException('Unable to move the game server off occupied port '.$oldPrimary.': '.$e->getMessage());
            }
            $changes[] = [$oldPrimary, $newPrimary];
            $update['host_port'] = $newPrimary;
        }

        $changedExtras = false;
        foreach ($extras as $index => $extra) {
            if (! isset($oldExtras[$index]) || ! in_array($oldExtras[$index], $targets, true)) {
                continue;
            }
            try {
                $newPort = $this->hostPorts->allocate($used, $oldExtras[$index]);
            } catch (OperationException $e) {
                throw new OperationException('Unable to move the game server off occupied port '.$oldExtras[$index].': '.$e->getMessage());
            }
            if ($newPort !== $oldExtras[$index]) {
                $extras[$index]['host_port'] = $newPort;
                $changes[] = [$oldExtras[$index], $newPort];
                $changedExtras = true;
            }
        }
        if ($changedExtras) {
            $update['additional_ports'] = $extras;
        }

        if ($update !== []) {
            $server->update($update);
            ActivityLogger::log('game.ports_reassigned', "Game server {$server->name} moved to free public port(s) because its configured port was already in use", $server, [
                'changes' => array_map(fn (array $change) => ['from' => $change[0], 'to' => $change[1]], $changes),
            ]);
        }

        return $changes;
    }

    protected function ensureSftpPortAvailable(GameServer $server, Node $node): void
    {
        $sftpPort = (int) $server->sftp_port;
        if ($sftpPort <= 0) {
            return;
        }
        $ignored = [$this->containerNameFor($server), (string) $server->sftp_container_name];
        $used = $this->hostPorts->merge(
            $this->hostPorts->databasePorts($node, $server->id),
            $this->hostPorts->liveContainerPorts($node, $ignored),
        );
        if (isset($used[$sftpPort])) {
            $this->reassignSftpPort($server, $node);
        }
    }

    protected function reassignSftpPort(GameServer $server, Node $node): bool
    {
        $old = (int) $server->sftp_port;
        if ($old <= 0) {
            return false;
        }
        $ignored = [$this->containerNameFor($server), (string) $server->sftp_container_name];
        $used = $this->hostPorts->merge(
            $this->hostPorts->databasePorts($node, $server->id),
            $this->hostPorts->liveContainerPorts($node, $ignored),
            array_fill_keys($this->gameHostPorts($server), 'game server port'),
            [$old => 'current SFTP port'],
        );
        $new = $this->hostPorts->allocateSftp($used);
        if ($new === $old) {
            return false;
        }
        $server->update(['sftp_port' => $new]);
        ActivityLogger::log('game.ports_reassigned', "Game server {$server->name} SFTP moved from occupied port {$old} to {$new}", $server, [
            'changes' => [['from' => $old, 'to' => $new]],
        ]);

        return true;
    }

    protected function isPortConflict(AgentException $e): bool
    {
        if ($e->errorCode === 'port_conflict') {
            return true;
        }
        $message = strtolower($e->getMessage());

        return str_contains($message, 'port is already allocated')
            || str_contains($message, 'address already in use')
            || str_contains($message, 'ports are not available')
            || str_contains($message, 'failed to set up container networking');
    }

    /** @return int[] */
    protected function conflictPorts(string $message): array
    {
        if (! preg_match_all('/(?:0\.0\.0\.0|\[::\]|::):(\d{1,5})/', $message, $matches)) {
            return [];
        }

        return array_values(array_unique(array_filter(
            array_map('intval', $matches[1]),
            fn (int $port) => $port >= 1 && $port <= 65535,
        )));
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
                // Ensure rules exist for servers created before firewall automation.
                $this->applyFirewall($server, $node, $agent);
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
            if ($this->isPortConflict($e)) {
                throw new OperationException('The public port is already in use by another service on this node. Reinstall the game server to assign a free public port.');
            }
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
            $this->revokeFirewall($server, $node, $agent);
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
            if ($newStatus !== 'running' && $server->status === 'starting') {
                $update['last_error'] = $state === 'restarting' ? 'Container is restarting.' : null;
            }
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
                // Do not overwrite the real install failure reason when a failed provision
                // already cleaned up the broken container.
                $preserveError = $server->install_status === 'failed'
                    && is_string($server->last_error)
                    && trim($server->last_error) !== '';

                $server->update([
                    'status' => 'error',
                    'last_error' => $preserveError ? $server->last_error : 'Container missing; run reinstall.',
                    'last_status_at' => now(),
                ]);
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
