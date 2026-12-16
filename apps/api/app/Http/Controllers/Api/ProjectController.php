<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\Container;
use App\Models\EnvironmentVariable;
use App\Models\Node;
use App\Models\Project;
use App\Models\ProjectDeployment;
use App\Models\RuntimeTemplate;
use App\Services\ActivityLogger;
use App\Services\AddonService;
use App\Services\Agent\AgentClient;
use App\Services\Agent\AgentException;
use App\Services\DeploymentService;
use App\Services\DomainService;
use App\Services\ProjectLifecycleService;
use App\Services\ProjectPortService;
use App\Services\ProjectSftpService;
use App\Services\RuntimeService;
use App\Exceptions\OperationException;
use App\Services\Security\SsrfGuard;
use App\Services\SourceManager;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\File;
use Illuminate\Support\Facades\Validator;
use Illuminate\Support\Str;
use Illuminate\Validation\Rule;
use Illuminate\Validation\ValidationException;
use Symfony\Component\HttpKernel\Exception\ConflictHttpException;

class ProjectController extends Controller
{
    public function __construct(
        private readonly DeploymentService $deployments,
        private readonly ProjectLifecycleService $lifecycle,
        private readonly RuntimeService $runtimes,
        private readonly SourceManager $sources,
        private readonly ProjectSftpService $sftp,
        private readonly ProjectPortService $ports,
        private readonly DomainService $domains,
    ) {}

    public function index(Request $request): JsonResponse
    {
        $query = Project::with(['node:id,name,status,location,labels,hostname', 'activeDeployment', 'latestDeployment'])->withCount('domains');
        if ($search = trim((string) $request->query('search', ''))) {
            $query->where(fn ($q) => $q->where('name', 'like', "%{$search}%")->orWhere('slug', 'like', "%{$search}%")->orWhere('description', 'like', "%{$search}%"));
        }
        if ($status = $request->query('status')) {
            $query->where('status', $status);
        }
        if ($runtime = $request->query('runtime')) {
            $query->where('runtime', $runtime);
        }
        if ($nodeId = $request->query('node_id')) {
            $query->where('node_id', $nodeId);
        }
        $paginator = $query->orderByDesc('updated_at')->paginate(min(50, max(5, (int) $request->query('per_page', 12))));
        $paginator->getCollection()->each(function (Project $project) {
            $project->activeDeployment?->makeHidden('build_logs');
            $project->latestDeployment?->makeHidden('build_logs');
            $this->appendDirectAccess($project);
        });
        $this->attachStats($paginator->getCollection());

        return $this->paginated($paginator);
    }

    public function store(Request $request): JsonResponse
    {
        $data = $this->validateProject($request, true);
        $method = $data['deployment_method'];
        $runtime = $data['runtime'] ?? 'auto';
        $runtime = match ($method) {
            'image' => 'image',
            'dockerfile' => 'dockerfile',
            'docker_compose' => 'docker_compose',
            // These runtimes are bound to their own deployment method; never keep
            // one selected for a git/ZIP project (it has no generated Dockerfile).
            default => in_array($runtime, ['image', 'dockerfile', 'docker_compose'], true) ? 'auto' : $runtime,
        };

        $repoUrl = $this->normalizeRepoUrl($method, $data['repo_url'] ?? null);
        $template = RuntimeTemplate::where('slug', $runtime)->first();
        $addons = AddonService::normalize($data['addons'] ?? []);
        $this->assertAddonsSupported($addons, $method, $runtime, $template);
        $slug = $this->uniqueSlug($data['name']);
        $port = $data['port'] ?? $template?->default_port ?? ($runtime === 'image' ? 80 : 3000);
        $healthPath = array_key_exists('health_path', $data) ? $data['health_path'] : $template?->health_path;

        if ($method === 'image') {
            $this->assertImageReference($data['image'] ?? null);
        }
        if (in_array($method, ['github', 'gitlab', 'git', 'dockerfile', 'docker_compose'], true)) {
            if (! $repoUrl) {
                throw ValidationException::withMessages(['repo_url' => ['A repository URL is required for this deployment method.']]);
            }
            try {
                SsrfGuard::assertPublicUrl($repoUrl, ['https', 'http']);
            } catch (\Throwable $e) {
                throw ValidationException::withMessages(['repo_url' => [$e->getMessage()]]);
            }
        }

        $buildConfig = $this->sanitizeBuildConfig($data['build_config'] ?? []);
        $registryPassword = isset($data['build_config']['registry_password']) ? (string) $data['build_config']['registry_password'] : null;
        $node = null;
        if (isset($data['node_id'])) {
            $node = Node::find($data['node_id']);
            if (! $node || ! $node->isHealthy()) {
                throw ValidationException::withMessages(['node_id' => ['The selected node is not online or is in maintenance mode.']]);
            }
        }
        $exposeHostPort = array_key_exists('expose_host_port', $data) ? (bool) $data['expose_host_port'] : true;
        $autoDomain = array_key_exists('auto_domain', $data)
            ? (bool) $data['auto_domain']
            : ! ($template && ! empty($template->config['process_only']));
        $hostPort = $exposeHostPort
            ? $this->resolveHostPort($data['host_port'] ?? null, $node, null)
            : (isset($data['host_port']) && $data['host_port'] !== '' ? (int) $data['host_port'] : null);

        $project = Project::create([
            'name' => trim($data['name']),
            'slug' => $slug,
            'description' => $data['description'] ?? null,
            'type' => $data['type'] ?? 'application',
            'runtime' => $runtime,
            'runtime_version' => $data['runtime_version'] ?? null,
            'deployment_method' => $method,
            'repo_url' => $repoUrl,
            'repo_branch' => $data['repo_branch'] ?? 'main',
            'image' => $method === 'image' ? trim((string) $data['image']) : null,
            'source_token' => $data['source_token'] ?? null,
            'registry_password' => $registryPassword ?: null,
            'build_config' => $buildConfig,
            'addons' => $addons,
            'start_command' => $data['start_command'] ?? null,
            'working_directory' => $data['working_directory'] ?? null,
            'port' => (int) $port,
            'host_port' => $hostPort,
            'expose_host_port' => $exposeHostPort,
            'health_path' => $healthPath === '' ? null : $healthPath,
            'health_check_grace_seconds' => $data['health_check_grace_seconds'] ?? 60,
            'cpu_limit' => $data['cpu_limit'] ?? 1,
            'memory_limit_mb' => $data['memory_limit_mb'] ?? 512,
            'storage_limit_mb' => $data['storage_limit_mb'] ?? 1024,
            'status' => 'draft',
            'desired_state' => 'stopped',
            'node_id' => $data['node_id'] ?? null,
            'auto_deploy' => (bool) ($data['auto_deploy'] ?? false),
            'auto_domain' => $autoDomain,
            'webhook_secret' => Str::random(48),
            'backup_schedule' => $data['backup_schedule'] ?? null,
            'backup_retention_days' => $data['backup_retention_days'] ?? null,
        ]);

        foreach (($data['environment_variables'] ?? []) as $variable) {
            if (! is_array($variable) || empty($variable['key'])) {
                continue;
            }
            $project->environmentVariables()->create([
                'key' => $variable['key'],
                'value' => (string) ($variable['value'] ?? ''),
                'is_secret' => (bool) ($variable['is_secret'] ?? false),
                'build_time' => (bool) ($variable['build_time'] ?? false),
            ]);
        }

        ActivityLogger::log('project.created', "Project {$project->name} created", $project, ['runtime' => $runtime, 'deployment_method' => $method, 'addons' => $addons]);
        if (in_array($method, ['zip', 'local'], true) && $request->hasFile('source')) {
            $this->storeUploadedZip($request, $project);
            if ($project->source_archive_path) {
                $this->deployments->syncArchiveToVolume($project->fresh(), $project->source_archive_path);
            }
        }

        return response()->json(['data' => $this->detail($project->fresh())], 201);
    }

