<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\Container;
use App\Models\DatabaseCredential;
use App\Models\DatabaseInstance;
use App\Models\Node;
use App\Models\Project;
use App\Services\ActivityLogger;
use App\Services\Agent\AgentClient;
use App\Services\Agent\AgentException;
use App\Services\DatabaseEnvService;
use App\Services\DatabaseService;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Validation\Rule;
use Illuminate\Validation\ValidationException;

class DatabaseController extends Controller
{
    public function __construct(
        private readonly DatabaseService $databases,
        private readonly DatabaseEnvService $env,
    ) {}

    public function index(Request $request): JsonResponse
    {
        $query = DatabaseInstance::with(['node:id,name,status', 'credentials', 'projects:id,name,slug']);
        if ($request->query('engine')) {
            $query->where('engine', $request->query('engine'));
        }
        if ($request->query('node_id')) {
            $query->where('node_id', $request->query('node_id'));
        }
        if ($search = trim((string) $request->query('search', ''))) {
            $query->where('name', 'like', "%{$search}%");
        }
        $databases = $query->orderBy('name')->get();
        $containers = Container::whereIn('database_instance_id', $databases->pluck('id'))->get()->keyBy('database_instance_id');
        foreach ($databases as $database) {
            $database->setAttribute('stats', $containers->get($database->id)?->stats);
        }

        return response()->json(['data' => $databases]);
    }

    public function store(Request $request): JsonResponse
    {
        $data = $request->validate([
            'name' => ['required', 'string', 'min:2', 'max:64', 'unique:database_instances,name', 'regex:/^[a-zA-Z0-9][a-zA-Z0-9 _-]*$/'],
            'engine' => ['required', Rule::in(array_keys(DatabaseService::ENGINES))],
            'version' => ['required', 'string', 'max:16'],
            'node_id' => ['required', 'uuid', 'exists:nodes,id'],
            'cpu_limit' => ['sometimes', 'numeric', 'min:0.1', 'max:32'],
            'memory_limit_mb' => ['sometimes', 'integer', 'min:64', 'max:131072'],
            'storage_limit_mb' => ['sometimes', 'integer', 'min:256', 'max:1048576'],
            'public_exposed' => ['sometimes', 'boolean'],
            'public_port' => ['sometimes', 'nullable', 'integer', 'min:1024', 'max:65535'],
            'backup_schedule' => ['sometimes', 'nullable', Rule::in(['hourly', 'every_6_hours', 'daily', 'weekly'])],
            'backup_retention_days' => ['sometimes', 'integer', 'min:1', 'max:365'],
        ]);
        try {
            $this->databases->assertEngineVersion($data['engine'], $data['version']);
        } catch (\Throwable $e) {
            throw ValidationException::withMessages(['version' => [$e->getMessage()]]);
        }
        $node = Node::find($data['node_id']);
        if (! $node || ! $node->isHealthy()) {
            throw ValidationException::withMessages(['node_id' => ['The selected node is not online or is in maintenance mode.']]);
        }
        if (! $node->hasRole('database') && ! $node->hasRole('general')) {
            throw ValidationException::withMessages(['node_id' => ['The selected node does not have the database role.']]);
        }
        $exposed = (bool) ($data['public_exposed'] ?? false);
        $port = $data['public_port'] ?? null;
        if ($exposed && ! $port) {
            $port = $this->allocatePublicPort();
        }
        if ($port && DatabaseInstance::where('public_port', $port)->exists()) {
            throw ValidationException::withMessages(['public_port' => ['That public port is already assigned to another database.']]);
        }
        if ($port && $this->portUsedByOtherWorkload((int) $port, $node->id)) {
            throw ValidationException::withMessages(['public_port' => ['That public port is already used by a project or game server on this node.']]);
        }

        $id = (string) \Illuminate\Support\Str::uuid();
        $database = DatabaseInstance::create([
            'id' => $id,
            'name' => trim($data['name']),
            'engine' => $data['engine'],
            'version' => $data['version'],
            'node_id' => $node->id,
            'status' => 'provisioning',
            'container_name' => 'cp-db-'.$id,
            'volume_name' => 'cp-db-'.$id.'-data',
            'internal_host' => 'cp-db-'.$id,
            'internal_port' => DatabaseService::ENGINES[$data['engine']]['port'],
            'public_exposed' => $exposed,
            'public_port' => $exposed ? $port : null,
            'cpu_limit' => $data['cpu_limit'] ?? 1,
            'memory_limit_mb' => $data['memory_limit_mb'] ?? 512,
            'storage_limit_mb' => $data['storage_limit_mb'] ?? 5120,
            'health_status' => 'unknown',
            'root_password' => $this->databases->generatePassword(),
            'backup_schedule' => $data['backup_schedule'] ?? null,
            'backup_retention_days' => $data['backup_retention_days'] ?? 14,
        ]);
        ActivityLogger::log('database.queued', "Database {$database->name} provisioning queued", $database, ['engine' => $database->engine, 'version' => $database->version, 'node_id' => $node->id]);
        \App\Jobs\ProvisionDatabaseJob::dispatch($database->id);

        return response()->json(['data' => $this->detail($database->fresh()), 'message' => 'Database provisioning started. The instance will be available once the container is healthy.'], 202);
    }

