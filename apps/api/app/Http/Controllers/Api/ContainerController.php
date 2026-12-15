<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\Container;
use App\Models\Node;
use App\Services\ActivityLogger;
use App\Services\Agent\AgentClient;
use App\Services\Agent\AgentException;
use App\Services\NodeService;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Validation\Rule;
use Illuminate\Validation\ValidationException;

class ContainerController extends Controller
{
    public function __construct(private readonly NodeService $nodes) {}

    public function index(Request $request): JsonResponse
    {
        // Reconcile against every online agent so externally created containers appear too.
        foreach (Node::where('status', 'online')->where('maintenance_mode', false)->get() as $node) {
            try {
                $this->nodes->syncContainers($node);
            } catch (AgentException) {
                // Node may have just gone offline; heartbeat polling will update its status.
            }
        }

        $query = Container::with(['node:id,name,status', 'project:id,name,slug', 'gameServer:id,name', 'database:id,name,engine']);
        if ($request->query('node_id')) {
            $query->where('node_id', $request->query('node_id'));
        }
        if ($request->query('project_id')) {
            $query->where('project_id', $request->query('project_id'));
        }
        if ($request->query('status')) {
            $query->where('status', $request->query('status'));
        }
        if ($search = trim((string) $request->query('search', ''))) {
            $query->where(fn ($q) => $q->where('name', 'like', "%{$search}%")->orWhere('image', 'like', "%{$search}%"));
        }
        $paginator = $query->orderBy('name')->paginate(min(100, max(5, (int) $request->query('per_page', 25))));

        return response()->json([
            'data' => $paginator->items(),
            'meta' => [
                'current_page' => $paginator->currentPage(),
                'last_page' => $paginator->lastPage(),
                'per_page' => $paginator->perPage(),
                'total' => $paginator->total(),
            ],
            'links' => ['next' => $paginator->nextPageUrl(), 'prev' => $paginator->previousPageUrl()],
        ]);
    }

    public function show(Container $container): JsonResponse
    {
        $container->load(['node:id,name,status', 'project:id,name,slug', 'gameServer:id,name', 'database:id,name,engine']);
        $live = null;
        $message = null;
        if ($container->node && $container->node->isHealthy()) {
            try {
                $live = AgentClient::for($container->node)->containerStatus($container->name);
            } catch (AgentException $e) {
                $message = $e->status === 404 ? 'Container no longer exists on the node.' : $e->getMessage();
            }
        } else {
            $message = 'Node is not available.';
        }

        return response()->json(['data' => ['container' => $container, 'live' => $live, 'message' => $message]]);
    }

    public function action(Request $request, Container $container): JsonResponse
    {
        $data = $request->validate(['action' => ['required', Rule::in(['start', 'stop', 'restart', 'kill'])]]);
        $node = $container->node;
        if (! $node || ! $node->isHealthy()) {
            throw ValidationException::withMessages(['container' => ['The node running this container is not available.']]);
        }
        $agent = AgentClient::for($node);
        try {
            $status = $agent->containerAction($container->name, $data['action'], 60);
        } catch (AgentException $e) {
            throw ValidationException::withMessages(['container' => [$e->status === 404 ? 'Container no longer exists on the node.' : $e->getMessage()]]);
        }
        $state = (string) ($status['state'] ?? 'unknown');
        $map = ['running' => 'running', 'restarting' => 'restarting', 'paused' => 'paused', 'exited' => 'exited', 'dead' => 'exited'];
        $container->update(['status' => $map[$state] ?? 'stopped', 'state' => $state, 'last_seen_at' => now()]);
        ActivityLogger::log('container.'.$data['action'], "Container {$container->name}: {$data['action']}", $container, ['node_id' => $node->id, 'state' => $state]);
        if ($container->project_id && in_array($data['action'], ['stop', 'kill'], true)) {
            // Keep the project in sync when its active container is stopped directly.
            $project = $container->project;
            if ($project && $project->status === 'running' && $project->activeDeployment?->container_name === $container->name) {
                $project->update(['status' => 'stopped', 'desired_state' => 'stopped']);
            }
        }
        if ($container->project_id && $data['action'] === 'start') {
            $project = $container->project;
            if ($project && $project->status === 'stopped' && $project->activeDeployment?->container_name === $container->name) {
                $project->update(['status' => 'running', 'desired_state' => 'running']);
            }
        }

        return response()->json(['data' => ['action' => $data['action'], 'state' => $state, 'status' => $status]]);
    }

    public function logs(Request $request, Container $container): JsonResponse
    {
        $container->loadMissing('node');
        $node = $container->node;
        if (! $node || ! $node->isHealthy()) {
            throw ValidationException::withMessages(['container' => ['The node running this container is not available.']]);
        }
        $tail = min(2000, max(10, (int) $request->query('tail', 200)));
        try {
            $logs = AgentClient::for($node)->logs($container->name, $tail, true);

            return response()->json(['data' => ['logs' => $logs, 'available' => true, 'message' => null]]);
        } catch (AgentException $e) {
            return response()->json(['data' => ['logs' => '', 'available' => false, 'message' => $e->status === 404 ? 'Container not found on the node.' : $e->getMessage()]]);
        }
    }

    public function stats(Container $container): JsonResponse
    {
        $container->loadMissing('node');
        $node = $container->node;
        if (! $node || ! $node->isHealthy()) {
            throw ValidationException::withMessages(['container' => ['The node running this container is not available.']]);
        }
        try {
            $stats = AgentClient::for($node)->stats($container->name);
            $container->update(['stats' => $stats, 'last_seen_at' => now()]);
        } catch (AgentException $e) {
            throw ValidationException::withMessages(['container' => [$e->getMessage()]]);
        }

        return response()->json(['data' => $stats]);
    }

    public function destroy(Request $request, Container $container): JsonResponse
    {
        if ($container->project_id || $container->game_server_id || $container->database_instance_id) {
            throw ValidationException::withMessages(['container' => ['This container is managed by a project, game server or database. Remove it from that resource page so its state stays consistent.']]);
        }
        $container->loadMissing('node');
        $node = $container->node;
        if (! $node || ! $node->isHealthy()) {
            throw ValidationException::withMessages(['container' => ['The node running this container is not available.']]);
        }
        try {
            AgentClient::for($node)->removeContainer($container->name, true, $request->boolean('volumes'));
        } catch (AgentException $e) {
            if ($e->status !== 404) {
                throw ValidationException::withMessages(['container' => [$e->getMessage()]]);
            }
        }
        $name = $container->name;
        $nodeId = $node->id;
        $container->delete();
        ActivityLogger::log('container.removed', "Unmanaged container {$name} removed", null, ['name' => $name, 'node_id' => $nodeId]);

        return response()->json(['data' => ['deleted' => true]]);
    }
}
