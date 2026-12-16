<?php

namespace App\Services;

use App\Exceptions\OperationException;
use App\Models\DatabaseInstance;
use App\Models\GameServer;
use App\Models\Node;
use App\Models\Project;

/**
 * Allocates and validates the public host port that exposes a project directly
 * on http://<node-public-ip>:<port>, independently of Traefik domain routing.
 */
class ProjectPortService
{
    public const MIN_PORT = 1024;
    public const MAX_PORT = 65535;
    public const AUTO_MIN = 10000;
    public const AUTO_MAX = 19999;

    public function __construct(
        private readonly SettingsService $settings,
        private readonly HostPortService $hostPorts,
    ) {}

    /**
     * @param  string[]  $ignoreContainers  containers belonging to the workload being (re)deployed
     */
    public function allocate(?Node $node = null, ?string $ignoreProjectId = null, array $ignoreContainers = []): int
    {
        $used = $this->usedPorts($node, $ignoreProjectId, $ignoreContainers);

        for ($i = 0; $i < 4000; $i++) {
            $candidate = random_int(self::AUTO_MIN, self::AUTO_MAX);
            if (! isset($used[$candidate])) {
                return $candidate;
            }
        }

        // Fall back to scanning a wider range before giving up.
        for ($candidate = self::AUTO_MAX + 1; $candidate <= 60000; $candidate++) {
            if (! isset($used[$candidate])) {
                return $candidate;
            }
        }

        throw new OperationException('No free public port could be allocated. Enter one manually.');
    }

    /**
     * @param  string[]  $ignoreContainers  containers belonging to the workload being (re)deployed
     */
    public function assertAvailable(int $port, ?Node $node = null, ?string $ignoreProjectId = null, array $ignoreContainers = []): void
    {
        if ($port < self::MIN_PORT || $port > self::MAX_PORT) {
            throw new OperationException('Public port must be between '.self::MIN_PORT.' and '.self::MAX_PORT.'.');
        }

        $used = $this->usedPorts($node, $ignoreProjectId, $ignoreContainers);
        if (isset($used[$port])) {
            throw new OperationException("Port {$port} is already used by {$used[$port]}.");
        }
    }

    /**
     * @param  string[]  $ignoreContainers
     * @return array<int, string> Map of host port => description of the workload using it.
     */
    protected function usedPorts(?Node $node = null, ?string $ignoreProjectId = null, array $ignoreContainers = []): array
    {
        $used = [];

        $projects = Project::query()
            ->when($ignoreProjectId, fn ($q) => $q->where('id', '!=', $ignoreProjectId))
            ->get(['id', 'name', 'node_id', 'host_port', 'expose_host_port', 'sftp_port']);

        foreach ($projects as $project) {
            if ($project->host_port && $project->expose_host_port !== false) {
                $used[(int) $project->host_port] ??= "project {$project->name}";
            }
            if ($project->sftp_port) {
                $used[(int) $project->sftp_port] ??= "project {$project->name} SFTP";
            }
        }

        $games = GameServer::query()
            ->when($node, fn ($q) => $q->where('node_id', $node->id))
            ->get(['id', 'name', 'port', 'host_port', 'sftp_port', 'additional_ports']);

        foreach ($games as $game) {
            $gamePorts = [$game->port, $game->host_port, $game->sftp_port];
            foreach (($game->additional_ports ?? []) as $extra) {
                if (is_array($extra)) {
                    $gamePorts[] = $extra['host_port'] ?? null;
                    $gamePorts[] = $extra['port'] ?? null;
                }
            }
            foreach ($gamePorts as $port) {
                if ($port) {
                    $used[(int) $port] ??= "game server {$game->name}";
                }
            }
        }

        $databases = DatabaseInstance::query()
            ->whereNotNull('public_port')
            ->when($node, fn ($q) => $q->where('node_id', $node->id))
            ->get(['id', 'name', 'public_port']);

        foreach ($databases as $database) {
            if ($database->public_port) {
                $used[(int) $database->public_port] ??= "database {$database->name}";
            }
        }

        // Also respect ports actually published on the node's Docker daemon
        // (including containers created outside the panel) so a freshly allocated
        // public port never collides with a live workload.
        if ($node) {
            $used = $this->hostPorts->merge($used, $this->hostPorts->liveContainerPorts($node, $ignoreContainers));
        }

        return $used;
    }

    public function publicHost(Project $project, ?string $fallback = null): ?string
    {
        $project->loadMissing('node');
        $node = $project->node;
        if ($node && ! empty($node->labels['public_ip'])) {
            return (string) $node->labels['public_ip'];
        }
        $default = $this->settings->get('default_dns_target');
        if (is_string($default) && $default !== '') {
            return $default;
        }
        if ($node?->hostname) {
            return $node->hostname;
        }

        return $fallback ?: null;
    }

    public function directUrl(Project $project, ?string $fallback = null): ?string
    {
        if ($project->expose_host_port === false) {
            return null;
        }
        $port = $project->host_port ? (int) $project->host_port : null;
        $host = $this->publicHost($project, $fallback);
        if (! $port || ! $host) {
            return null;
        }

        return 'http://'.$host.':'.$port;
    }
}