    public function show(Project $project): JsonResponse
    {
        return response()->json(['data' => $this->detail($project)]);
    }

    public function update(Request $request, Project $project): JsonResponse
    {
        $data = $this->validateProject($request, false);
        $method = $data['deployment_method'] ?? $project->deployment_method;

        if (isset($data['deployment_method']) && ! in_array($project->status, ['draft', 'stopped', 'failed'], true)) {
            throw ValidationException::withMessages(['deployment_method' => ['Stop the project before changing its deployment method.']]);
        }
        // Keep deployment method and runtime consistent in both directions: image/
        // Dockerfile/Compose methods force their runtime, and those runtimes are
        // never kept on a git/ZIP project (they have no generated Dockerfile).
        $requestedRuntime = $data['runtime'] ?? $project->runtime;
        $runtime = match (true) {
            in_array($method, ['image', 'dockerfile', 'docker_compose'], true) => $method,
            in_array($requestedRuntime, ['image', 'dockerfile', 'docker_compose'], true) => 'auto',
            default => $requestedRuntime,
        };
        $addons = array_key_exists('addons', $data) ? AddonService::normalize($data['addons']) : $project->addonIds();
        $targetTemplate = RuntimeTemplate::where('slug', $runtime)->first();
        $this->assertAddonsSupported($addons, $method, $runtime, $targetTemplate);
        if (array_key_exists('addons', $data)) {
            $data['addons'] = $addons;
        }
        $targetNode = $project->node_id ? Node::find($project->node_id) : null;
        if (isset($data['node_id']) && $data['node_id'] !== $project->node_id) {
            if ($project->activeDeployment && $project->status === 'running') {
                throw ValidationException::withMessages(['node_id' => ['Stop the project before moving it to a different node.']]);
            }
            $node = Node::find($data['node_id']);
            if (! $node || ! $node->isHealthy()) {
                throw ValidationException::withMessages(['node_id' => ['The selected node is not online or is in maintenance mode.']]);
            }
            $targetNode = $node;
        }
        $exposeBefore = $project->expose_host_port !== false;
        $exposeAfter = array_key_exists('expose_host_port', $data) ? (bool) $data['expose_host_port'] : $exposeBefore;
        $hostPortBefore = $project->host_port ? (int) $project->host_port : null;

        if ($exposeAfter) {
            if (array_key_exists('host_port', $data)) {
                $data['host_port'] = $this->resolveHostPort($data['host_port'], $targetNode, $project->id);
            } elseif (! $exposeBefore) {
                // Turning direct port access back on: verify the previous port is still free, or allocate a fresh one.
                if ($project->host_port) {
                    try {
                        $this->ports->assertAvailable((int) $project->host_port, $targetNode, $project->id);
                    } catch (OperationException) {
                        $data['host_port'] = $this->resolveHostPort(null, $targetNode, $project->id);
                    }
                } else {
                    $data['host_port'] = $this->resolveHostPort(null, $targetNode, $project->id);
                }
            } elseif (isset($data['node_id']) && $data['node_id'] !== $project->node_id && $project->host_port) {
                try {
                    $this->ports->assertAvailable((int) $project->host_port, $targetNode, $project->id);
                } catch (OperationException $e) {
                    throw ValidationException::withMessages(['host_port' => [$e->getMessage()]]);
                }
            }
        } elseif (array_key_exists('host_port', $data) && $data['host_port'] === null) {
            $data['host_port'] = null;
        }
        if (isset($data['repo_url']) || isset($data['deployment_method'])) {
            $repoUrl = $this->normalizeRepoUrl($method, $data['repo_url'] ?? $project->repo_url);
            if (in_array($method, ['github', 'gitlab', 'git', 'dockerfile', 'docker_compose'], true)) {
                if (! $repoUrl) {
                    throw ValidationException::withMessages(['repo_url' => ['A repository URL is required for this deployment method.']]);
                }
                try {
                    SsrfGuard::assertPublicUrl($repoUrl, ['https', 'http']);
                } catch (\Throwable $e) {
                    throw ValidationException::withMessages(['repo_url' => [$e->getMessage()]]);
                }
            }
            $data['repo_url'] = $repoUrl;
        }
        if ($method === 'image' && (isset($data['image']) || isset($data['deployment_method']))) {
            $this->assertImageReference($data['image'] ?? $project->image);
        }
        if (isset($data['build_config'])) {
            $incoming = $data['build_config'];
            $config = array_merge($project->build_config ?? [], $this->sanitizeBuildConfig($incoming));
            $data['build_config'] = $config;
            if (array_key_exists('registry_password', $incoming) && $incoming['registry_password'] !== '') {
                $data['registry_password'] = (string) $incoming['registry_password'];
            }
        }
        $data['runtime'] = $runtime;
        if (array_key_exists('health_path', $data) && $data['health_path'] === '') {
            $data['health_path'] = null;
        }
        unset($data['environment_variables']);

        $project->update($data);
        $hostPortAfter = $project->host_port ? (int) $project->host_port : null;
        $exposureChanged = ($exposeBefore !== $exposeAfter) || ($exposeAfter && $hostPortBefore !== $hostPortAfter);
        if ($exposureChanged && $project->status === 'running') {
            $this->deployments->queueRoutingSync($project);
        }
        ActivityLogger::log('project.updated', "Project {$project->name} updated", $project);

        return response()->json(['data' => $this->detail($project->fresh())]);
    }

