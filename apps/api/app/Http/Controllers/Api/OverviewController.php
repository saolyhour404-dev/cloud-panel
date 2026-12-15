<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\ActivityLog;
use App\Models\Alert;
use App\Services\ActivityLogger;
use App\Services\MonitoringService;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Validation\Rule;

class OverviewController extends Controller
{
    public function __construct(private readonly MonitoringService $monitoring) {}

    public function overview(): JsonResponse
    {
        return response()->json(['data' => $this->monitoring->overview()]);
    }

    public function monitoring(Request $request): JsonResponse
    {
        $data = $request->validate(['range' => ['sometimes', Rule::in(['15m', '1h', '6h', '24h', '7d', '30d'])]]);

        return response()->json(['data' => $this->monitoring->monitoring($data['range'] ?? '1h')]);
    }

    public function alerts(Request $request): JsonResponse
    {
        $query = Alert::query();
        if ($status = $request->query('status')) {
            if ($status === 'open') {
                $query->whereIn('status', ['open', 'acknowledged']);
            } else {
                $query->where('status', $status);
            }
        }
        if ($severity = $request->query('severity')) {
            $query->where('severity', $severity);
        }
        $paginator = $query->orderByRaw("CASE WHEN status = 'open' THEN 0 WHEN status = 'acknowledged' THEN 1 ELSE 2 END")->orderByDesc('triggered_at')->paginate(min(50, max(5, (int) $request->query('per_page', 15))));

        return response()->json([
            'data' => $paginator->items(),
            'meta' => ['current_page' => $paginator->currentPage(), 'last_page' => $paginator->lastPage(), 'per_page' => $paginator->perPage(), 'total' => $paginator->total()],
        ]);
    }

    public function acknowledgeAlert(Alert $alert): JsonResponse
    {
        if (in_array($alert->status, ['open', 'acknowledged'], true)) {
            $alert->update(['status' => 'acknowledged']);
            ActivityLogger::log('alert.acknowledged', "Alert acknowledged: {$alert->title}", $alert);
        }

        return response()->json(['data' => $alert->fresh()]);
    }

    public function resolveAlert(Alert $alert): JsonResponse
    {
        if ($alert->status !== 'resolved') {
            $alert->update(['status' => 'resolved', 'resolved_at' => now()]);
            ActivityLogger::log('alert.resolved', "Alert resolved: {$alert->title}", $alert);
        }

        return response()->json(['data' => $alert->fresh()]);
    }

    public function activity(Request $request): JsonResponse
    {
        $query = ActivityLog::with('user:id,name');
        if ($action = $request->query('action')) {
            $query->where('action', 'like', $action.'%');
        }
        if ($search = trim((string) $request->query('search', ''))) {
            $query->where('description', 'like', "%{$search}%");
        }
        $paginator = $query->orderByDesc('id')->paginate(min(100, max(5, (int) $request->query('per_page', 25))));

        return response()->json([
            'data' => $paginator->items(),
            'meta' => ['current_page' => $paginator->currentPage(), 'last_page' => $paginator->lastPage(), 'per_page' => $paginator->perPage(), 'total' => $paginator->total()],
        ]);
    }
}