    public function show(DatabaseInstance $database): JsonResponse
    {
        return response()->json(['data' => $this->detail($database)]);
    }

    public function update(Request $request, DatabaseInstance $database): JsonResponse
    {
        if (in_array($database->status, ['provisioning', 'restarting'], true)) {
            throw ValidationException::withMessages(['database' => ['Wait for the current database operation to finish.']]);
        }
        $data = $request->validate([
            'name' => ['sometimes', 'string', 'min:2', 'max:64', Rule::unique('database_instances', 'name')->ignore($database->id), 'regex:/^[a-zA-Z0-9][a-zA-Z0-9 _-]*$/'],
            'cpu_limit' => ['sometimes', 'numeric', 'min:0.1', 'max:32'],
            'memory_limit_mb' => ['sometimes', 'integer', 'min:64', 'max:131072'],
            'storage_limit_mb' => ['sometimes', 'integer', 'min:256', 'max:1048576'],
            'public_exposed' => ['sometimes', 'boolean'],
            'public_port' => ['sometimes', 'nullable', 'integer', 'min:1024', 'max:65535'],
            'backup_schedule' => ['sometimes', 'nullable', Rule::in(['hourly', 'every_6_hours', 'daily', 'weekly'])],
            'backup_retention_days' => ['sometimes', 'integer', 'min:1', 'max:365'],
        ]);
        $recreate = false;
        foreach (['cpu_limit', 'memory_limit_mb', 'storage_limit_mb', 'public_exposed', 'public_port'] as $key) {
            if (array_key_exists($key, $data) && (string) $data[$key] !== (string) $database->{$key}) {
                $recreate = true;
            }
        }
        if (! empty($data['public_exposed']) && empty($data['public_port']) && ! $database->public_port) {
            $data['public_port'] = $this->allocatePublicPort($database->id);
        }
        if (! empty($data['public_port']) && DatabaseInstance::where('public_port', $data['public_port'])->where('id', '!=', $database->id)->exists()) {
            throw ValidationException::withMessages(['public_port' => ['That public port is already assigned to another database.']]);
        }
        if (! empty($data['public_port']) && $this->portUsedByOtherWorkload((int) $data['public_port'], $database->node_id)) {
            throw ValidationException::withMessages(['public_port' => ['That public port is already used by a project or game server on this node.']]);
        }
        if (array_key_exists('public_exposed', $data) && ! $data['public_exposed']) {
            $data['public_port'] = null;
        }
        $database->update($data);
        $message = 'Database settings updated.';
        if ($recreate) {
            $database->update(['status' => 'provisioning']);
            \App\Jobs\ProvisionDatabaseJob::dispatch($database->id);
            $message = 'Database settings updated. The container is being recreated with the new limits; data is preserved in the volume.';
        }
        ActivityLogger::log('database.updated', "Database {$database->name} settings updated", $database, ['recreate' => $recreate]);

        return response()->json(['data' => $this->detail($database->fresh()), 'message' => $message], $recreate ? 202 : 200);
    }