    public function destroy(Request $request, Project $project): JsonResponse
    {
        $this->lifecycle->destroy($project, $request->boolean('remove_volume'), $request->boolean('force'));

        return response()->json(['data' => ['deleted' => true]]);
    }

    public function deploy(Request $request, Project $project): JsonResponse
    {
        $meta = [];
        if ($request->hasFile('source')) {
            if (! in_array($project->deployment_method, ['zip', 'local'], true)) {
                throw ValidationException::withMessages(['source' => ['Source archives can only be uploaded for ZIP or local (cloudctl) projects.']]);
            }
            $this->storeUploadedZip($request, $project);
            if ($project->source_archive_path && $this->deployments->syncArchiveToVolume($project->fresh(), $project->source_archive_path)) {
                $meta['skip_volume_sync'] = true;
            }
        }
        $deployment = $this->deployments->queue($project->fresh(), $request->user()?->name ?: 'panel', $meta);

        return response()->json(['data' => $deployment->load('project:id,name,slug,runtime')], 202);
    }

    /**
     * Export the project's Files volume and queue a deployment built from those
     * edited files. Works for ZIP, local, Git, Dockerfile, and Compose projects.
     */
    public function deployFromFiles(Request $request, Project $project): JsonResponse
    {
        if ($project->deployment_method === 'image') {
            throw ValidationException::withMessages(['files' => ['Prebuilt Docker image projects do not build from source files.']]);
        }
        $node = $project->node;
        if (! $node || ! $node->isHealthy()) {
            throw ValidationException::withMessages(['files' => ['This project has no healthy node assigned yet. Upload or deploy the project first.']]);
        }

        $dir = rtrim((string) config('panel.source_archive_root'), '/\\').DIRECTORY_SEPARATOR.$project->id;
        File::ensureDirectoryExists($dir, 0775, true);
        $target = $dir.DIRECTORY_SEPARATOR.'files-'.bin2hex(random_bytes(6)).'.tar.gz';

        try {
            $bytes = AgentClient::for($node)->exportVolumeTar($project->volumeName(), $target);
            if ($bytes <= 0 || ! is_file($target)) {
                @unlink($target);
                throw ValidationException::withMessages(['files' => ['The Files volume is empty. Upload or deploy project files first.']]);
            }
            // Validate archive contents right away so an empty volume returns 422 instead of queuing a doomed build.
            $this->sources->assertTarGzHasFiles($target);
        } catch (ValidationException $e) {
            throw $e;
        } catch (OperationException $e) {
            @unlink($target);
            throw ValidationException::withMessages(['files' => [$e->getMessage()]]);
        } catch (AgentException $e) {
            @unlink($target);
            throw ValidationException::withMessages(['files' => ['Unable to export project files from node agent: '.$e->getMessage()]]);
        }

        try {
            $deployment = $this->deployments->queue($project->fresh(), $request->user()?->name ?: 'panel', [
                'from_files' => true,
                'source_archive_override' => $target,
            ]);
        } catch (\Throwable $e) {
            @unlink($target);
            throw $e;
        }

        if (in_array($project->deployment_method, ['zip', 'local'], true)) {
            $project->update(['source_archive_path' => $target]);
        }

        ActivityLogger::log('project.deployed_from_files', "Deployment #{$deployment->number} queued from Files editor for {$project->name}", $project, [
            'deployment_id' => $deployment->id,
            'deployment_number' => $deployment->number,
            'archive_bytes' => $bytes,
        ]);

        return response()->json([
            'data' => $deployment->load('project:id,name,slug,runtime'),
            'message' => "Deployment #{$deployment->number} queued from edited project files.",
        ], 202);
    }

    public function rebuild(Request $request, Project $project): JsonResponse
    {
        $deployment = $this->deployments->queue($project->fresh(), $request->user()?->name ?: 'panel', ['rebuild' => true, 'no_cache' => true]);

        return response()->json(['data' => $deployment->load('project:id,name,slug,runtime'), 'message' => 'Rebuild queued. The image will be rebuilt without Docker cache.'], 202);
    }

    public function rollback(Request $request, Project $project): JsonResponse
    {
        $data = $request->validate(['deployment_id' => ['required', 'uuid']]);
        $target = ProjectDeployment::where('project_id', $project->id)->findOrFail($data['deployment_id']);
        $deployment = $this->deployments->rollback($project->fresh(), $target, $request->user()?->name ?: 'panel');

        return response()->json(['data' => $deployment->load('project:id,name,slug,runtime')], 202);
    }

    public function start(Request $request, Project $project): JsonResponse
    {
        $project = $this->lifecycle->start($project->fresh());

        return response()->json(['data' => $this->detail($project)]);
    }

    public function stop(Request $request, Project $project): JsonResponse
    {
        $project = $this->lifecycle->stop($project->fresh());

        return response()->json(['data' => $this->detail($project)]);
    }

    public function restart(Request $request, Project $project): JsonResponse
    {
        $project = $this->lifecycle->restart($project->fresh());

        return response()->json(['data' => $this->detail($project)]);
    }

    public function logs(Request $request, Project $project): JsonResponse
    {
        $tail = min(2000, max(10, (int) $request->query('tail', 200)));

        return response()->json(['data' => $this->lifecycle->logs($project->fresh(), $tail)]);
    }

    public function deployments(Request $request, Project $project): JsonResponse
    {
        $paginator = $project->deployments()->paginate(min(50, max(5, (int) $request->query('per_page', 10))));
        $paginator->getCollection()->transform(function (ProjectDeployment $d) {
            $d->setAttribute('duration_seconds', $d->durationSeconds());
            $d->makeHidden('build_logs');

            return $d;
        });

        return $this->paginated($paginator);
    }

    public function deploymentShow(Request $request, Project $project, ProjectDeployment $deployment): JsonResponse
    {
        if ($deployment->project_id !== $project->id) {
            abort(404);
        }
        $deployment->setAttribute('duration_seconds', $deployment->durationSeconds());
        $logs = (string) ($deployment->build_logs ?? '');
        $totalBytes = strlen($logs);
        $offset = max(0, (int) $request->query('logs_offset', 0));
        if ($offset > 0 && $offset <= $totalBytes) {
            $deployment->setAttribute('build_logs', substr($logs, $offset));
            $deployment->setAttribute('logs_offset', $offset);
        } else {
            $deployment->setAttribute('logs_offset', 0);
        }
        $deployment->setAttribute('logs_total_bytes', $totalBytes);

        return response()->json(['data' => $deployment->load('project:id,name,slug,runtime')]);
    }

