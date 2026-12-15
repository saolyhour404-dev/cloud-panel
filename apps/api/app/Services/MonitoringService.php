<?php

namespace App\Services;

use App\Models\ActivityLog;
use App\Models\Alert;
use App\Models\Container;
use App\Models\DatabaseInstance;
use App\Models\GameServer;
use App\Models\MonitoringMetric;
use App\Models\Node;
use App\Models\Project;
use App\Models\ProjectDeployment;
use App\Models\SslCertificate;
use App\Services\Agent\AgentClient;
use App\Services\Agent\AgentException;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\DB;

class MonitoringService
{
    public function __construct(private readonly AlertService $alerts, private readonly SettingsService $settings) {}

    public function overview(): array
    {
        $nodes = Node::withCount(['projects', 'gameServers', 'databases'])->orderBy('name')->get();
        $online = $nodes->where('status', 'online');

        $memUsed = 0.0;
        $memTotal = 0.0;
        $diskUsed = 0.0;
        $diskTotal = 0.0;
        $cpuWeighted = 0.0;
        $cpuWeight = 0.0;
        $rx = 0.0;
        $tx = 0.0;
        foreach ($online as $node) {
            $m = $node->metrics ?? [];
            $nodeMemTotal = (float) ($m['memory_total_mb'] ?? $node->memory_total_mb ?? 0);
            $memUsed += (float) ($m['memory_used_mb'] ?? 0);
            $memTotal += $nodeMemTotal;
            $diskUsed += (float) ($m['disk_used_gb'] ?? 0);
            $diskTotal += (float) ($m['disk_total_gb'] ?? 0);
            $weight = max(1, (int) ($node->cpu_cores ?? 1));
            $cpuWeighted += ((float) ($m['cpu_percent'] ?? 0)) * $weight;
            $cpuWeight += $weight;
            $rx += (float) ($m['network_rx_bytes'] ?? 0);
            $tx += (float) ($m['network_tx_bytes'] ?? 0);
        }

        $expiring = SslCertificate::with('domain.project')
            ->whereNotNull('expires_at')
            ->where('expires_at', '<=', now()->addDays((int) $this->settings->get('ssl_expiry_warning_days', 14)))
            ->orderBy('expires_at')->limit(10)->get();

        return [
            'stats' => [
                'projects_total' => Project::count(),
                'applications_running' => Project::where('status', 'running')->count(),
                'game_servers_running' => GameServer::where('status', 'running')->count(),
                'game_servers_total' => GameServer::count(),
                'databases_total' => DatabaseInstance::count(),
                'databases_running' => DatabaseInstance::where('status', 'running')->count(),
                'nodes_online' => $online->count(),
                'nodes_total' => $nodes->count(),
                'domains_active' => \App\Models\Domain::where('status', 'active')->count(),
                'deployments_total' => ProjectDeployment::count(),
            ],
            'usage' => [
                'cpu_percent' => $cpuWeight > 0 ? round($cpuWeighted / $cpuWeight, 1) : 0.0,
                'memory_percent' => $memTotal > 0 ? round($memUsed / $memTotal * 100, 1) : 0.0,
                'memory_used_mb' => round($memUsed, 1),
                'memory_total_mb' => round($memTotal, 1),
                'disk_percent' => $diskTotal > 0 ? round($diskUsed / $diskTotal * 100, 1) : 0.0,
                'disk_used_gb' => round($diskUsed, 2),
                'disk_total_gb' => round($diskTotal, 2),
                'network_rx_bytes' => $rx,
                'network_tx_bytes' => $tx,
            ],
            'nodes' => $nodes,
            'recent_deployments' => ProjectDeployment::with('project:id,name,slug,runtime')->orderByDesc('created_at')->limit(8)->get()->map(function (ProjectDeployment $d) {
                $d->setAttribute('duration_seconds', $d->durationSeconds());
                $d->makeHidden('build_logs');

                return $d;
            })->values(),
            'recent_activity' => ActivityLog::with('user:id,name')->orderByDesc('id')->limit(12)->get(),
            'alerts' => Alert::whereIn('status', ['open', 'acknowledged'])->orderByDesc('triggered_at')->limit(10)->get(),
            'certificates_expiring' => $expiring,
            'generated_at' => now()->toIso8601String(),
        ];
    }