    public function destroy(Request $request, DatabaseInstance $database): JsonResponse
    {
        $request->validate(['confirm_name' => ['required', 'string']]);
        if ($request->input('confirm_name') !== $database->name) {
            throw ValidationException::withMessages(['confirm_name' => ['Type the database name exactly to confirm deletion.']]);
        }
        if ($database->status === 'provisioning') {
            throw ValidationException::withMessages(['database' => ['Wait for provisioning to finish before deleting this database.']]);
        }
        $this->databases->destroy($database, $request->boolean('remove_volume', true));

        return response()->json(['data' => ['deleted' => true]]);
    }

    public function action(Request $request, DatabaseInstance $database, string $action): JsonResponse
    {
        if (! in_array($action, ['start', 'stop', 'restart'], true)) {
            abort(404);
        }
        if ($database->status === 'provisioning') {
            throw ValidationException::withMessages(['database' => ['Database is still provisioning.']]);
        }
        $database = $this->databases->containerAction($database, $action);

        return response()->json(['data' => $this->detail($database)]);
    }

    public function logs(Request $request, DatabaseInstance $database): JsonResponse
    {
        $database->loadMissing('node');
        $node = $database->node;
        if (! $node || ! $node->isHealthy()) {
            return response()->json(['data' => ['logs' => '', 'available' => false, 'message' => 'Node is not available.']]);
        }
        $tail = min(2000, max(10, (int) $request->query('tail', 200)));
        try {
            $logs = AgentClient::for($node)->logs($database->containerName(), $tail, true);

            return response()->json(['data' => ['logs' => $logs, 'available' => true, 'message' => null]]);
        } catch (AgentException $e) {
            return response()->json(['data' => ['logs' => '', 'available' => false, 'message' => $e->status === 404 ? 'Database container has not been created yet.' : $e->getMessage()]]);
        }
    }

    public function revealCredential(DatabaseInstance $database, DatabaseCredential $credential): JsonResponse
    {
        if ($credential->database_instance_id !== $database->id) {
            abort(404);
        }
        ActivityLogger::log('database.credential_revealed', "Credentials for {$credential->username} on {$database->name} viewed", $database, ['credential_id' => $credential->id]);
        $details = $this->env->details($database->load('node'), $credential, true);

        return response()->json(['data' => [
            'id' => $credential->id,
            'username' => $credential->username,
            'password' => $credential->password,
            'database_name' => $credential->database_name,
            'privileges' => $credential->privileges,
            'is_default' => $credential->is_default,
            'details' => $details,
        ]]);
    }

    public function storeCredential(Request $request, DatabaseInstance $database): JsonResponse
    {
        $data = $request->validate([
            'username' => ['required', 'string', 'max:32'],
            'password' => ['sometimes', 'nullable', 'string', 'min:12', 'max:128'],
            'database_name' => ['sometimes', 'nullable', 'string', 'max:48'],
            'privileges' => ['sometimes', Rule::in(['readonly', 'readwrite', 'admin'])],
        ]);
        try {
            $credential = $this->databases->addCredential($database, $data);
        } catch (\App\Exceptions\OperationException $e) {
            throw ValidationException::withMessages(['username' => [$e->getMessage()]]);
        }
        ActivityLogger::log('database.credential_created', "User {$credential->username} created on {$database->name}", $database, ['credential_id' => $credential->id]);

        return response()->json(['data' => [
            'id' => $credential->id,
            'username' => $credential->username,
            'password' => $credential->password,
            'database_name' => $credential->database_name,
            'privileges' => $credential->privileges,
            'is_default' => $credential->is_default,
        ]], 201);
    }