    public function cancelDeployment(Request $request, Project $project, ProjectDeployment $deployment): JsonResponse
    {
        $cancelled = $this->deployments->cancel($project, $deployment, $request->user()?->name ?: 'panel');

        return response()->json([
            'data' => $cancelled->load('project:id,name,slug,runtime'),
            'message' => "Deployment #{$cancelled->number} cancelled.",
        ]);
    }

    public function allDeployments(Request $request): JsonResponse
    {
        $query = ProjectDeployment::with('project:id,name,slug,runtime')->orderByDesc('created_at');
        if ($request->query('status')) {
            $query->where('status', $request->query('status'));
        }
        if ($request->query('project_id')) {
            $query->where('project_id', $request->query('project_id'));
        }
        if ($search = trim((string) $request->query('search', ''))) {
            $query->whereHas('project', fn ($q) => $q->where('name', 'like', "%{$search}%"));
        }
        $paginator = $query->paginate(min(50, max(5, (int) $request->query('per_page', 15))));
        $paginator->getCollection()->transform(function (ProjectDeployment $d) {
            $d->setAttribute('duration_seconds', $d->durationSeconds());
            $d->makeHidden('build_logs');

            return $d;
        });

        return $this->paginated($paginator);
    }

    public function environmentVariables(Project $project): JsonResponse
    {
        $variables = $project->environmentVariables()->orderBy('key')->get()->map(fn (EnvironmentVariable $v) => [
            'id' => $v->id,
            'key' => $v->key,
            'value' => $v->is_secret ? '••••••••••••' : $v->value,
            'is_secret' => $v->is_secret,
            'build_time' => $v->build_time,
            'created_at' => $v->created_at,
        ]);

        return response()->json(['data' => $variables]);
    }

    public function storeEnvironmentVariable(Request $request, Project $project): JsonResponse
    {
        $data = $this->validateEnv($request);
        if ($project->environmentVariables()->where('key', $data['key'])->exists()) {
            throw ValidationException::withMessages(['key' => ['This variable already exists. Update it instead.']]);
        }
        $variable = $project->environmentVariables()->create($data);
        ActivityLogger::log('project.env_created', "Environment variable {$variable->key} added to {$project->name}", $project, ['key' => $variable->key, 'is_secret' => $variable->is_secret]);

        return response()->json(['data' => $this->envResponse($variable)], 201);
    }

    public function updateEnvironmentVariable(Request $request, Project $project, EnvironmentVariable $variable): JsonResponse
    {
        if ($variable->project_id !== $project->id) {
            abort(404);
        }
        $data = $this->validateEnv($request, true);
        if (isset($data['value']) && $data['value'] === '••••••••••••') {
            unset($data['value']);
        }
        if (array_key_exists('key', $data) && $data['key'] !== $variable->key && $project->environmentVariables()->where('key', $data['key'])->exists()) {
            throw ValidationException::withMessages(['key' => ['This variable already exists.']]);
        }
        $variable->update($data);
        ActivityLogger::log('project.env_updated', "Environment variable {$variable->key} updated on {$project->name}", $project, ['key' => $variable->key]);

        return response()->json(['data' => $this->envResponse($variable->fresh())]);
    }

    public function destroyEnvironmentVariable(Project $project, EnvironmentVariable $variable): JsonResponse
    {
        if ($variable->project_id !== $project->id) {
            abort(404);
        }
        $key = $variable->key;
        $variable->delete();
        ActivityLogger::log('project.env_deleted', "Environment variable {$key} removed from {$project->name}", $project, ['key' => $key]);

        return response()->json(['data' => ['deleted' => true]]);
    }

    public function importEnvironmentVariables(Request $request, Project $project): JsonResponse
    {
        $data = $request->validate([
            'content' => ['required', 'string', 'max:262144'],
            'overwrite' => ['sometimes', 'boolean'],
            'auto_secret' => ['sometimes', 'boolean'],
        ]);
        $overwrite = (bool) ($data['overwrite'] ?? true);
        $autoSecret = (bool) ($data['auto_secret'] ?? true);
        $parsed = $this->parseDotEnv($data['content']);
        if ($parsed === []) {
            throw ValidationException::withMessages(['content' => ['No valid KEY=VALUE entries were found in the pasted .env text.']]);
        }

        $created = 0;
        $updated = 0;
        $skipped = 0;
        $existing = $project->environmentVariables()->get()->keyBy('key');

        foreach ($parsed as $key => $value) {
            $isSecret = $autoSecret && (bool) preg_match('/(SECRET|PASSWORD|PASS|TOKEN|PRIVATE|API_KEY|APP_KEY|AUTH|CREDENTIAL|DSN|SIGNATURE)/i', $key);
            $current = $existing->get($key);
            if ($current) {
                if (! $overwrite) {
                    $skipped++;
                    continue;
                }
                $current->update(['value' => $value, 'is_secret' => $current->is_secret || $isSecret]);
                $updated++;
            } else {
                $project->environmentVariables()->create([
                    'key' => $key,
                    'value' => $value,
                    'is_secret' => $isSecret,
                    'build_time' => false,
                ]);
                $created++;
            }
        }

        ActivityLogger::log('project.env_imported', "Bulk imported .env variables into {$project->name}", $project, [
            'created' => $created,
            'updated' => $updated,
            'skipped' => $skipped,
        ]);

        return response()->json([
            'data' => [
                'created' => $created,
                'updated' => $updated,
                'skipped' => $skipped,
                'total' => count($parsed),
            ],
            'message' => "Imported {$created} new, updated {$updated}".($skipped > 0 ? ", skipped {$skipped}" : '').' environment variable(s). Redeploy to apply.',
        ]);
    }

    public function exportEnvironmentVariables(Request $request, Project $project): JsonResponse
    {
        $includeSecrets = $request->boolean('include_secrets', false);
        $lines = [];
        foreach ($project->environmentVariables()->orderBy('key')->get() as $v) {
            $val = $v->is_secret && ! $includeSecrets ? '••••••••••••' : (string) $v->value;
            if ($val !== '' && preg_match('/[\s#"\'\\\\]/', $val)) {
                $val = '"'.str_replace(['\\', '"', "\n", "\r"], ['\\\\', '\"', '\n', ''], $val).'"';
            }
            $lines[] = "{$v->key}={$val}";
        }
        if ($includeSecrets) {
            ActivityLogger::log('project.env_exported_with_secrets', "Environment variables including secrets exported for {$project->name}", $project, [
                'count' => count($lines),
            ]);
        }

        return response()->json([
            'data' => [
                'filename' => $project->slug.'.env',
                'content' => implode("\n", $lines),
                'count' => count($lines),
            ],
        ]);
    }

