<?php

namespace App\Services;

use App\Exceptions\OperationException;
use App\Models\DatabaseInstance;
use App\Models\GameServer;
use App\Models\Node;
use App\Models\Project;
use App\Services\Agent\AgentClient;

/**
 * Detects public host ports occupied on a node and allocates free ones.
 *
 * Ports are reserved in the panel database, but Docker only cares about what is
 * actually bound on the daemon. Containers started outside the panel (or left
 * over from an earlier installation) are therefore merged into the used-port
 * map through the node agent so new workloads never collide with them.
 */
class HostPortService
{
    /**
     * @param  string[]  $ignoreContainers  container names that belong to the workload being (re)provisioned
     * @return array<int, string> host port => description of the workload using it
     */
    public function usedPorts(Node $node, ?string $ignoreGameServerId = null, array $ignoreContainers = []): array
    {
        return $this->merge(
            $this->databasePorts($node, $ignoreGameServerId),
            $this->liveContainerPorts($node, $ignoreContainers),
        );
    }

    /** @return array<int, string> */
    public function databasePorts(Node $node, ?string $ignoreGameServerId = null): array
    {
        $used = [];

        $servers = GameServer::where('node_id', $node->id)
            ->when($ignoreGameServerId, fn ($query) => $query->where('id', '!=', $ignoreGameServerId))
            ->get(['id', 'name', 'port', 'host_port', 'sftp_port', 'additional_ports']);
        foreach ($servers as $server) {
            $primary = (int) ($server->host_port ?: $server->port);
            if ($primary > 0) {
                $used[$primary] ??= "game server {$server->name}";
            }
            if ($server->sftp_port) {
                $used[(int) $server->sftp_port] ??= "game server {$server->name} SFTP";
            }
            foreach (($server->additional_ports ?? []) as $extra) {
                if (! is_array($extra)) {
                    continue;
                }
                $extraPort = (int) ($extra['host_port'] ?? $extra['port'] ?? 0);
                if ($extraPort > 0) {
                    $label = ! empty($extra['purpose']) ? " ({$extra['purpose']})" : '';
                    $used[$extraPort] ??= "game server {$server->name}{$label}";
                }
            }
        }

        foreach (Project::where('node_id', $node->id)->get(['name', 'host_port', 'sftp_port']) as $project) {
            if ($project->host_port) {
                $used[(int) $project->host_port] ??= "project {$project->name}";
            }
            if ($project->sftp_port) {
                $used[(int) $project->sftp_port] ??= "project {$project->name} SFTP";
            }
        }

        foreach (DatabaseInstance::where('node_id', $node->id)->whereNotNull('public_port')->get(['name', 'public_port']) as $database) {
            if ($database->public_port) {
                $used[(int) $database->public_port] ??= "database {$database->name}";
            }
        }

        return $used;
    }

    /**
     * Host ports published by containers that are currently active on the node's
     * Docker daemon, including containers the panel did not create.
     *
     * @param  string[]  $ignoreContainers
     * @return array<int, string>
     */
    public function liveContainerPorts(Node $node, array $ignoreContainers = []): array
    {
        try {
            $containers = AgentClient::for($node)->listContainers(true, 10);
        } catch (\Throwable) {
            // Best effort: if the node cannot be queried we still have the panel records.
            return [];
        }
        if (! is_array($containers)) {
            return [];
        }

        $used = [];
        foreach ($containers as $container) {
            if (! is_array($container)) {
                continue;
            }
            $state = (string) ($container['state'] ?? '');
            if (! in_array($state, ['running', 'paused', 'restarting'], true)) {
                continue;
            }
            $names = array_values(array_filter(array_map('strval', array_merge(
                [is_string($container['name'] ?? null) ? $container['name'] : ''],
                is_array($container['names'] ?? null) ? $container['names'] : [],
            ))));
            if ($ignoreContainers !== [] && array_intersect($names, $ignoreContainers) !== []) {
                continue;
            }
            $name = $names[0] ?? 'unknown';
            foreach ((array) ($container['ports'] ?? []) as $port) {
                if (! is_array($port)) {
                    continue;
                }
                $hostPort = (int) ($port['host'] ?? $port['public'] ?? 0);
                if ($hostPort >= 1 && $hostPort <= 65535) {
                    $used[$hostPort] ??= "container {$name}";
                }
            }
        }

        return $used;
    }

    /**
     * @param  array<int|string, string>  ...$sets
     * @return array<int, string>
     */
    public function merge(array ...$sets): array
    {
        $used = [];
        foreach ($sets as $set) {
            foreach ($set as $port => $owner) {
                $used[(int) $port] ??= (string) $owner;
            }
        }
        ksort($used);

        return $used;
    }

    /**
     * Allocate a free public host port, preferring the requested/default port when it is free.
     *
     * @param  array<int, string>  $used
     */
    public function allocate(array &$used, int $preferred): int
    {
        if ($preferred >= 1024 && $preferred <= 65535 && ! isset($used[$preferred])) {
            $used[$preferred] = 'this game server';

            return $preferred;
        }

        foreach ([[30000, 39999], [25000, 29999], [40000, 50000]] as [$min, $max]) {
            for ($i = 0; $i < 800; $i++) {
                $candidate = random_int($min, $max);
                if (! isset($used[$candidate])) {
                    $used[$candidate] = 'this game server';

                    return $candidate;
                }
            }
        }

        throw new OperationException('No free public port could be allocated on this node. Enter one manually.');
    }

    /** @param array<int, string> $used */
    public function allocateSftp(array &$used): int
    {
        for ($i = 0; $i < 500; $i++) {
            $candidate = random_int(2022, 2999);
            if (! isset($used[$candidate])) {
                $used[$candidate] = 'this game server SFTP';

                return $candidate;
            }
        }

        throw new OperationException('No free SFTP port could be allocated. Enter one manually.');
    }
}
