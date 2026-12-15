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
use App\Services\DeploymentService;
use App\Services\ProjectLifecycleService;
use App\Services\RuntimeService;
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
    ) {}

    public function index(Request $request): JsonResponse
    {
        $query = Project::with(['node:id,name,status,location', 'activeDeployment', 'latestDeployment'])->withCount('domains');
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
            default => $runtime,
        };

        $repoUrl = $this->normalizeRepoUrl($method, $data['repo_url'] ?? null);
        $template = RuntimeTemplate::where('slug', $runtime)->first();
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
        if (isset($data['node_id'])) {
            $node = Node::find($data['node_id']);
            if (! $node || ! $node->isHealthy()) {
                throw ValidationException::withMessages(['node_id' => ['The selected node is not online or is in maintenance mode.']]);
            }
        }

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
            'start_command' => $data['start_command'] ?? null,
            'working_directory' => $data['working_directory'] ?? null,
            'port' => (int) $port,
            'health_path' => $healthPath === '' ? null : $healthPath,
            'health_check_grace_seconds' => $data['health_check_grace_seconds'] ?? 60,
            'cpu_limit' => $data['cpu_limit'] ?? 1,
            'memory_limit_mb' => $data['memory_limit_mb'] ?? 512,
            'storage_limit_mb' => $data['storage_limit_mb'] ?? 1024,
            'status' => 'draft',
            'desired_state' => 'stopped',
            'node_id' => $data['node_id'] ?? null,
            'auto_deploy' => (bool) ($data['auto_deploy'] ?? false),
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

        ActivityLogger::log('project.created', "Project {$project->name} created", $project, ['runtime' => $runtime, 'deployment_method' => $method]);
        if (in_array($method, ['zip', 'local'], true) && $request->hasFile('source')) {
            $this->storeUploadedZip($request, $project);
        }

        return response()->json(['data' => $this->detail($project)], 201);
    }

    public function show(Project $project): JsonResponse
    {
        return response()->json(['data' => $this->detail($project)]);
    }

    public function update(Request $request, Project $project): JsonResponse
    {
        $data = $this->validateProject($request, false);
        $method = $data['deployment_method'] ?? $project->deployment_method;
        $runtime = $data['runtime'] ?? $project->runtime;

        if (isset($data['deployment_method'])) {
            if (! in_array($project->status, ['draft', 'stopped', 'failed'], true)) {
                throw ValidationException::withMessages(['deployment_method' => ['Stop the project before changing its deployment method.']]);
            }
            $runtime = match ($method) {
                'image' => 'image',
                'dockerfile' => 'dockerfile',
                'docker_compose' => 'docker_compose',
                default => ($data['runtime'] ?? ($project->runtime === 'auto' ? 'auto' : $project->runtime)),
            };
        }
        if (isset($data['node_id']) && $data['node_id'] !== $project->node_id) {
            if ($project->activeDeployment && $project->status === 'running') {
                throw ValidationException::withMessages(['node_id' => ['Stop the project before moving it to a different node.']]);
            }
            $node = Node::find($data['node_id']);
            if (! $node || ! $node->isHealthy()) {
                throw ValidationException::withMessages(['node_id' => ['The selected node is not online or is in maintenance mode.']]);
            }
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
        if ($request->hasFile('source')) {
            if (! in_array($project->deployment_method, ['zip', 'local'], true)) {
                throw ValidationException::withMessages(['source' => ['Source archives can only be uploaded for ZIP or local (cloudctl) projects.']]);
            }
            $this->storeUploadedZip($request, $project);
        }
        $deployment = $this->deployments->queue($project->fresh(), $request->user()?->name ?: 'panel');

        return response()->json(['data' => $deployment->load('project:id,name,slug,runtime')], 202);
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

    public function deploymentShow(Project $project, ProjectDeployment $deployment): JsonResponse
    {
        if ($deployment->project_id !== $project->id) {
            abort(404);
        }
        $deployment->setAttribute('duration_seconds', $deployment->durationSeconds());

        return response()->json(['data' => $deployment->load('project:id,name,slug,runtime')]);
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

    public function uploadSource(Request $request, Project $project): JsonResponse
    {
        if (! in_array($project->deployment_method, ['zip', 'local'], true)) {
            throw ValidationException::withMessages(['source' => ['Source archives are only used by ZIP and local (cloudctl) projects.']]);
        }
        $this->storeUploadedZip($request, $project);

        return response()->json(['data' => ['uploaded' => true, 'size_bytes' => is_file($project->source_archive_path) ? filesize($project->source_archive_path) : 0]]);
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
            'start_command' => ['sometimes', 'nullable', 'string', 'max:4000'],
            'working_directory' => ['sometimes', 'nullable', 'string', 'max:512', 'regex:/^\/[a-zA-Z0-9._\/-]*$/'],
            'port' => ['sometimes', 'integer', 'min:1', 'max:65535'],
            'health_path' => ['sometimes', 'nullable', 'string', 'max:255', 'regex:/^(\/[a-zA-Z0-9._~!$&\'()*+,;=:@%?\/-]*)?$/'],
            'health_check_grace_seconds' => ['sometimes', 'integer', 'min:10', 'max:600'],
            'cpu_limit' => ['sometimes', 'numeric', 'min:0.1', 'max:64'],
            'memory_limit_mb' => ['sometimes', 'integer', 'min:64', 'max:262144'],
            'storage_limit_mb' => ['sometimes', 'integer', 'min:128', 'max:1048576'],
            'node_id' => ['sometimes', 'nullable', 'uuid', 'exists:nodes,id'],
            'auto_deploy' => ['sometimes', 'boolean'],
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
            'node:id,name,status,location,labels',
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
        $project->setRelation('environmentVariables', $project->environmentVariables->map(function (EnvironmentVariable $v) {
            $v->setAttribute('value', $v->is_secret ? '••••••••••••' : $v->value);

            return $v;
        }));
        $project->makeHidden(['environmentVariables']);

        return $project->toArray();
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