    /** @return array<string, string> */
    protected function parseDotEnv(string $content): array
    {
        $result = [];
        foreach (preg_split('/\r\n|\r|\n/', $content) ?: [] as $rawLine) {
            $line = trim($rawLine);
            if ($line === '' || str_starts_with($line, '#')) {
                continue;
            }
            if (str_starts_with($line, 'export ')) {
                $line = trim(substr($line, 7));
            }
            $pos = strpos($line, '=');
            if ($pos === false) {
                continue;
            }
            $key = trim(substr($line, 0, $pos));
            if (! preg_match('/^[A-Za-z_][A-Za-z0-9_]{0,127}$/', $key)) {
                continue;
            }
            $value = trim(substr($line, $pos + 1));
            if (strlen($value) >= 2 && (($value[0] === '"' && str_ends_with($value, '"')) || ($value[0] === "'" && str_ends_with($value, "'")))) {
                $quote = $value[0];
                $value = substr($value, 1, -1);
                if ($quote === '"') {
                    $value = str_replace(['\n', '\r', '\"', '\\\\'], ["\n", "\r", '"', '\\'], $value);
                }
            } else {
                // Strip inline comment preceded by whitespace for unquoted values.
                $hashPos = strpos($value, ' #');
                if ($hashPos !== false) {
                    $value = rtrim(substr($value, 0, $hashPos));
                }
            }
            $result[$key] = $value;
        }

        return $result;
    }

    // ---- SFTP drop folder -------------------------------------------------

    public function enableSftp(Request $request, Project $project): JsonResponse
    {
        $data = $request->validate([
            'sftp_port' => ['sometimes', 'nullable', 'integer', 'min:1024', 'max:65535'],
        ]);
        try {
            $project = $this->sftp->enable($project, isset($data['sftp_port']) ? (int) $data['sftp_port'] : null);
        } catch (\App\Exceptions\OperationException $e) {
            throw ValidationException::withMessages(['sftp' => [$e->getMessage()]]);
        }

        return response()->json(['data' => $this->detail($project), 'message' => 'SFTP drop folder enabled. Files uploaded there appear in the Files tab.']);
    }

    public function revealSftp(Request $request, Project $project): JsonResponse
    {
        try {
            $credentials = $this->sftp->credentials($project, $request);
        } catch (\App\Exceptions\OperationException $e) {
            throw ValidationException::withMessages(['sftp' => [$e->getMessage()]]);
        }

        return response()->json(['data' => $credentials]);
    }

    public function rotateSftp(Project $project): JsonResponse
    {
        try {
            $project = $this->sftp->rotate($project);
        } catch (\App\Exceptions\OperationException $e) {
            throw ValidationException::withMessages(['sftp' => [$e->getMessage()]]);
        }

        return response()->json(['data' => $this->detail($project), 'message' => 'SFTP password rotated. Previous credentials no longer work.']);
    }

    public function disableSftp(Project $project): JsonResponse
    {
        try {
            $project = $this->sftp->disable($project);
        } catch (\App\Exceptions\OperationException $e) {
            throw ValidationException::withMessages(['sftp' => [$e->getMessage()]]);
        }

        return response()->json(['data' => $this->detail($project), 'message' => 'SFTP drop folder disabled.']);
    }

    public function detectArchive(Request $request): JsonResponse
    {
        $request->validate(['source' => ['required', 'file', 'max:524288']]);
        $file = $request->file('source');
        if (! $file->isValid() || strtolower($file->getClientOriginalExtension()) !== 'zip') {
            throw ValidationException::withMessages(['source' => ['Upload a valid .zip archive to detect its runtime.']]);
        }
        try {
            $detected = $this->runtimes->detectFromZip($file->getRealPath());
        } catch (OperationException $e) {
            throw ValidationException::withMessages(['source' => [$e->getMessage()]]);
        }

        return response()->json(['data' => $detected]);
    }

    /**
     * Auto-detect runtime, framework, build command, startup command, port, and health path
     * from either a Git repository URL or an uploaded ZIP archive before creating a project.
     */
    public function detectSource(Request $request): JsonResponse
    {
        if ($request->hasFile('source')) {
            return $this->detectArchive($request);
        }

        $data = $request->validate([
            'deployment_method' => ['required', Rule::in(['github', 'gitlab', 'git', 'dockerfile', 'docker_compose'])],
            'repo_url' => ['required', 'string', 'max:2048'],
            'repo_branch' => ['sometimes', 'nullable', 'string', 'max:120', 'regex:/^[a-zA-Z0-9._\/-]*$/'],
            'source_token' => ['sometimes', 'nullable', 'string', 'max:2000'],
        ]);

        $repoUrl = $this->normalizeRepoUrl($data['deployment_method'], $data['repo_url']);
        if (! $repoUrl) {
            throw ValidationException::withMessages(['repo_url' => ['Enter a valid repository URL.']]);
        }
        try {
            SsrfGuard::assertPublicUrl($repoUrl, ['https', 'http']);
        } catch (\Throwable $e) {
            throw ValidationException::withMessages(['repo_url' => [$e->getMessage()]]);
        }

        $probeProject = new Project([
            'deployment_method' => $data['deployment_method'],
            'repo_url' => $repoUrl,
            'repo_branch' => $data['repo_branch'] ?: 'main',
            'source_token' => $data['source_token'] ?? null,
        ]);
        $probeProject->id = 'probe-'.bin2hex(random_bytes(4));

        $workspace = null;
        try {
            $prepared = $this->sources->prepare($probeProject);
            $workspace = $prepared['workspace'];
            $detected = $this->runtimes->detect($workspace);
            $template = RuntimeTemplate::where('slug', $detected['runtime'])->first();
            $detected['default_port'] ??= $template?->default_port ?? 3000;
            $detected['health_path'] ??= $template?->health_path ?? '/';
            if (! empty($detected['is_worker'])) {
                $detected['health_path'] = '';
            }
            $detected['default_version'] = $template?->default_version;
            $detected['commit_sha'] = $prepared['commit_sha'] ?? null;

            return response()->json(['data' => $detected]);
        } catch (OperationException $e) {
            throw ValidationException::withMessages(['repo_url' => [$e->getMessage()]]);
        } finally {
            if ($workspace) {
                File::deleteDirectory(dirname($workspace));
            }
        }
    }

