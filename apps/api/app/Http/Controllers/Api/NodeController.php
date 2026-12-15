<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\Node;
use App\Models\NodeAgent;
use App\Services\ActivityLogger;
use App\Services\Agent\AgentException;
use App\Services\NodeService;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Validation\Rule;
use Illuminate\Validation\ValidationException;

class NodeController extends Controller
{
    public function __construct(private readonly NodeService $nodes) {}

    public function index(Request $request): JsonResponse
    {
        $query = Node::withCount(['projects', 'gameServers', 'databases', 'containers']);
        if ($request->query('role')) {
            $query->whereJsonContains('roles', $request->query('role'));
        }
        $nodes = $query->orderByDesc('is_local')->orderBy('name')->get();
        // Servers running SQLite do not support whereJsonContains reliably; filter in PHP as a fallback.
        if ($request->query('role')) {
            $nodes = $nodes->filter(fn (Node $n) => $n->hasRole((string) $request->query('role')))->values();
        }

        return response()->json(['data' => $nodes]);
    }

    public function store(Request $request): JsonResponse
    {
        $data = $this->validateNode($request, true);
        if (Node::where('name', $data['name'])->exists()) {
            throw ValidationException::withMessages(['name' => ['A node with this name already exists.']]);
        }
        $node = Node::create([
            'name' => $data['name'],
            'agent_url' => rtrim($data['agent_url'], '/'),
            'agent_token' => $data['agent_token'],
            'roles' => array_values(array_unique($data['roles'] ?? ['general'])),
            'labels' => $data['labels'] ?? [],
            'location' => $data['location'] ?? null,
            'is_local' => (bool) ($data['is_local'] ?? false),
            'status' => 'pending',
        ]);
        NodeAgent::create([
            'node_id' => $node->id,
            'name' => 'primary',
            'token_hash' => hash('sha256', $data['agent_token']),
            'metadata' => ['agent_url' => $node->agent_url],
        ]);
        $reached = $this->nodes->heartbeat($node->fresh(), true);
        ActivityLogger::log('node.created', "Node {$node->name} added", $node, ['agent_url' => $node->agent_url, 'roles' => $node->roles, 'reachable' => $reached]);

        return response()->json([
            'data' => $node->fresh()->loadCount(['projects', 'gameServers', 'databases', 'containers']),
            'message' => $reached ? 'Node connected. Agent is online.' : 'Node saved, but the agent could not be reached. Check the agent URL and token.',
        ], 201);
    }

    public function show(Node $node): JsonResponse
    {
        return response()->json(['data' => $node->loadCount(['projects', 'gameServers', 'databases', 'containers'])->load(['agents', 'infrastructureProvider'])]);
    }

    public function update(Request $request, Node $node): JsonResponse
    {
        $data = $this->validateNode($request, false);
        if (isset($data['name']) && Node::where('name', $data['name'])->where('id', '!=', $node->id)->exists()) {
            throw ValidationException::withMessages(['name' => ['A node with this name already exists.']]);
        }
        if (isset($data['agent_url'])) {
            $data['agent_url'] = rtrim($data['agent_url'], '/');
        }
        if (! empty($data['roles'])) {
            $data['roles'] = array_values(array_unique($data['roles']));
        }
        $tokenChanged = isset($data['agent_token']);
        $node->update($data);
        if ($tokenChanged) {
            NodeAgent::updateOrCreate(['node_id' => $node->id, 'name' => 'primary'], ['token_hash' => hash('sha256', $data['agent_token']), 'revoked_at' => null]);
        }
        $reached = $this->nodes->heartbeat($node->fresh(), false);
        ActivityLogger::log('node.updated', "Node {$node->name} updated", $node, ['reachable' => $reached, 'maintenance_mode' => $node->fresh()->maintenance_mode]);

        return response()->json([
            'data' => $node->fresh()->loadCount(['projects', 'gameServers', 'databases', 'containers']),
            'message' => $reached ? 'Node updated and reachable.' : 'Node updated, but the agent is not reachable.',
        ]);
    }

    public function destroy(Node $node): JsonResponse
    {
        $node->loadCount(['projects', 'gameServers', 'databases']);
        if ($node->projects_count + $node->game_servers_count + $node->databases_count > 0) {
            throw ValidationException::withMessages(['node' => ['This node still hosts projects, game servers or databases. Move or delete those workloads first.']]);
        }
        $name = $node->name;
        ActivityLogger::log('node.deleted', "Node {$name} removed", $node, ['node_id' => $node->id]);
        $node->delete();

        return response()->json(['data' => ['deleted' => true]]);
    }

    public function heartbeat(Node $node): JsonResponse
    {
        $reached = $this->nodes->heartbeat($node, true);

        return response()->json([
            'data' => $node->fresh()->loadCount(['projects', 'gameServers', 'databases', 'containers']),
            'reached' => $reached,
            'message' => $reached ? 'Agent responded. Metrics and containers are up to date.' : 'Agent did not respond. Check that it is running and the URL and token match.',
        ]);
    }

    public function containers(Node $node): JsonResponse
    {
        try {
            $containers = $this->nodes->syncContainers($node);
        } catch (AgentException $e) {
            return response()->json(['message' => 'Unable to list containers on this node: '.$e->getMessage()], 502);
        }

        return response()->json(['data' => $containers]);
    }

    protected function validateNode(Request $request, bool $creating): array
    {
        return $request->validate([
            'name' => [$creating ? 'required' : 'sometimes', 'string', 'min:2', 'max:100'],
            'agent_url' => [$creating ? 'required' : 'sometimes', 'url:http,https', 'max:500'],
            'agent_token' => [$creating ? 'required' : 'sometimes', 'string', 'min:24', 'max:512'],
            'roles' => ['sometimes', 'array', 'min:1'],
            'roles.*' => ['string', Rule::in(['web', 'game', 'database', 'general'])],
            'labels' => ['sometimes', 'array', 'max:30'],
            'labels.*' => ['nullable', 'string', 'max:255'],
            'location' => ['sometimes', 'nullable', 'string', 'max:120'],
            'is_local' => ['sometimes', 'boolean'],
            'maintenance_mode' => ['sometimes', 'boolean'],
        ]);
    }
}
