<?php

namespace App\Services;

use App\Models\Container;
use App\Models\MonitoringMetric;
use App\Models\Node;
use App\Services\Agent\AgentClient;
use App\Services\Agent\AgentException;
use Illuminate\Support\Carbon;

class NodeService
{
    public function __construct(private readonly AlertService $alerts, private readonly SettingsService $settings) {}

    /**
     * Poll the agent for health and real host metrics, persist them and manage
     * online/offline alerts. Returns true when the node is reachable.
     */
    public function heartbeat(Node $node, bool $syncContainers = false): bool
    {
        $agent = AgentClient::for($node);
        try {
            $health = $agent->health(8);
            $metrics = $agent->metrics(12);
        } catch (AgentException $e) {
            $this->markOffline($node, $e->getMessage());

            return false;
        }

        $now = now();
        $memoryTotal = (int) round(((float) ($metrics['memory_total_mb'] ?? 0)));
        $diskTotalMb = (int) round(((float) ($metrics['disk_total_gb'] ?? 0)) * 1024);
        $node->update([
            'status' => 'online',
            'hostname' => $metrics['hostname'] ?? $node->hostname,
            'agent_version' => $health['version'] ?? $node->agent_version,
            'cpu_cores' => (int) ($metrics['cpu_cores'] ?? $node->cpu_cores ?? 0) ?: null,
            'memory_total_mb' => $memoryTotal ?: $node->memory_total_mb,
            'disk_total_mb' => $diskTotalMb ?: $node->disk_total_mb,
            'metrics' => [
                'cpu_percent' => (float) ($metrics['cpu_percent'] ?? 0),
                'memory_used_mb' => (float) ($metrics['memory_used_mb'] ?? 0),
                'memory_total_mb' => (float) $memoryTotal,
                'disk_used_gb' => (float) ($metrics['disk_used_gb'] ?? 0),
                'disk_total_gb' => (float) ($metrics['disk_total_gb'] ?? 0),
                'network_rx_bytes' => (float) ($metrics['network_rx_bytes'] ?? 0),
                'network_tx_bytes' => (float) ($metrics['network_tx_bytes'] ?? 0),
                'load_average' => $metrics['load_average'] ?? [0, 0, 0],
                'containers_running' => (int) ($metrics['containers_running'] ?? 0),
                'containers_total' => (int) ($metrics['containers_total'] ?? 0),
                'docker_connected' => (bool) ($metrics['docker_connected'] ?? true),
                'uptime_seconds' => (int) ($metrics['uptime_seconds'] ?? 0),
                'collected_at' => $metrics['collected_at'] ?? $now->toIso8601String(),
            ],
            'last_heartbeat_at' => $now,
        ]);

        \App\Models\NodeAgent::updateOrCreate(
            ['node_id' => $node->id, 'name' => 'primary'],
            ['token_hash' => hash('sha256', (string) $node->agent_token), 'version' => $health['version'] ?? null, 'last_seen_at' => $now, 'revoked_at' => null, 'metadata' => ['agent_url' => $node->agent_url]],
        );

        $this->recordMetrics($node, $metrics, $now);
        $this->alerts->resolve('node_down', $node);
        $this->checkThresholds($node, $metrics);

        if ($syncContainers) {
            $this->syncContainers($node, $agent);
        }

        return true;
    }

    protected function markOffline(Node $node, string $reason): void
    {
        if ($node->status !== 'offline') {
            $node->update(['status' => 'offline']);
        }
        if (! $node->maintenance_mode) {
            $this->alerts->raise('node_down', 'critical', "Node offline: {$node->name}", "The agent at {$node->agent_url} is not responding: ".mb_substr($reason, 0, 200), $node, ['agent_url' => $node->agent_url]);
        }
    }

    /** Mark nodes offline when their heartbeat is stale (run every minute). */
    public function markStaleNodesOffline(): int
    {
        $offlineAfter = max(30, (int) $this->settings->get('agent_offline_after', config('panel.agent_offline_after', 90)));
        $cutoff = now()->subSeconds($offlineAfter);
        $count = 0;
        foreach (Node::where('status', 'online')->get() as $node) {
            if (! $node->last_heartbeat_at || $node->last_heartbeat_at->lt($cutoff)) {
                $this->markOffline($node, "No heartbeat since ".($node->last_heartbeat_at?->toDateTimeString() ?? 'never'));
                $count++;
            }
        }

        return $count;
    }