    /**
     * Auto-detect runtime & startup command for an existing project from its configured
     * Git repository or uploaded ZIP archive, and optionally apply the detected settings.
     */
    public function detectProject(Request $request, Project $project): JsonResponse
    {
        $apply = $request->boolean('apply', false);
        $method = $project->deployment_method;

        if ($method === 'image') {
            return response()->json([
                'data' => [
                    'runtime' => 'image',
                    'framework' => 'Prebuilt Docker image',
                    'start_command' => $project->start_command,
                    'effective_start_command' => $project->start_command ?: 'Docker image default CMD',
                    'default_port' => $project->port,
                    'health_path' => $project->health_path,
                ],
                'message' => 'Prebuilt Docker images use their own image CMD unless you set a custom start command.',
            ]);
        }

        $workspace = null;
        try {
            if (in_array($method, ['zip', 'local'], true)) {
                if (! $project->source_archive_path || ! is_file($project->source_archive_path)) {
                    throw ValidationException::withMessages(['source' => ['Upload a ZIP archive first to auto-detect startup commands.']]);
                }
                if (str_ends_with(strtolower($project->source_archive_path), '.zip')) {
                    $detected = $this->runtimes->detectFromZip($project->source_archive_path);
                } else {
                    $prepared = $this->sources->prepare($project);
                    $workspace = $prepared['workspace'];
                    $detected = $this->runtimes->detect($workspace);
                    $template = RuntimeTemplate::where('slug', $detected['runtime'])->first();
                    $detected['default_port'] ??= $template?->default_port ?? $project->port;
                    $detected['health_path'] ??= $template?->health_path ?? '/';
                    if (! empty($detected['is_worker'])) {
                        $detected['health_path'] = '';
                    }
                    $detected['default_version'] = $template?->default_version;
                }
            } else {
                $prepared = $this->sources->prepare($project);
                $workspace = $prepared['workspace'];
                $detected = $this->runtimes->detect($workspace);
                $template = RuntimeTemplate::where('slug', $detected['runtime'])->first();
                $detected['default_port'] ??= $template?->default_port ?? $project->port;
                $detected['health_path'] ??= $template?->health_path ?? '/';
                if (! empty($detected['is_worker'])) {
                    $detected['health_path'] = '';
                }
                $detected['default_version'] = $template?->default_version;
            }
        } catch (OperationException $e) {
            throw ValidationException::withMessages(['source' => [$e->getMessage()]]);
        } finally {
            if ($workspace) {
                File::deleteDirectory(dirname($workspace));
            }
        }

        $effectiveRuntime = $this->runtimes->resolveRuntime($project, $detected);
        $resolvedStart = $this->runtimes->resolveStartCommand($project, $effectiveRuntime, $detected);
        $detected['effective_start_command'] = $resolvedStart ?? ($detected['effective_start_command'] ?? null);

        $update = ['detected_meta' => $detected];
        if ($apply) {
            if (! empty($detected['start_command'])) {
                $update['start_command'] = $detected['start_command'];
            } else {
                // Container-managed runtimes (Laravel PHP-FPM, React/Vue/Static Nginx, Go) run image CMD.
                $update['start_command'] = null;
            }
            if (! empty($detected['default_port']) && $project->status !== 'running') {
                $update['port'] = (int) $detected['default_port'];
            }
            if (array_key_exists('health_path', $detected) && $detected['health_path'] !== null) {
                $update['health_path'] = $detected['health_path'] === '' ? null : $detected['health_path'];
            }
            $buildConfig = $project->build_config ?? [];
            if (! empty($detected['build_command'])) {
                $buildConfig['build_command'] = $detected['build_command'];
            }
            if (! empty($detected['output_directory'])) {
                $buildConfig['output_directory'] = $detected['output_directory'];
            }
            if (! empty($detected['package_manager'])) {
                $buildConfig['package_manager'] = $detected['package_manager'];
            }
            $update['build_config'] = $buildConfig;
        }
        $project->update($update);

        ActivityLogger::log('project.detected', "Auto-detected runtime and startup command for {$project->name}", $project, [
            'runtime' => $detected['runtime'] ?? null,
            'framework' => $detected['framework'] ?? null,
            'start_command' => $detected['effective_start_command'] ?? null,
            'applied' => $apply,
        ]);

        return response()->json([
            'data' => $detected,
            'project' => $this->detail($project->fresh()),
            'message' => $apply
                ? 'Auto-detected '.($detected['framework'] ?: $detected['runtime']).' and applied startup command. Redeploy to activate.'
                : 'Auto-detected '.($detected['framework'] ?: $detected['runtime']).' ('.($detected['effective_start_command'] ?: 'runtime default').').',
        ]);
    }

    public function uploadSource(Request $request, Project $project): JsonResponse
    {
        if (! in_array($project->deployment_method, ['zip', 'local'], true)) {
            throw ValidationException::withMessages(['source' => ['Source archives are only used by ZIP and local (cloudctl) projects.']]);
        }
        $this->storeUploadedZip($request, $project);

        $detected = null;
        $filesSynced = false;
        $willDeployNow = $request->boolean('deploy') || $request->boolean('skip_sync');
        if ($project->source_archive_path && is_file($project->source_archive_path)) {
            try {
                $detected = $this->runtimes->detectFromZip($project->source_archive_path);
                $project->update(['detected_meta' => $detected]);
            } catch (\Throwable) {
                // Detection is best-effort; full detection also runs during deployment.
            }
            // Only sync synchronously on upload-only requests. When deploying immediately,
            // the background deployment worker syncs the workspace to the Files volume
            // so large ZIP uploads never hit HTTP proxy timeouts.
            if (! $willDeployNow) {
                $filesSynced = $this->deployments->syncArchiveToVolume($project->fresh(), $project->source_archive_path);
            }
        }

        $deployment = null;
        if ($request->boolean('deploy')) {
            $deployment = $this->deployments->queue(
                $project->fresh(),
                $request->user()?->name ?: 'panel',
                $filesSynced ? ['skip_volume_sync' => true] : [],
            );
        }

        return response()->json([
            'data' => [
                'uploaded' => true,
                'files_synced' => $filesSynced,
                'size_bytes' => is_file($project->source_archive_path) ? filesize($project->source_archive_path) : 0,
                'detected' => $detected,
                'deployment' => $deployment?->load('project:id,name,slug,runtime'),
            ],
            'message' => $deployment
                ? "Source uploaded and deployment #{$deployment->number} queued."
                : ($filesSynced ? 'Source archive uploaded and synced to Files tab.' : 'Source archive uploaded.'),
        ]);
    }

    // ---- helpers -------------------------------------------------------