    public function destroyCredential(DatabaseInstance $database, DatabaseCredential $credential): JsonResponse
    {
        if ($credential->database_instance_id !== $database->id) {
            abort(404);
        }
        try {
            $this->databases->deleteCredential($database, $credential);
        } catch (\App\Exceptions\OperationException $e) {
            throw ValidationException::withMessages(['credential' => [$e->getMessage()]]);
        }

        return response()->json(['data' => ['deleted' => true]]);
    }

    public function attachProject(Request $request, DatabaseInstance $database): JsonResponse
    {
        $data = $request->validate([
            'project_id' => ['required', 'uuid', 'exists:projects,id'],
            'env_prefix' => ['sometimes', 'nullable', 'string', 'max:24', 'regex:/^[A-Za-z][A-Za-z0-9_]*$/'],
        ]);
        $project = \App\Models\Project::findOrFail($data['project_id']);
        if ($database->projects()->where('projects.id', $project->id)->exists()) {
            throw ValidationException::withMessages(['project_id' => ['This project is already connected to the database.']]);
        }
        $default = $database->credentials()->where('is_default', true)->first();
        $prefix = strtoupper($data['env_prefix'] ?? ($database->engine === 'redis' ? 'REDIS' : 'DB'));
        \App\Models\ProjectDatabaseConnection::create([
            'project_id' => $project->id,
            'database_instance_id' => $database->id,
            'database_credential_id' => $default?->id,
            'env_prefix' => $prefix,
        ]);
        ActivityLogger::log('database.project_attached', "Database {$database->name} connected to {$project->name}", $database, ['project_id' => $project->id, 'env_prefix' => $prefix]);

        return response()->json(['data' => $this->detail($database->fresh()), 'message' => "Connected. Redeploy {$project->name} to inject the generated environment variables."]);
    }

    public function detachProject(DatabaseInstance $database, string $project): JsonResponse
    {
        $detached = \App\Models\ProjectDatabaseConnection::where('database_instance_id', $database->id)->where('project_id', $project)->delete();
        if (! $detached) {
            abort(404, 'Connection not found.');
        }
        ActivityLogger::log('database.project_detached', "Database {$database->name} disconnected from project {$project}", $database, ['project_id' => $project]);

        return response()->json(['data' => ['detached' => true]]);
    }

    protected function detail(DatabaseInstance $database): array
    {
        $database->load(['node:id,name,status,labels,hostname', 'credentials', 'projects:id,name,slug']);
        $containers = Container::where('database_instance_id', $database->id)->get()->keyBy('name');
        $database->setAttribute('stats', $containers->get($database->containerName())?->stats);

        return $database->toArray();
    }

    protected function allocatePublicPort(?string $ignoreId = null): int
    {
        $used = DatabaseInstance::whereNotNull('public_port')->pluck('public_port')->map(fn ($p) => (int) $p)->all();
        $projectPorts = Project::query()->get(['host_port', 'sftp_port'])
            ->flatMap(fn ($p) => array_filter([$p->host_port, $p->sftp_port]))
            ->map(fn ($p) => (int) $p)->all();
        $gamePorts = \App\Models\GameServer::query()->get(['port', 'host_port', 'sftp_port'])
            ->flatMap(fn ($g) => array_filter([$g->port, $g->host_port, $g->sftp_port]))
            ->map(fn ($p) => (int) $p)->all();
        $used = array_unique(array_merge($used, $projectPorts, $gamePorts));
        for ($i = 0; $i < 500; $i++) {
            $candidate = random_int(20000, 29999);
            if (! in_array($candidate, $used, true)) {
                return $candidate;
            }
        }

        throw ValidationException::withMessages(['public_port' => ['No free public port could be allocated. Enter one manually.']]);
    }

    protected function portUsedByOtherWorkload(int $port, ?string $nodeId): bool
    {
        if (Project::where('node_id', $nodeId)->where(fn ($q) => $q->where('host_port', $port)->orWhere('sftp_port', $port))->exists()) {
            return true;
        }

        return \App\Models\GameServer::where('node_id', $nodeId)
            ->where(fn ($q) => $q->where('port', $port)->orWhere('host_port', $port)->orWhere('sftp_port', $port))
            ->exists();
    }
}