    public function monitoring(string $range = '1h'): array
    {
        $seconds = match ($range) {
            '15m' => 900,
            '1h' => 3600,
            '6h' => 21600,
            '24h' => 86400,
            '7d' => 604800,
            '30d' => 2592000,
            default => 3600,
        };
        $since = now()->subSeconds($seconds);
        $bucket = max(60, (int) floor($seconds / 90));

        $metrics = [
            'cpu_percent' => ['label' => 'CPU usage', 'unit' => '%'],
            'memory_percent' => ['label' => 'Memory usage', 'unit' => '%'],
            'disk_percent' => ['label' => 'Disk usage', 'unit' => '%'],
            'network_rx_bytes' => ['label' => 'Network received', 'unit' => 'bytes'],
            'network_tx_bytes' => ['label' => 'Network sent', 'unit' => 'bytes'],
        ];

        $series = [];
        $driver = DB::connection()->getDriverName();
        foreach ($metrics as $metric => $info) {
            $query = MonitoringMetric::query()
                ->whereNotNull('node_id')
                ->where('metric', $metric)
                ->where('recorded_at', '>=', $since);

            if ($driver === 'pgsql') {
                $query->selectRaw("to_timestamp(floor(extract(epoch from recorded_at) / ?) * ?) as bucket, avg(value) as value", [$bucket, $bucket]);
            } elseif ($driver === 'sqlite') {
                $query->selectRaw("datetime(CAST(strftime('%s', recorded_at) AS INTEGER) / ? * ?, 'unixepoch') as bucket, avg(value) as value", [$bucket, $bucket]);
            } else {
                $query->selectRaw('FROM_UNIXTIME(FLOOR(UNIX_TIMESTAMP(recorded_at) / ?) * ?) as bucket, avg(value) as value', [$bucket, $bucket]);
            }
            $rows = $query->groupBy('bucket')->orderBy('bucket')->get();
            $series[] = [
                'metric' => $metric,
                'label' => $info['label'],
                'unit' => $info['unit'],
                'points' => $rows->map(fn ($row) => [
                    'value' => round((float) $row->value, 2),
                    'recorded_at' => Carbon::parse($row->bucket)->toIso8601String(),
                ])->values()->all(),
            ];
        }

        $nodes = Node::withCount(['projects', 'gameServers', 'databases'])->orderBy('name')->get();
        $online = $nodes->where('status', 'online');
        $memUsed = 0.0;
        $memTotal = 0.0;
        $diskUsed = 0.0;
        $diskTotal = 0.0;
        $cpuSum = 0.0;
        $rx = 0.0;
        $tx = 0.0;
        $cpuCores = 0;
        foreach ($online as $n) {
            $m = $n->metrics ?? [];
            $memUsed += (float) ($m['memory_used_mb'] ?? 0);
            $memTotal += (float) ($m['memory_total_mb'] ?? 0);
            $diskUsed += (float) ($m['disk_used_gb'] ?? 0);
            $diskTotal += (float) ($m['disk_total_gb'] ?? 0);
            $cores = max(1, (int) ($n->cpu_cores ?? 1));
            $cpuSum += ((float) ($m['cpu_percent'] ?? 0)) * $cores;
            $cpuCores += $cores;
            $rx += (float) ($m['network_rx_bytes'] ?? 0);
            $tx += (float) ($m['network_tx_bytes'] ?? 0);
        }

        return [
            'current' => [
                'cpu_percent' => $cpuCores > 0 ? round($cpuSum / $cpuCores, 1) : 0.0,
                'memory_percent' => $memTotal > 0 ? round($memUsed / $memTotal * 100, 1) : 0.0,
                'disk_percent' => $diskTotal > 0 ? round($diskUsed / $diskTotal * 100, 1) : 0.0,
                'network_rx_bytes' => $rx,
                'network_tx_bytes' => $tx,
                'running_containers' => Container::where('status', 'running')->count(),
                'total_containers' => Container::count(),
            ],
            'series' => $series,
            'nodes' => $nodes->map(fn (Node $n) => [
                'id' => $n->id,
                'name' => $n->name,
                'status' => $n->status,
                'cpu_percent' => (float) ($n->metrics['cpu_percent'] ?? 0),
                'memory_percent' => ! empty($n->metrics['memory_total_mb']) ? round(((float) ($n->metrics['memory_used_mb'] ?? 0)) / (float) $n->metrics['memory_total_mb'] * 100, 1) : 0.0,
                'disk_percent' => ! empty($n->metrics['disk_total_gb']) ? round(((float) ($n->metrics['disk_used_gb'] ?? 0)) / (float) $n->metrics['disk_total_gb'] * 100, 1) : 0.0,
                'last_heartbeat_at' => $n->last_heartbeat_at,
            ])->values()->all(),
            'range' => $range,
            'generated_at' => now()->toIso8601String(),
        ];
    }