    protected function storeUploadedZip(Request $request, Project $project): void
    {
        $request->validate(['source' => ['required', 'file', 'max:524288']]); // 512 MB in KB
        $file = $request->file('source');
        if (! $file->isValid() || strtolower($file->getClientOriginalExtension()) !== 'zip') {
            throw ValidationException::withMessages(['source' => ['Upload a valid .zip archive.']]);
        }
        $dir = rtrim((string) config('panel.source_archive_root'), '/\\').DIRECTORY_SEPARATOR.$project->id;
        File::ensureDirectoryExists($dir, 0775, true);
        $target = $dir.DIRECTORY_SEPARATOR.'source.zip';
        $tmp = $dir.DIRECTORY_SEPARATOR.'source-uploading.zip';
        $file->move($dir, 'source-uploading.zip');
        $zip = new \ZipArchive();
        if ($zip->open($tmp) !== true) {
            @unlink($tmp);
            throw ValidationException::withMessages(['source' => ['The uploaded file is not a readable ZIP archive.']]);
        }
        $zip->close();
        @rename($tmp, $target);
        $project->update(['source_archive_path' => $target]);
        ActivityLogger::log('project.source_uploaded', "Source archive uploaded for {$project->name}", $project, ['size_bytes' => filesize($target)]);
    }

    protected function validateProject(Request $request, bool $creating): array
    {
        $required = $creating ? 'required' : 'sometimes';
        $rules = [
            'name' => [$required, 'string', 'min:2', 'max:120'],
            'description' => ['sometimes', 'nullable', 'string', 'max:2000'],
            'type' => ['sometimes', Rule::in(['application', 'static', 'custom'])],
            'runtime' => ['sometimes', Rule::in(RuntimeService::availableRuntimes())],
            'runtime_version' => ['sometimes', 'nullable', 'string', 'max:32', 'regex:/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/'],
            'deployment_method' => [$required, Rule::in(['github', 'gitlab', 'git', 'zip', 'local', 'dockerfile', 'docker_compose', 'image'])],
            'repo_url' => ['sometimes', 'nullable', 'string', 'max:2048'],
            'repo_branch' => ['sometimes', 'nullable', 'string', 'max:120', 'regex:/^[a-zA-Z0-9._\/-]*$/'],
            'image' => ['sometimes', 'nullable', 'string', 'max:300'],
            'source_token' => ['sometimes', 'nullable', 'string', 'max:2000'],
            'build_config' => ['sometimes', 'array'],
            'build_config.custom_nginx_config' => ['sometimes', 'nullable', 'string', 'max:65536'],
            'addons' => ['sometimes', 'array', 'max:'.count(AddonService::ids())],
            'addons.*' => ['string', 'distinct', Rule::in(AddonService::ids())],
            'start_command' => ['sometimes', 'nullable', 'string', 'max:4000'],
            'working_directory' => ['sometimes', 'nullable', 'string', 'max:512', 'regex:/^\/[a-zA-Z0-9._\/-]*$/'],
            'port' => ['sometimes', 'integer', 'min:1', 'max:65535'],
            'host_port' => ['sometimes', 'nullable', 'integer', 'min:1024', 'max:65535'],
            'expose_host_port' => ['sometimes', 'boolean'],
            'health_path' => ['sometimes', 'nullable', 'string', 'max:255', 'regex:/^(\/[a-zA-Z0-9._~\/+?=-]*)?$/'],
            'health_check_grace_seconds' => ['sometimes', 'integer', 'min:10', 'max:600'],
            'cpu_limit' => ['sometimes', 'numeric', 'min:0.1', 'max:64'],
            'memory_limit_mb' => ['sometimes', 'integer', 'min:64', 'max:262144'],
            'storage_limit_mb' => ['sometimes', 'integer', 'min:128', 'max:1048576'],
            'node_id' => ['sometimes', 'nullable', 'uuid', 'exists:nodes,id'],
            'auto_deploy' => ['sometimes', 'boolean'],
            'auto_domain' => ['sometimes', 'boolean'],
            'backup_schedule' => ['sometimes', 'nullable', Rule::in(['hourly', 'every_6_hours', 'daily', 'weekly'])],
            'backup_retention_days' => ['sometimes', 'nullable', 'integer', 'min:1', 'max:365'],
            'environment_variables' => ['sometimes', 'array', 'max:100'],
            'environment_variables.*.key' => ['required', 'string', 'max:128', 'regex:/^[A-Za-z_][A-Za-z0-9_]*$/'],
            'environment_variables.*.value' => ['nullable', 'string', 'max:65536'],
            'environment_variables.*.is_secret' => ['sometimes', 'boolean'],
            'environment_variables.*.build_time' => ['sometimes', 'boolean'],
        ];
        $data = $request->validate($rules);
        if (isset($data['environment_variables'])) {
            $keys = array_map(fn ($v) => $v['key'] ?? '', $data['environment_variables']);
            if (count($keys) !== count(array_unique($keys))) {
                throw ValidationException::withMessages(['environment_variables' => ['Environment variable keys must be unique.']]);
            }
        }

        return $data;
    }

    /**
     * Add-ons are injected into Dockerfiles generated by Cloud Panel. Projects
     * that bring their own image definition manage their packages themselves.
     */
    protected function assertAddonsSupported(array $addons, string $method, string $runtime, ?RuntimeTemplate $template = null): void
    {
        if ($addons === []) {
            return;
        }
        if (in_array($method, ['image', 'dockerfile', 'docker_compose'], true)) {
            throw ValidationException::withMessages([
                'addons' => ['Add-ons are only available for Cloud Panel-managed runtimes. Custom Dockerfile, Compose and prebuilt image projects install their own packages.'],
            ]);
        }
        if (! AddonService::supportsRuntime($runtime, $template)) {
            throw ValidationException::withMessages([
                'addons' => ['Add-ons are not available for this runtime. Use a bot or server runtime such as Node.js, Python, PHP or Go.'],
            ]);
        }
    }

    protected function validateEnv(Request $request, bool $updating = false): array
    {
        $data = $request->validate([
            'key' => [$updating ? 'sometimes' : 'required', 'string', 'max:128', 'regex:/^[A-Za-z_][A-Za-z0-9_]*$/'],
            'value' => [$updating ? 'sometimes' : 'present', 'nullable', 'string', 'max:65536'],
            'is_secret' => ['sometimes', 'boolean'],
            'build_time' => ['sometimes', 'boolean'],
        ]);
        if (array_key_exists('value', $data)) {
            $data['value'] = (string) ($data['value'] ?? '');
        }

        return $data;
    }

    protected function envResponse(EnvironmentVariable $variable): array
    {
        return [
            'id' => $variable->id,
            'key' => $variable->key,
            'value' => $variable->is_secret ? '••••••••••••' : $variable->value,
            'is_secret' => $variable->is_secret,
            'build_time' => $variable->build_time,
            'created_at' => $variable->created_at,
        ];
    }

