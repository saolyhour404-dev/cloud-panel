<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\ScheduledTask;
use App\Services\ActivityLogger;
use App\Services\ScheduledTaskService;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;

class ScheduledTaskController extends Controller
{
    public function __construct(
        private readonly ScheduledTaskService $tasks,
    ) {}

    public function index(Request $request): JsonResponse
    {
        $query = ScheduledTask::query()->with(['runs' => fn ($q) => $q->limit(10)])->orderBy('name');
        if ($request->filled('target_type')) {
            $query->where('target_type', $request->string('target_type'));
        }
        if ($request->filled('target_id')) {
            $query->where('target_id', $request->string('target_id'));
        }

        return response()->json(['data' => $query->get()]);
    }

    public function store(Request $request): JsonResponse
    {
        $data = $request->validate([
            'name' => ['required', 'string', 'max:120'],
            'target_type' => ['required', 'string', 'in:project,game_server'],
            'target_id' => ['required', 'uuid'],
            'command' => ['required', 'string', 'max:1000'],
            'cron_expression' => ['required', 'string', 'max:64'],
            'enabled' => ['sometimes', 'boolean'],
            'timeout_seconds' => ['sometimes', 'integer', 'min:5', 'max:600'],
        ]);

        if (! $this->tasks->isValidCron($data['cron_expression'])) {
            return response()->json(['message' => 'Invalid 5-field cron expression (e.g. "*/5 * * * *" or "0 3 * * *").'], 422);
        }

        $data['next_run_at'] = $this->tasks->nextRunDate($data['cron_expression']);
        $task = ScheduledTask::create($data);
        ActivityLogger::log('scheduled_task.created', "Created scheduled task {$task->name}", $task);

        return response()->json(['data' => $task->load(['runs' => fn ($q) => $q->limit(10)])], 201);
    }

    public function update(Request $request, ScheduledTask $scheduledTask): JsonResponse
    {
        $data = $request->validate([
            'name' => ['sometimes', 'string', 'max:120'],
            'command' => ['sometimes', 'string', 'max:1000'],
            'cron_expression' => ['sometimes', 'string', 'max:64'],
            'enabled' => ['sometimes', 'boolean'],
            'timeout_seconds' => ['sometimes', 'integer', 'min:5', 'max:600'],
        ]);

        if (isset($data['cron_expression'])) {
            if (! $this->tasks->isValidCron($data['cron_expression'])) {
                return response()->json(['message' => 'Invalid 5-field cron expression.'], 422);
            }
            $data['next_run_at'] = $this->tasks->nextRunDate($data['cron_expression']);
        }

        $scheduledTask->update($data);

        return response()->json(['data' => $scheduledTask->fresh()->load(['runs' => fn ($q) => $q->limit(10)])]);
    }

    public function runNow(ScheduledTask $scheduledTask): JsonResponse
    {
        $run = $this->tasks->runTask($scheduledTask, 'manual');

        return response()->json([
            'data' => [
                'task' => $scheduledTask->fresh()->load(['runs' => fn ($q) => $q->limit(10)]),
                'run' => $run,
            ],
        ]);
    }

    public function destroy(ScheduledTask $scheduledTask): JsonResponse
    {
        $name = $scheduledTask->name;
        $scheduledTask->delete();
        ActivityLogger::log('scheduled_task.deleted', "Deleted scheduled task {$name}");

        return response()->json(['message' => 'Scheduled task deleted.']);
    }
}