    protected function recordMetrics(Node $node, array $metrics, Carbon $now): void
    {
        $memTotal = max(1, (float) ($metrics['memory_total_mb'] ?? 1));
        $memUsed = (float) ($metrics['memory_used_mb'] ?? 0);
        $diskTotal = max(0.001, (float) ($metrics['disk_total_gb'] ?? 0.001));
        $diskUsed = (float) ($metrics['disk_used_gb'] ?? 0);
        $rows = [
            ['metric' => 'cpu_percent', 'value' => (float) ($metrics['cpu_percent'] ?? 0), 'unit' => '%'],
            ['metric' => 'memory_percent', 'value' => min(100, $memUsed / $memTotal * 100), 'unit' => '%'],
            ['metric' => 'memory_used_mb', 'value' => $memUsed, 'unit' => 'MB'],
            ['metric' => 'disk_percent', 'value' => min(100, $diskUsed / $diskTotal * 100), 'unit' => '%'],
            ['metric' => 'disk_used_gb', 'value' => $diskUsed, 'unit' => 'GB'],
            ['metric' => 'network_rx_bytes', 'value' => (float) ($metrics['network_rx_bytes'] ?? 0), 'unit' => 'bytes'],
            ['metric' => 'network_tx_bytes', 'value' => (float) ($metrics['network_tx_bytes'] ?? 0), 'unit' => 'bytes'],
        ];
        $insert = [];
        foreach ($rows as $row) {
            $insert[] = [
                'node_id' => $node->id,
                'metric' => $row['metric'],
                'value' => $row['value'],
                'unit' => $row['unit'],
                'recorded_at' => $now,
            ];
        }
        MonitoringMetric::insert($insert);
    }

    protected function checkThresholds(Node $node, array $metrics): void
    {
        $cpu = (float) ($metrics['cpu_percent'] ?? 0);
        $memTotal = max(1, (float) ($metrics['memory_total_mb'] ?? 1));
        $memPercent = ((float) ($metrics['memory_used_mb'] ?? 0)) / $memTotal * 100;
        $diskTotal = max(0.001, (float) ($metrics['disk_total_gb'] ?? 0.001));
        $diskPercent = ((float) ($metrics['disk_used_gb'] ?? 0)) / $diskTotal * 100;

        $cpuLimit = (float) $this->settings->get('alert_cpu_threshold', 90);
        $memLimit = (float) $this->settings->get('alert_memory_threshold', 90);
        $diskLimit = (float) $this->settings->get('alert_disk_threshold', 85);

        if ($cpu >= $cpuLimit) {
            $this->alerts->raise('high_cpu', 'warning', "High CPU usage on {$node->name}", sprintf('CPU usage is %.1f%% (threshold %.0f%%).', $cpu, $cpuLimit), $node, ['cpu_percent' => $cpu]);
        } else {
            $this->alerts->resolve('high_cpu', $node);
        }
        if ($memPercent >= $memLimit) {
            $this->alerts->raise('high_memory', 'warning', "High memory usage on {$node->name}", sprintf('Memory usage is %.1f%% (threshold %.0f%%).', $memPercent, $memLimit), $node, ['memory_percent' => $memPercent]);
        } else {
            $this->alerts->resolve('high_memory', $node);
        }
        if ($diskPercent >= $diskLimit) {
            $this->alerts->raise('disk_capacity', 'warning', "Disk capacity warning on {$node->name}", sprintf('Disk usage is %.1f%% (threshold %.0f%%).', $diskPercent, $diskLimit), $node, ['disk_percent' => $diskPercent]);
        } else {
            $this->alerts->resolve('disk_capacity', $node);
        }
    }

    /** Pull the live container list from an agent and reconcile the containers table. */
    public function syncContainers(Node $node, ?AgentClient $agent = null): array
    {
        $agent ??= AgentClient::for($node);
        $remote = $agent->listContainers(true);
        $seen = [];
        foreach ($remote as $c) {
            $name = (string) ($c['name'] ?? '');
            if ($name === '') {
                continue;
            }
            $seen[] = $name;
            $state = (string) ($c['state'] ?? 'unknown');
            $status = match ($state) {
                'running' => 'running',
                'restarting' => 'restarting',
                'paused' => 'paused',
                'exited', 'dead' => 'exited',
                default => 'stopped',
            };
            $existing = Container::where('node_id', $node->id)->where('name', $name)->first();
            $attributes = [
                'docker_id' => $c['id'] ?? null,
                'image' => $c['image'] ?? null,
                'status' => $status,
                'state' => $state,
                'ports' => $c['ports'] ?? [],
                'last_seen_at' => now(),
            ];
            if ($existing) {
                $existing->update($attributes);
            } else {
                Container::create(array_merge($attributes, [
                    'node_id' => $node->id,
                    'name' => $name,
                    'project_id' => $this->matchProjectId($c['labels'] ?? []),
                ]));
            }
        }
        if ($seen !== []) {
            Container::where('node_id', $node->id)->whereNotIn('name', $seen)->update(['status' => 'stopped', 'state' => 'missing', 'last_seen_at' => now()]);
        }

        return $remote;
    }

    protected function matchProjectId(array $labels): ?string
    {
        $projectId = $labels['cloud-panel.project'] ?? null;
        if (is_string($projectId) && \App\Models\Project::whereKey($projectId)->exists()) {
            return $projectId;
        }

        return null;
    }
}