    protected function detail(Project $project): array
    {
        $project->load([
            'node:id,name,status,location,labels,hostname',
            'activeDeployment',
            'latestDeployment',
            'domains.certificate',
            'environmentVariables' => fn ($q) => $q->orderBy('key'),
            'databases.credentials' => fn ($q) => $q->select(['id', 'database_instance_id', 'username', 'database_name', 'privileges', 'is_default']),
        ]);
        $project->activeDeployment?->makeHidden('build_logs');
        $project->latestDeployment?->makeHidden('build_logs');
        $project->activeDeployment?->setAttribute('duration_seconds', $project->activeDeployment->durationSeconds());
        $project->latestDeployment?->setAttribute('duration_seconds', $project->latestDeployment->durationSeconds());
        $this->attachStats(collect([$project]));
        $project->setAttribute('environment_variables', $project->environmentVariables->map(fn (EnvironmentVariable $v) => $this->envResponse($v))->values());
        $project->setAttribute('webhook_url', rtrim((string) config('panel.url'), '/').'/api/webhooks/github/'.$project->id);
        $project->setAttribute('sftp_enabled', $project->sftp_username !== null && $project->sftp_password !== null && $project->sftp_port !== null);
        $this->appendDirectAccess($project);
        $project->setRelation('environmentVariables', $project->environmentVariables->map(function (EnvironmentVariable $v) {
            $v->setAttribute('value', $v->is_secret ? '••••••••••••' : $v->value);

            return $v;
        }));
        $project->makeHidden(['environmentVariables']);

        return $project->toArray();
    }

    protected function appendDirectAccess(Project $project): void
    {
        $fallback = app()->runningInConsole() ? null : request()->getHost();
        $host = $this->ports->publicHost($project, $fallback);
        $exposed = $project->expose_host_port !== false;
        $project->setAttribute('public_host', $host);
        $project->setAttribute('direct_url', $exposed && $project->host_port && $host ? 'http://'.$host.':'.$project->host_port : null);
        $preview = $this->domains->previewAutoHost($project, $project->node);
        $project->setAttribute('auto_domain_preview', $preview['host'] ?? null);
        $project->setAttribute('auto_domain_source', $preview['source'] ?? null);
    }

    protected function resolveHostPort(mixed $requested, ?Node $node, ?string $ignoreProjectId): int
    {
        $ownContainers = [];
        if ($ignoreProjectId) {
            $existing = Project::with('activeDeployment')->find($ignoreProjectId);
            if ($existing?->activeDeployment?->container_name) {
                $ownContainers[] = $existing->activeDeployment->container_name;
            }
            if ($existing?->sftp_container_name) {
                $ownContainers[] = $existing->sftp_container_name;
            }
        }
        try {
            if ($requested !== null && $requested !== '') {
                $port = (int) $requested;
                $this->ports->assertAvailable($port, $node, $ignoreProjectId, $ownContainers);

                return $port;
            }

            return $this->ports->allocate($node, $ignoreProjectId, $ownContainers);
        } catch (OperationException $e) {
            throw ValidationException::withMessages(['host_port' => [$e->getMessage()]]);
        }
    }

    protected function attachStats($projects): void
    {
        $pairs = [];
        foreach ($projects as $project) {
            $d = $project->activeDeployment;
            if ($d && $d->container_name && $project->node_id) {
                $pairs[$project->node_id.'|'.$d->container_name] = $project->id;
            }
        }
        if ($pairs === []) {
            foreach ($projects as $project) {
                $project->setAttribute('stats', null);
            }

            return;
        }
        $containers = Container::where(function ($q) use ($pairs) {
            foreach ($pairs as $key => $projectId) {
                [$nodeId, $name] = explode('|', $key, 2);
                $q->orWhere(fn ($sub) => $sub->where('node_id', $nodeId)->where('name', $name));
            }
        })->get()->keyBy(fn (Container $c) => $c->node_id.'|'.$c->name);
        foreach ($projects as $project) {
            $d = $project->activeDeployment;
            $key = $d && $project->node_id ? $project->node_id.'|'.$d->container_name : null;
            $project->setAttribute('stats', $key ? ($containers->get($key)?->stats) : null);
        }
    }

    protected function uniqueSlug(string $name): string
    {
        $base = Str::slug($name) ?: 'project';
        $base = substr($base, 0, 40);
        $slug = $base;
        $i = 1;
        while (Project::where('slug', $slug)->exists()) {
            $slug = substr($base, 0, 36).'-'.(++$i);
        }

        return $slug;
    }

    protected function normalizeRepoUrl(string $method, ?string $url): ?string
    {
        $url = $url !== null ? trim($url) : null;
        if (! $url) {
            return null;
        }
        if ($method === 'github' && ! str_starts_with($url, 'http://') && ! str_starts_with($url, 'https://')) {
            $url = 'https://github.com/'.trim($url, '/').'.git';
        }
        if ($method === 'gitlab' && ! str_starts_with($url, 'http://') && ! str_starts_with($url, 'https://')) {
            $url = 'https://gitlab.com/'.trim($url, '/').'.git';
        }
        if (str_ends_with($url, '.git') === false && in_array($method, ['github', 'gitlab'], true) && ! str_contains($url, '?')) {
            // keep URL as entered; git clone works with or without .git suffix on GitHub/GitLab
        }

        return rtrim($url, '/');
    }

    protected function assertImageReference(?string $image): void
    {
        $image = trim((string) $image);
        if ($image === '' || ! preg_match('/^[a-zA-Z0-9][a-zA-Z0-9._\/:@-]{0,299}$/', $image)) {
            throw ValidationException::withMessages(['image' => ['Enter a valid Docker image reference, for example nginx:1.27-alpine.']]);
        }
    }

    protected function sanitizeBuildConfig(array $input): array
    {
        unset($input['registry_password']);
        $clean = [];
        foreach ($input as $key => $value) {
            if (! is_string($key) || ! preg_match('/^[a-zA-Z0-9_.-]{1,64}$/', $key)) {
                continue;
            }
            if (is_array($value)) {
                $sub = [];
                foreach ($value as $k => $v) {
                    if (is_scalar($v) && is_string($k) && preg_match('/^[A-Za-z0-9_.-]{1,128}$/', $k)) {
                        $sub[$k] = is_bool($v) ? $v : (string) $v;
                    }
                }
                $clean[$key] = $sub;
            } elseif (is_scalar($value) || $value === null) {
                $clean[$key] = $value;
            }
        }

        return $clean;
    }

    protected function paginated($paginator): JsonResponse
    {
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
}
