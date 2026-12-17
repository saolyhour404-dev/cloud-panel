<?php

namespace App\Services;

use App\Models\GameServer;
use App\Models\Project;
use App\Models\ScheduledTask;
use App\Models\ScheduledTaskRun;
use App\Services\Agent\AgentClient;
use Cron\CronExpression;
use Illuminate\Support\Carbon;
use Throwable;

class ScheduledTaskService
{
    public function __construct(private readonly AlertService $alerts) {}

    public function nextRunDate(string $expression): ?Carbon
    {
        try {
            $cron = new CronExpression($expression);

            return Carbon::instance($cron->getNextRunDate());
        } catch (Throwable) {
            return null;
        }
    }

    public function isValidCron(string $expression): bool
    {
        return CronExpression::isValidExpression($expression);
    }

    public function runDue(): int
    {
        $now = now();
        $tasks = ScheduledTask::query()
            ->where('enabled', true)
            ->where(function ($q) use ($now) {
                $q->whereNull('next_run_at')->orWhere('next_run_at', '<=', $now);
            })
            ->get();

        $ran = 0;
        foreach ($tasks as $task) {
            if (! $this->isValidCron($task->cron_expression)) {
                continue;
            }
            $this->runTask($task, 'schedule');
            $ran++;
        }

        // Keep only the latest 30 runs per task (or prune runs older than 30 days)
        ScheduledTaskRun::query()->where('started_at', '<', now()->subDays(30))->delete();

        return $ran;
    }

    public function runTask(ScheduledTask $task, string $triggeredBy = 'manual'): ScheduledTaskRun
    {
        $startedAt = now();
        $start = microtime(true);

        $run = ScheduledTaskRun::create([
            'scheduled_task_id' => $task->id,
            'status' => 'running',
            'triggered_by' => $triggeredBy,
            'started_at' => $startedAt,
        ]);

        try {
            [$node, $containerName] = $this->resolveContainer($task);
            $timeoutMs = max(5, min(600, $task->timeout_seconds ?: 120)) * 1000;
            $res = AgentClient::for($node)->exec(
                $containerName,
                ['/bin/sh', '-lc', $task->command],
                [],
                null,
                $timeoutMs,
                (int) ceil($timeoutMs / 1000) + 15,
            );

            $exitCode = (int) ($res['exit_code'] ?? $res['exitCode'] ?? 0);
            $output = (string) ($res['output'] ?? trim(((string) ($res['stdout'] ?? ''))."\n".((string) ($res['stderr'] ?? ''))));
            $status = $exitCode === 0 ? 'succeeded' : 'failed';
            $durationMs = (int) round((microtime(true) - $start) * 1000);

            $run->update([
                'status' => $status,
                'exit_code' => $exitCode,
                'output' => mb_substr($output, 0, 65000),
                'duration_ms' => $durationMs,
                'finished_at' => now(),
            ]);
        } catch (Throwable $e) {
            $status = 'failed';
            $durationMs = (int) round((microtime(true) - $start) * 1000);
            $run->update([
                'status' => 'failed',
                'exit_code' => -1,
                'output' => mb_substr($e->getMessage(), 0, 10000),
                'duration_ms' => $durationMs,
                'finished_at' => now(),
            ]);
        }

        $task->update([
            'last_status' => $status,
            'last_run_at' => $startedAt,
            'next_run_at' => $this->nextRunDate($task->cron_expression),
        ]);

        if ($status === 'failed') {
            $this->alerts->raise(
                'scheduled_task_failed',
                'warning',
                "Scheduled task failed: {$task->name}",
                "Command [{$task->command}] exited with code {$run->exit_code}.",
                $task,
            );
        } else {
            $this->alerts->resolve('scheduled_task_failed', $task);
        }

        return $run->fresh();
    }

    /** @return array{0: \App\Models\Node, 1: string} */
    protected function resolveContainer(ScheduledTask $task): array
    {
        if ($task->target_type === 'project') {
            $project = Project::with(['node', 'activeDeployment'])->findOrFail($task->target_id);
            if (! $project->node || ! $project->activeDeployment?->container_name) {
                throw new \RuntimeException('Project does not have a running container.');
            }

            return [$project->node, $project->activeDeployment->container_name];
        }

        if ($task->target_type === 'game_server') {
            $server = GameServer::with('node')->findOrFail($task->target_id);
            if (! $server->node || ! $server->container_name) {
                throw new \RuntimeException('Game server does not have a running container.');
            }

            return [$server->node, $server->container_name];
        }

        throw new \RuntimeException("Unsupported target type [{$task->target_type}].");
    }
}
