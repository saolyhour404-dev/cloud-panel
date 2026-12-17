<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\UptimeMonitor;
use App\Services\ActivityLogger;
use App\Services\Security\SsrfGuard;
use App\Services\UptimeMonitorService;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;

class UptimeMonitorController extends Controller
{
    public function __construct(
        private readonly UptimeMonitorService $uptime,
    ) {}

    public function index(): JsonResponse
    {
        $monitors = UptimeMonitor::query()
            ->with(['project:id,name,slug', 'checks' => fn ($q) => $q->limit(30)])
            ->orderBy('name')
            ->get();

        return response()->json(['data' => $monitors]);
    }

    public function store(Request $request): JsonResponse
    {
        $data = $request->validate([
            'name' => ['required', 'string', 'max:120'],
            'url' => ['required', 'url:http,https', 'max:500'],
            'method' => ['sometimes', 'string', 'in:GET,HEAD,POST'],
            'interval_seconds' => ['sometimes', 'integer', 'min:30', 'max:3600'],
            'timeout_seconds' => ['sometimes', 'integer', 'min:2', 'max:30'],
            'expected_status' => ['sometimes', 'integer', 'min:100', 'max:599'],
            'keyword' => ['nullable', 'string', 'max:200'],
            'enabled' => ['sometimes', 'boolean'],
            'project_id' => ['nullable', 'uuid', 'exists:projects,id'],
        ]);

        SsrfGuard::assertPublicUrl($data['url']);

        $monitor = UptimeMonitor::create($data);
        ActivityLogger::log('uptime.created', "Created uptime monitor {$monitor->name}", $monitor);

        if ($monitor->enabled) {
            $this->uptime->check($monitor);
        }

        return response()->json([
            'data' => $monitor->fresh()->load(['project:id,name,slug', 'checks' => fn ($q) => $q->limit(30)]),
        ], 201);
    }

    public function update(Request $request, UptimeMonitor $uptimeMonitor): JsonResponse
    {
        $data = $request->validate([
            'name' => ['sometimes', 'string', 'max:120'],
            'url' => ['sometimes', 'url:http,https', 'max:500'],
            'method' => ['sometimes', 'string', 'in:GET,HEAD,POST'],
            'interval_seconds' => ['sometimes', 'integer', 'min:30', 'max:3600'],
            'timeout_seconds' => ['sometimes', 'integer', 'min:2', 'max:30'],
            'expected_status' => ['sometimes', 'integer', 'min:100', 'max:599'],
            'keyword' => ['nullable', 'string', 'max:200'],
            'enabled' => ['sometimes', 'boolean'],
            'project_id' => ['nullable', 'uuid', 'exists:projects,id'],
        ]);

        if (isset($data['url'])) {
            SsrfGuard::assertPublicUrl($data['url']);
        }

        $uptimeMonitor->update($data);

        return response()->json([
            'data' => $uptimeMonitor->fresh()->load(['project:id,name,slug', 'checks' => fn ($q) => $q->limit(30)]),
        ]);
    }

    public function checkNow(UptimeMonitor $uptimeMonitor): JsonResponse
    {
        $check = $this->uptime->check($uptimeMonitor);

        return response()->json([
            'data' => [
                'monitor' => $uptimeMonitor->fresh()->load(['project:id,name,slug', 'checks' => fn ($q) => $q->limit(30)]),
                'check' => $check,
            ],
        ]);
    }

    public function destroy(UptimeMonitor $uptimeMonitor): JsonResponse
    {
        $name = $uptimeMonitor->name;
        $uptimeMonitor->delete();
        ActivityLogger::log('uptime.deleted', "Deleted uptime monitor {$name}");

        return response()->json(['message' => 'Uptime monitor deleted.']);
    }
}