    /** Poll running application containers for health and resource metrics. */
    public function refreshApplications(): void
    {
        $projects = Project::with(['node', 'activeDeployment'])->whereIn('status', ['running', 'degraded'])->get();
        foreach ($projects as $project) {
            if ($project->status === 'deploying') {
                continue;
            }
            $node = $project->node;
            $deployment = $project->activeDeployment;
            if (! $node || ! $node->isHealthy() || ! $deployment || ! $deployment->container_name) {
                continue;
            }
            $agent = AgentClient::for($node);
            try {
                $status = $agent->containerStatus($deployment->container_name);
                $running = (bool) ($status['running'] ?? false);
                $health = $status['health'] ?? null;
                $healthy = $running && $health !== 'unhealthy';
                if (! $healthy) {
                    if ($project->status !== 'degraded') {
                        $project->update(['status' => 'degraded']);
                        $this->alerts->raise('healthcheck_failed', 'critical', "Application unhealthy: {$project->name}", 'The active container is not running or its Docker health check is failing.', $project, ['container' => $deployment->container_name]);
                        ActivityLogger::log('project.unhealthy', "Application {$project->name} is unhealthy", $project);
                    }
                } elseif ($project->status === 'degraded') {
                    $project->update(['status' => 'running']);
                    $this->alerts->resolve('healthcheck_failed', $project);
                    ActivityLogger::log('project.recovered', "Application {$project->name} recovered", $project);
                }
                if (($status['restartCount'] ?? 0) >= 5) {
                    $this->alerts->raise('restart_loop', 'warning', "Restart loop detected: {$project->name}", "Container {$deployment->container_name} has restarted {$status['restartCount']} times.", $project, ['restart_count' => $status['restartCount']]);
                } else {
                    $this->alerts->resolve('restart_loop', $project);
                }
                if ($running) {
                    $stats = $agent->stats($deployment->container_name);
                    MonitoringMetric::insert([
                        ['project_id' => $project->id, 'metric' => 'cpu_percent', 'value' => (float) ($stats['cpu_percent'] ?? 0), 'unit' => '%', 'recorded_at' => now()],
                        ['project_id' => $project->id, 'metric' => 'memory_used_mb', 'value' => (float) ($stats['memory_usage_mb'] ?? 0), 'unit' => 'MB', 'recorded_at' => now()],
                    ]);
                    Container::updateOrCreate(
                        ['node_id' => $node->id, 'name' => $deployment->container_name],
                        ['project_id' => $project->id, 'image' => $deployment->image_tag, 'status' => 'running', 'state' => 'running', 'stats' => $stats, 'last_seen_at' => now()],
                    );
                }
            } catch (AgentException $e) {
                if ($e->status === 404 && $project->status !== 'degraded') {
                    $project->update(['status' => 'degraded']);
                    $this->alerts->raise('healthcheck_failed', 'critical', "Application container missing: {$project->name}", 'The active container no longer exists. Redeploy or roll back to restore service.', $project);
                }
            }
        }
    }

    public function pruneMetrics(int $days = 30): int
    {
        return MonitoringMetric::where('recorded_at', '<', now()->subDays($days))->delete();
    }
}
