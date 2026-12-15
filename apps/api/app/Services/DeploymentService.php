<?php

namespace App\Services;

use App\Models\Container;
use App\Models\DeploymentJob;
use App\Models\Node;
use App\Models\Project;
use App\Models\ProjectDeployment;
use App\Services\Agent\AgentClient;
use App\Services\Agent\AgentException;
use Carbon\CarbonInterface;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\File;
use Illuminate\Support\Facades\Log;
use App\Exceptions\OperationException;
use Symfony\Component\HttpKernel\Exception\ConflictHttpException;
use Symfony\Component\HttpKernel\Exception\UnprocessableEntityHttpException;
use Symfony\Component\Yaml\Yaml;

class DeploymentService
{
    public function __construct(
        private readonly RuntimeService $runtime,
        private readonly SourceManager $sources,
        private readonly TarService $tar,
        private readonly TraefikService $traefik,
        private readonly DatabaseEnvService $databaseEnv,
        private readonly AlertService $alerts,
        private readonly SettingsService $settings,
    ) {}

    public function queue(Project $project, string $triggeredBy = 'panel', array $meta = []): ProjectDeployment
    {
        return $this->createQueuedDeployment($project, $triggeredBy, null, $meta);
    }

    /**
     * Queue a zero-downtime replacement container so Traefik picks up new or
     * changed domain labels. No-op for stopped projects (labels apply next deploy).
     */
    public function queueRoutingSync(Project $project): ?DeploymentJob
    {
        $project->refresh();
        if ($project->status !== 'running' || $project->desired_state !== 'running' || ! $project->active_deployment_id) {
            return null;
        }
        // Coalesce duplicate queued syncs, but if one is already running, queue a
        // follow-up so edits made while it was in flight are still applied.
        $existing = DeploymentJob::where('project_id', $project->id)->where('type', 'sync_routing')->where('status', 'queued')->exists();
        if ($existing) {
            return null;
        }
        $job = DeploymentJob::create([
            'project_id' => $project->id,
            'project_deployment_id' => null,
            'type' => 'sync_routing',
            'status' => 'queued',
            'payload' => ['project_id' => $project->id],
        ]);
        \App\Jobs\DeployProjectJob::dispatch($job->id);

        return $job;
    }

    public function rollback(Project $project, ProjectDeployment $target, string $triggeredBy = 'panel'): ProjectDeployment
    {
        if ($target->project_id !== $project->id) {
            throw new UnprocessableEntityHttpException('The selected deployment does not belong to this project.');
        }
        if ($target->status !== 'success' || ! $target->image_tag) {
            throw new UnprocessableEntityHttpException('Only successful image-based deployments can be rolled back to.');
        }
        $meta = array_merge($target->meta ?? [], [
            'rollback_target_number' => $target->number,
            'start_command' => $target->meta['start_command'] ?? null,
            'runtime' => $target->meta['runtime'] ?? 'image',
            'port' => $target->meta['port'] ?? $project->port,
            'health_path' => $target->meta['health_path'] ?? $project->health_path,
            'prebuilt_image' => $target->image_tag,
        ]);

        return $this->createQueuedDeployment($project, $triggeredBy, $target, $meta, 'rollback');
    }

    protected function createQueuedDeployment(Project $project, string $triggeredBy, ?ProjectDeployment $rollbackOf, array $meta, string $jobType = 'deploy'): ProjectDeployment
    {
        return Cache::lock('deploy:'.$project->id, 15)->block(5, function () use ($project, $triggeredBy, $rollbackOf, $meta, $jobType) {
            $project->refresh();
            $live = $project->deployments()->whereIn('status', ['queued', 'preparing', 'building', 'deploying', 'healthcheck'])->exists();
            if ($live) {
                throw new ConflictHttpException('A deployment is already in progress for this project.');
            }

            $node = $this->selectNode($project);

            return DB::transaction(function () use ($project, $node, $triggeredBy, $rollbackOf, $meta, $jobType) {
                $number = ((int) ProjectDeployment::where('project_id', $project->id)->lockForUpdate()->max('number')) + 1;
                $deployment = ProjectDeployment::create([
                    'project_id' => $project->id,
                    'number' => $number,
                    'status' => 'queued',
                    'step' => 'Waiting for worker',
                    'progress' => 0,
                    'rollback_of_id' => $rollbackOf?->id,
                    'triggered_by' => $triggeredBy,
                    'meta' => $meta ?: null,
                ]);

                $job = DeploymentJob::create([
                    'project_id' => $project->id,
                    'project_deployment_id' => $deployment->id,
                    'type' => $jobType,
                    'status' => 'queued',
                    'payload' => ['deployment_id' => $deployment->id, 'target_deployment_id' => $rollbackOf?->id],
                ]);

                $project->update([
                    'node_id' => $node->id,
                    'status' => 'deploying',
                    'desired_state' => 'running',
                ]);

                ActivityLogger::log('deployment.queued', ($jobType === 'rollback' ? 'Rollback' : 'Deployment')." #{$number} queued for {$project->name}", $project, [
                    'deployment_id' => $deployment->id,
                    'deployment_number' => $number,
                    'job_type' => $jobType,
                    'node_id' => $node->id,
                ]);

                \App\Jobs\DeployProjectJob::dispatch($job->id);

                return $deployment->fresh();
            });
        });
    }

    protected function selectNode(Project $project): Node
    {
        if ($project->node_id) {
            $node = Node::find($project->node_id);
            if (! $node) {
                throw new UnprocessableEntityHttpException('The assigned node no longer exists.');
            }
            if (! $node->isHealthy()) {
                throw new UnprocessableEntityHttpException("Node {$node->name} is not available for deployments (status: {$node->status}".($node->maintenance_mode ? ', maintenance' : '').').');
            }

            return $node;
        }

        $candidates = Node::query()->where('status', 'online')->where('maintenance_mode', false)->get()
            ->filter(fn (Node $node) => ($node->hasRole('web') || $node->hasRole('general')) && $this->isHeartbeatFresh($node))
            ->sortBy(fn (Node $node) => $node->projects()->count() + $node->gameServers()->count() + $node->databases()->count());

        /** @var Node|null $node */
        $node = $candidates->first();
        if (! $node) {
            throw new UnprocessableEntityHttpException('No healthy online node with a web or general role is available. Add a node or check agent heartbeats.');
        }

        return $node;
    }

    public function isHeartbeatFresh(Node $node): bool
    {
        if (! $node->last_heartbeat_at) {
            return false;
        }
        $offlineAfter = (int) $this->settings->get('agent_offline_after', 90);

        return $node->last_heartbeat_at->gt(now()->subSeconds(max(30, $offlineAfter * 2)));
    }

    /** Entry point used by DeployProjectJob (and synchronous tests). */
    public function executeJob(string $jobId): void
    {
        $job = DeploymentJob::find($jobId);
        if (! $job || $job->status === 'completed') {
            return;
        }
        $job->update(['status' => 'running', 'started_at' => now(), 'attempts' => $job->attempts + 1, 'error_message' => null]);

        try {
            match ($job->type) {
                'deploy' => $this->runDeployment($job),
                'rollback' => $this->runDeployment($job, true),
                'sync_routing' => $this->runRoutingSync($job),
                default => throw new OperationException("Unsupported deployment job type [{$job->type}]."),
            };
        } catch (\Throwable $e) {
            // Safety net: unexpected exceptions outside the handled deployment flow.
            Log::error('Deployment job crashed', ['job' => $job->id, 'error' => $e->getMessage()]);
            $deployment = $job->deployment;
            if ($deployment && ! in_array($deployment->status, ['success', 'failed', 'cancelled'], true)) {
                $this->markDeploymentFailed($deployment, $job, 'Internal deployment error: '.$e->getMessage(), null, null);
            } else {
                $job->update(['status' => 'failed', 'error_message' => $e->getMessage(), 'finished_at' => now()]);
            }
        }
    }

    /** Called by the queue worker's failed() hook if the job dies unexpectedly (timeout, OOM). */
    public function failJob(string $jobId, \Throwable $error): void
    {
        $job = DeploymentJob::find($jobId);
        if (! $job || $job->status === 'completed') {
            return;
        }
        $deployment = $job->deployment;
        if ($deployment && ! in_array($deployment->status, ['success', 'failed', 'cancelled'], true)) {
            $this->markDeploymentFailed($deployment, $job, 'Worker failure: '.$error->getMessage(), null, null);
        } else {
            $job->update(['status' => 'failed', 'error_message' => mb_substr($error->getMessage(), 0, 2000), 'finished_at' => now()]);
        }
    }

    protected function runDeployment(DeploymentJob $job, bool $isRollback = false): void
    {
        $deployment = ProjectDeployment::findOrFail($job->project_deployment_id);
        $project = Project::with(['environmentVariables', 'domains', 'node'])->findOrFail($deployment->project_id);

        if (! in_array($deployment->status, ['queued', 'preparing'], true)) {
            return;
        }

        $deployment->update(['status' => 'preparing', 'step' => 'Validating project', 'progress' => 5, 'started_at' => now()]);
        $logBuffer = '';
        $append = function (string $text, ?string $step = null, ?int $progress = null, ?string $status = null) use (&$deployment, &$logBuffer) {
            $line = '['.now()->format('H:i:s').'] '.rtrim($text)."\n";
            $logBuffer .= $line;
            if (strlen($logBuffer) > 300000) {
                $logBuffer = substr($logBuffer, -250000);
            }
            $update = ['build_logs' => $logBuffer];
            if ($step !== null) {
                $update['step'] = $step;
            }
            if ($progress !== null) {
                $update['progress'] = $progress;
            }
            if ($status !== null) {
                $update['status'] = $status;
            }
            $deployment->update($update);
        };

        $workspace = null;
        $contextTar = null;
        $newContainerName = null;
        $agent = null;

        try {
            $node = $project->node;
            if (! $node) {
                throw new OperationException('Project has no node assigned.');
            }
            if (! $node->isHealthy()) {
                throw new OperationException("Node {$node->name} is not available (status: {$node->status}".($node->maintenance_mode ? ', maintenance' : '').').');
            }
            if (! $this->isHeartbeatFresh($node)) {
                throw new OperationException("Node {$node->name} has no recent heartbeat. Start the agent before deploying.");
            }
            $agent = AgentClient::for($node);
            $append("Using node {$node->name} ({$node->agent_url})");
            try {
                $health = $agent->health(10);
                if (($health['status'] ?? '') !== 'ok') {
                    throw new OperationException('Agent reports degraded status'.(isset($health['docker_error']) ? ': '.$health['docker_error'] : ''));
                }
                $append('Agent reachable · Docker '.($health['docker']['version'] ?? 'unknown').' · agent '.($health['version'] ?? 'unknown'));
            } catch (AgentException $e) {
                throw new OperationException('Node agent is unavailable: '.$e->getMessage());
            }

            $deployment->refresh();
            if ($isRollback) {
                $target = ProjectDeployment::find($job->payload['target_deployment_id'] ?? null);
                if (! $target) {
                    throw new OperationException('Rollback target deployment was not found.');
                }
                $runtime = (string) ($target->meta['runtime'] ?? 'image');
                $imageRef = (string) $target->image_tag;
                $startCommand = $target->meta['start_command'] ?? null;
                $detected = $target->meta['detected'] ?? [];
                $version = $target->meta['version'] ?? null;
                $append("Rolling back to deployment #{$target->number} using image {$imageRef}", 'Starting rollback container', 40, 'deploying');
            } else {
                $deploymentMethod = $project->deployment_method;
                if ($deploymentMethod === 'docker_compose') {
                    $this->deployCompose($job, $deployment, $project, $node, $agent, $append);

                    return;
                }

                $provider = 'image';
                if ($deploymentMethod !== 'image') {
                    $append('Fetching source ('.$deploymentMethod.')', 'Fetching source', 10);
                    $source = $this->sources->prepare($project);
                    $workspace = $source['workspace'];
                    $provider = $source['source'];
                    if (! empty($source['commit_sha'])) {
                        $deployment->update(['commit_sha' => $source['commit_sha'], 'commit_message' => $source['commit_message']]);
                        $append('Commit '.substr($source['commit_sha'], 0, 10).' — '.($source['commit_message'] ?: 'no message'));
                    } else {
                        $append('Source '.$source['source'].' prepared');
                    }
                }

                $detected = $workspace ? $this->runtime->detect($workspace) : ['runtime' => 'image', 'package_manager' => null];
                $runtime = $this->runtime->resolveRuntime($project, $detected);
                if (! in_array($runtime, RuntimeService::RUNTIMES, true) && ! \App\Models\RuntimeTemplate::where('slug', $runtime)->exists()) {
                    throw new OperationException("Unsupported runtime [{$runtime}].");
                }
                $append('Runtime: '.$runtime.($project->runtime_version ? ' '.$project->runtime_version : '').' · package manager: '.($detected['package_manager'] ?? 'n/a'));

                $buildConfig = $project->build_config ?? [];
                $imageTag = 'cp/'.strtolower($project->slug).':'.$deployment->number.'-'.substr(str_replace('-', '', $deployment->id), 0, 8);

                if ($deploymentMethod === 'image') {
                    $imageRef = trim((string) $project->image);
                    if ($imageRef === '') {
                        throw new OperationException('No Docker image is configured for this project.');
                    }
                    $append("Using prebuilt image {$imageRef}", 'Preparing container', 35, 'deploying');
                } else {
                    $buildDockerfile = null;
                    if ($runtime === 'dockerfile') {
                        $dockerfilePath = trim((string) ($buildConfig['dockerfile_path'] ?? 'Dockerfile')) ?: 'Dockerfile';
                        $dockerfilePath = ltrim(str_replace('\\', '/', $dockerfilePath), '/');
                        if (str_contains($dockerfilePath, '..') || ! is_file($workspace.'/'.$dockerfilePath)) {
                            throw new OperationException("Dockerfile [{$dockerfilePath}] was not found in the repository.");
                        }
                        $buildDockerfile = $dockerfilePath;
                        $append("Using repository Dockerfile {$dockerfilePath}");
                    } else {
                        $rendered = $this->runtime->render($project, $runtime, $workspace, $detected);
                        $buildDockerfile = $rendered['dockerfile_relative'];
                        $append("Rendered {$runtime} runtime template (version {$rendered['version']})");
                        if ($rendered['support_files'] !== []) {
                            $append('Generated support files: '.implode(', ', $rendered['support_files']));
                        }
                    }

                    $append('Archiving build context', 'Building image', 20, 'building');
                    $contextTar = dirname($workspace).DIRECTORY_SEPARATOR.'context-'.bin2hex(random_bytes(5)).'.tar.gz';
                    $this->tar->archiveDirectory($workspace, $contextTar);
                    $append('Build context: '.$this->formatBytes($this->tar->archiveSize($contextTar)).' · image '.$imageTag);

                    $buildArgs = [];
                    foreach (($buildConfig['build_args'] ?? []) as $k => $v) {
                        if (is_string($k) && preg_match('/^[A-Za-z_][A-Za-z0-9_]*$/', $k) && is_scalar($v)) {
                            $buildArgs[$k] = (string) $v;
                        }
                    }

                    try {
                        $build = $agent->buildImage(
                            $contextTar,
                            $imageTag,
                            $buildDockerfile,
                            $buildArgs,
                            ['cloud-panel.project' => $project->id, 'cloud-panel.deployment' => (string) $deployment->number],
                            (bool) ($buildConfig['no_cache'] ?? false),
                            (int) config('panel.agent_build_timeout', 2400) + 60,
                        );
                    } catch (AgentException $e) {
                        if ($e->logs !== '') {
                            $append("---- Docker build output ----\n".rtrim($e->logs));
                        }
                        throw new OperationException('Image build failed: '.$e->getMessage());
                    }
                    if (! empty($build['logs'])) {
                        $append("---- Docker build output ----\n".rtrim($build['logs']));
                    }
                    $append('Image built: '.substr((string) ($build['imageId'] ?? 'unknown'), 0, 19));
                    $imageRef = $imageTag;
                    $deployment->update(['image_tag' => $imageTag, 'status' => 'deploying', 'step' => 'Starting container', 'progress' => 45]);
                }

                if ($deploymentMethod === 'image') {
                    $deployment->update(['image_tag' => $imageRef]);
                }

                $startCommand = $this->runtime->resolveStartCommand($project, $runtime, $detected);
                $version = $project->runtime_version;
                if ($startCommand !== null) {
                    $append('Start command: '.$startCommand);
                } else {
                    $append('Start command: image default CMD');
                }
            }

            $deployment->update(['image_tag' => $imageRef, 'status' => 'deploying', 'step' => 'Creating container', 'progress' => 55]);
            $newContainerName = $project->containerNameFor($deployment->id);
            $spec = $this->containerSpec($project, $node, $deployment, $runtime, $imageRef, $startCommand, $detected, $version);
            $append("Creating container {$newContainerName} (CPU {$project->cpu_limit} vCPU, RAM {$project->memory_limit_mb} MB, storage limit {$project->storage_limit_mb} MB)");

            try {
                $agent->runContainer($spec, 600);
            } catch (AgentException $e) {
                if ($e->logs !== '') {
                    $append("---- Container logs ----\n".rtrim($e->logs));
                }
                throw new OperationException('Container failed to start: '.$e->getMessage());
            }
            $append('Container started · waiting for health checks', 'Waiting for health check', 75, 'healthcheck');

            $healthPath = $project->health_path;
            $this->waitForHealthy($agent, $newContainerName, $healthPath, max(10, (int) $project->health_check_grace_seconds), $append, $deployment);

            $deployment->update([
                'status' => 'success',
                'step' => 'Live',
                'progress' => 100,
                'container_name' => $newContainerName,
                'finished_at' => now(),
                'error_message' => null,
                'meta' => [
                    'runtime' => $runtime,
                    'version' => $version,
                    'port' => (int) $project->port,
                    'start_command' => $startCommand,
                    'health_path' => $healthPath,
                    'detected' => $detected,
                    'node_id' => $node->id,
                ],
            ]);
            $append('Deployment successful · routing traffic to '.$newContainerName);

            $previousContainer = $project->activeDeployment?->container_name;
            $project->update([
                'active_deployment_id' => $deployment->id,
                'status' => 'running',
                'desired_state' => 'running',
                'detected_meta' => array_merge($detected ?? [], ['runtime' => $runtime]),
            ]);

            Container::updateOrCreate(
                ['node_id' => $node->id, 'name' => $newContainerName],
                [
                    'project_id' => $project->id,
                    'docker_id' => null,
                    'image' => $imageRef,
                    'status' => 'running',
                    'state' => 'running',
                    'ports' => [['container' => (int) $project->port, 'protocol' => 'tcp']],
                    'last_seen_at' => now(),
                ],
            );

            if ($previousContainer && $previousContainer !== $newContainerName) {
                try {
                    $agent->removeContainer($previousContainer, true);
                    Container::where('node_id', $node->id)->where('name', $previousContainer)->delete();
                    $append("Removed previous container {$previousContainer}");
                } catch (AgentException $e) {
                    $append("Warning: previous container {$previousContainer} could not be removed: {$e->getMessage()}");
                }
            }

            $job->update(['status' => 'completed', 'finished_at' => now(), 'error_message' => null]);
            $this->alerts->resolve('deployment_failed', $project);
            $this->alerts->resolve('healthcheck_failed', $project);
            ActivityLogger::log('deployment.succeeded', ($isRollback ? 'Rollback' : 'Deployment')." #{$deployment->number} is live for {$project->name}", $project, [
                'deployment_id' => $deployment->id,
                'deployment_number' => $deployment->number,
                'container' => $newContainerName,
            ]);
        } catch (\Throwable $e) {
            $this->markDeploymentFailed($deployment, $job, $e->getMessage(), $newContainerName, $agent, $logBuffer);
        } finally {
            if ($workspace) {
                File::deleteDirectory(dirname($workspace));
                if ($contextTar && is_file($contextTar)) {
                    @unlink($contextTar);
                }
            }
        }
    }

    /** @return array<string, mixed> */
    protected function containerSpec(Project $project, Node $node, ProjectDeployment $deployment, string $runtime, string $imageRef, ?string $startCommand, array $detected, ?string $version): array
    {
        $env = $this->buildEnv($project, $runtime);
        $domains = $project->domains()->whereNotIn('status', ['disabled', 'error'])->get();
        $labels = array_merge($this->traefik->baseLabels(), $this->traefik->labelsForProject($project, $domains), [
            'cloud-panel.project' => $project->id,
            'cloud-panel.project_slug' => $project->slug,
            'cloud-panel.deployment' => (string) $deployment->number,
            'cloud-panel.role' => 'application',
        ]);

        $health = null;
        $healthPath = trim((string) $project->health_path);
        if ($healthPath !== '') {
            if (! str_starts_with($healthPath, '/')) {
                $healthPath = '/'.$healthPath;
            }
            $port = (int) $project->port;
            $health = [
                'test' => ['CMD-SHELL', "curl -fsS -o /dev/null --max-time 4 http://127.0.0.1:{$port}{$healthPath} || wget -q -T 4 -O /dev/null http://127.0.0.1:{$port}{$healthPath}"],
                'intervalMs' => 5000,
                'timeoutMs' => 5000,
                'retries' => 6,
                'startPeriodMs' => 5000,
            ];
        }

        $config = $project->build_config ?? [];
        $registry = null;
        if ($runtime === 'image' && ! empty($config['registry_username'])) {
            $registry = [
                'server' => (string) ($config['registry_server'] ?? 'https://index.docker.io/v1/'),
                'username' => (string) $config['registry_username'],
                'password' => (string) ($project->registry_password ?? ''),
            ];
        }

        $spec = [
            'name' => $project->containerNameFor($deployment->id),
            'image' => $imageRef,
            'env' => $env,
            'labels' => $labels,
            'cmd' => $startCommand !== null ? ['/bin/sh', '-c', $startCommand] : null,
            'workingDir' => $project->working_directory ?: null,
            'cpuLimit' => (float) $project->cpu_limit,
            'memoryLimitMb' => (int) $project->memory_limit_mb,
            'storageLimitMb' => (int) $project->storage_limit_mb,
            'ports' => [['container' => (int) $project->port, 'protocol' => 'tcp']],
            'network' => $this->traefik->network(),
            'networkAliases' => [$project->slug],
            'restartPolicy' => 'unless-stopped',
            'healthcheck' => $health,
            'volumes' => [
                ['name' => $project->volumeName(), 'target' => '/data'],
            ],
            'registry' => $registry,
        ];

        return $spec;
    }

    /** @return array<string, string> */
    public function buildEnv(Project $project, string $runtime): array
    {
        $store = $project->environmentVariables->mapWithKeys(fn ($v) => [$v->key => (string) $v->value])->all();
        $env = $this->databaseEnv->envFor($project);
        $config = $project->build_config ?? [];
        $port = (string) $project->port;

        $defaults = ['PORT' => $port];
        if (in_array($runtime, ['node', 'next', 'react', 'laravel', 'php', 'python', 'django', 'fastapi', 'flask'], true)) {
            $defaults['NODE_ENV'] = 'production';
        }
        if (in_array($runtime, ['laravel', 'php'], true)) {
            $defaults['APP_ENV'] = 'production';
            $defaults['RUN_MIGRATIONS'] = ! empty($config['migrations']) ? 'true' : 'false';
            $defaults['RUN_QUEUE_WORKER'] = ! empty($config['queue_worker']) ? 'true' : 'false';
            $defaults['RUN_SCHEDULER'] = ! empty($config['scheduler']) ? 'true' : 'false';
        }
        if (in_array($runtime, ['django', 'fastapi', 'flask', 'python'], true)) {
            $defaults['PYTHONUNBUFFERED'] = '1';
        }

        // Precedence: generated DB defaults < runtime defaults < explicit project env.
        return array_merge($env, $defaults, $store);
    }

    protected function waitForHealthy(AgentClient $agent, string $containerName, ?string $healthPath, int $graceSeconds, callable $append, ProjectDeployment $deployment): void
    {
        $deadline = now()->addSeconds($graceSeconds);
        $startedAt = now();
        $sawHealth = false;

        while (true) {
            try {
                $status = $agent->containerStatus($containerName, 10);
            } catch (AgentException $e) {
                throw new OperationException('Unable to inspect container health: '.$e->getMessage());
            }
            $state = $status['state'] ?? 'unknown';
            $health = $status['health'] ?? null;

            if (! in_array($state, ['running', 'created', 'restarting'], true)) {
                $logs = '';
                try {
                    $logs = $agent->logs($containerName, 80, false);
                } catch (\Throwable) {
                    // ignore
                }
                if ($logs !== '') {
                    $append("---- Container logs ----\n".rtrim($logs));
                }
                throw new OperationException("Container exited before becoming healthy (state: {$state}, exit code: ".($status['exitCode'] ?? '?').').');
            }

            if ($health !== null) {
                $sawHealth = true;
                if ($health === 'healthy') {
                    $append('Health check passed (Docker health: healthy)');

                    return;
                }
                if ($health === 'unhealthy') {
                    $logs = '';
                    try {
                        $logs = $agent->logs($containerName, 80, false);
                    } catch (\Throwable) {
                    }
                    if ($logs !== '') {
                        $append("---- Container logs ----\n".rtrim($logs));
                    }
                    throw new OperationException('Health check failed: container is marked unhealthy.');
                }
            } elseif (! $healthPath && $state === 'running' && $startedAt->diffInSeconds(now()) >= 2) {
                $append('Container is running (no HTTP health endpoint configured)');

                return;
            }

            if (now()->greaterThan($deadline)) {
                $logs = '';
                try {
                    $logs = $agent->logs($containerName, 80, false);
                } catch (\Throwable) {
                }
                if ($logs !== '') {
                    $append("---- Container logs ----\n".rtrim($logs));
                }
                throw new OperationException("Health check timed out after {$graceSeconds}s".($health ? " (Docker health: {$health})" : '').'.');
            }
            sleep(2);
        }
    }

    protected function markDeploymentFailed(ProjectDeployment $deployment, DeploymentJob $job, string $message, ?string $newContainerName = null, ?AgentClient $agent = null, string $logBuffer = ''): void
    {
        if ($newContainerName && $agent) {
            try {
                $agent->removeContainer($newContainerName, true);
            } catch (\Throwable) {
                // The failed container may not exist; never touch the previous production container here.
            }
        }
        // Reload because other updates may have touched these models.
        $deployment->refresh();
        $failureLog = '['.now()->format('H:i:s').'] ERROR: '.$message."\n";
        $logs = ($deployment->build_logs ?: $logBuffer).$failureLog;
        $deployment->update([
            'status' => 'failed',
            'step' => 'Failed',
            'error_message' => mb_substr($message, 0, 2000),
            'build_logs' => $logs,
            'finished_at' => now(),
        ]);

        $project = Project::with('activeDeployment')->find($deployment->project_id);
        if ($project) {
            // The previous successful deployment (if any) remains active and untouched.
            $stillLive = $project->activeDeployment && $project->activeDeployment->id !== $deployment->id;
            if ($stillLive) {
                $project->update(['status' => 'running']);
            } elseif ($project->desired_state !== 'stopped') {
                $project->update(['status' => 'failed']);
            }
            $this->alerts->raise(
                'deployment_failed',
                'critical',
                "Deployment failed: {$project->name}",
                "#{$deployment->number} failed: ".mb_substr($message, 0, 300).($stillLive ? ' The previous deployment is still serving traffic.' : ''),
                $project,
                ['deployment_id' => $deployment->id, 'number' => $deployment->number],
            );
            ActivityLogger::log('deployment.failed', "Deployment #{$deployment->number} failed for {$project->name}", $project, [
                'deployment_id' => $deployment->id,
                'deployment_number' => $deployment->number,
                'error' => mb_substr($message, 0, 500),
                'previous_preserved' => $stillLive,
            ]);
        }

        $job->update(['status' => 'failed', 'error_message' => mb_substr($message, 0, 2000), 'finished_at' => now()]);
    }

    // ---- Docker Compose deployments ------------------------------------

    protected function deployCompose(DeploymentJob $job, ProjectDeployment $deployment, Project $project, Node $node, AgentClient $agent, callable $append): void
    {
        $workspace = null;
        $contextTar = null;
        try {
            $append('Fetching Compose source', 'Fetching source', 10);
            $source = $this->sources->prepare($project);
            $workspace = $source['workspace'];
            if (! empty($source['commit_sha'])) {
                $deployment->update(['commit_sha' => $source['commit_sha'], 'commit_message' => $source['commit_message']]);
            }
            $config = $project->build_config ?? [];
            $composeFile = trim((string) ($config['compose_file'] ?? 'docker-compose.yml')) ?: 'docker-compose.yml';
            $composeFile = ltrim(str_replace('\\', '/', $composeFile), '/');
            if (str_contains($composeFile, '..') || ! is_file($workspace.'/'.$composeFile)) {
                throw new OperationException("Compose file [{$composeFile}] was not found in the repository.");
            }
            $parsed = Yaml::parseFile($workspace.'/'.$composeFile);
            $services = is_array($parsed['services'] ?? null) ? array_keys($parsed['services']) : [];
            if ($services === []) {
                throw new OperationException('The compose file does not define any services.');
            }
            $service = (string) ($project->compose_service ?: ($config['service_name'] ?? '') ?: $services[0]);
            if (! in_array($service, $services, true)) {
                throw new OperationException("Service [{$service}] is not defined in {$composeFile}.");
            }
            $append("Compose file {$composeFile} · primary service {$service}");

            $network = $this->traefik->network();
            $domains = $project->domains()->whereNotIn('status', ['disabled', 'error'])->get();
            $labels = array_merge($this->traefik->baseLabels(), $this->traefik->labelsForProject($project, $domains), [
                'cloud-panel.project' => $project->id,
                'cloud-panel.project_slug' => $project->slug,
                'cloud-panel.deployment' => (string) $deployment->number,
                'cloud-panel.role' => 'application',
            ]);
            $env = $this->buildEnv($project, 'docker_compose');
            $override = [
                'services' => [
                    $service => [
                        'networks' => [$network],
                        'labels' => $labels,
                        'environment' => $env,
                        'restart' => 'unless-stopped',
                        'mem_limit' => ((int) $project->memory_limit_mb).'m',
                        'cpus' => (float) $project->cpu_limit,
                    ],
                ],
                'networks' => [
                    $network => ['external' => true, 'name' => $network],
                ],
            ];

            $append('Archiving build context', 'Starting Compose project', 30, 'building');
            $contextTar = dirname($workspace).DIRECTORY_SEPARATOR.'compose-'.bin2hex(random_bytes(5)).'.tar.gz';
            $this->tar->archiveDirectory($workspace, $contextTar);
            $projectName = 'cp-'.$project->slug;
            $result = $agent->composeUp($projectName, $service, [
                'composeFile' => $composeFile,
                'override' => Yaml::dump($override, 8, 2),
                'env' => $env,
            ], $contextTar, (int) config('panel.agent_build_timeout', 2400) + 60);
            if (! empty($result['logs'])) {
                $append("---- Docker Compose output ----\n".rtrim((string) $result['logs']));
            }
            $containers = $result['containers'] ?? [];
            $chosen = null;
            foreach ($containers as $c) {
                if (($c['labels']['com.docker.compose.service'] ?? null) === $service) {
                    $chosen = $c;
                    break;
                }
            }
            $chosen ??= $containers[0] ?? null;
            if (! $chosen || empty($chosen['name'])) {
                throw new OperationException('Docker Compose did not report a running container for the selected service.');
            }
            $containerName = (string) $chosen['name'];
            $append("Compose container {$containerName} started", 'Waiting for health check', 75, 'healthcheck');
            $this->waitForHealthy($agent, $containerName, $project->health_path, max(10, (int) $project->health_check_grace_seconds), $append, $deployment);

            $previousContainer = $project->activeDeployment?->container_name;
            $deployment->update([
                'status' => 'success', 'step' => 'Live', 'progress' => 100, 'container_name' => $containerName,
                'image_tag' => null, 'finished_at' => now(), 'error_message' => null,
                'meta' => [
                    'runtime' => 'docker_compose', 'compose_file' => $composeFile, 'compose_service' => $service,
                    'compose_directory' => $result['directory'] ?? null, 'compose_project' => $projectName,
                    'port' => (int) $project->port, 'start_command' => null, 'health_path' => $project->health_path,
                ],
            ]);
            $project->update([
                'active_deployment_id' => $deployment->id, 'status' => 'running', 'desired_state' => 'running',
                'compose_service' => $service, 'compose_directory' => $result['directory'] ?? null,
                'detected_meta' => ['runtime' => 'docker_compose'],
            ]);
            Container::updateOrCreate(
                ['node_id' => $node->id, 'name' => $containerName],
                ['project_id' => $project->id, 'image' => $chosen['image'] ?? null, 'status' => 'running', 'state' => 'running', 'last_seen_at' => now()],
            );
            if ($previousContainer && $previousContainer !== $containerName) {
                try {
                    $agent->removeContainer($previousContainer, true);
                } catch (\Throwable) {
                    // Compose normally replaces the container itself.
                }
                Container::where('node_id', $node->id)->where('name', $previousContainer)->delete();
            }
            $job->update(['status' => 'completed', 'finished_at' => now(), 'error_message' => null]);
            $this->alerts->resolve('deployment_failed', $project);
            $this->alerts->resolve('healthcheck_failed', $project);
            ActivityLogger::log('deployment.succeeded', "Compose deployment #{$deployment->number} is live for {$project->name}", $project, [
                'deployment_id' => $deployment->id, 'deployment_number' => $deployment->number, 'service' => $service,
            ]);
        } catch (\Throwable $e) {
            $this->markDeploymentFailed($deployment, $job, $e->getMessage(), null, null, (string) ($deployment->build_logs ?? ''));
        } finally {
            if ($workspace) {
                File::deleteDirectory(dirname($workspace));
            }
            if ($contextTar && is_file($contextTar)) {
                @unlink($contextTar);
            }
        }
    }

    // ---- Routing sync (zero-downtime container replacement on domain changes) ----

    protected function runRoutingSync(DeploymentJob $job): void
    {
        $project = Project::with(['environmentVariables', 'domains', 'node', 'activeDeployment'])->find($job->project_id);
        if (! $project || ! $project->activeDeployment || $project->status !== 'running' || $project->desired_state !== 'running') {
            $job->update(['status' => 'completed', 'finished_at' => now(), 'error_message' => 'Project is not running; routing will apply on next deployment.']);

            return;
        }
        $active = $project->activeDeployment;
        if ($active->meta['runtime'] === 'docker_compose' || ! $active->image_tag || ! $active->container_name) {
            $job->update(['status' => 'completed', 'finished_at' => now(), 'error_message' => 'Compose deployments apply routing changes on redeploy.']);
            ActivityLogger::log('routing.skipped', "Routing changes for {$project->name} will apply on next Compose redeploy", $project);

            return;
        }
        $node = $project->node;
        if (! $node || ! $node->isHealthy()) {
            $job->update(['status' => 'failed', 'error_message' => 'Node unavailable; routing was not updated.', 'finished_at' => now()]);

            return;
        }
        $agent = AgentClient::for($node);
        $newName = 'cp-'.$project->slug.'-r'.bin2hex(random_bytes(4));
        $oldName = $active->container_name;
        $meta = $active->meta ?? [];
        $runtime = (string) ($meta['runtime'] ?? 'image');
        $spec = $this->containerSpec($project, $node, $active, $runtime, (string) $active->image_tag, $meta['start_command'] ?? null, $meta['detected'] ?? [], $meta['version'] ?? null);
        $spec['name'] = $newName;
        $log = '';
        $append = function (string $text) use (&$log) {
            $log .= '['.now()->format('H:i:s').'] '.$text."\n";
        };
        $deployment = $active;
        try {
            $append("Applying routing changes with replacement container {$newName}");
            $agent->runContainer($spec, 300);
            $this->waitForHealthy($agent, $newName, $project->health_path, max(10, (int) $project->health_check_grace_seconds), $append, $deployment);
            $active->update(['container_name' => $newName]);
            Container::updateOrCreate(
                ['node_id' => $node->id, 'name' => $newName],
                ['project_id' => $project->id, 'image' => $active->image_tag, 'status' => 'running', 'state' => 'running', 'last_seen_at' => now()],
            );
            try {
                $agent->removeContainer($oldName, true);
                Container::where('node_id', $node->id)->where('name', $oldName)->delete();
            } catch (\Throwable $e) {
                $append("Warning: old container {$oldName} was not removed: ".$e->getMessage());
            }
            $job->update(['status' => 'completed', 'finished_at' => now(), 'error_message' => null]);
            ActivityLogger::log('routing.updated', "Routing configuration applied for {$project->name}", $project, ['container' => $newName, 'previous' => $oldName]);
            $this->alerts->resolve('routing_failed', $project);
        } catch (\Throwable $e) {
            try {
                $agent->removeContainer($newName, true);
            } catch (\Throwable) {
            }
            $job->update(['status' => 'failed', 'error_message' => mb_substr($e->getMessage(), 0, 2000), 'finished_at' => now()]);
            $this->alerts->raise('routing_failed', 'warning', "Routing update failed: {$project->name}", $e->getMessage().' The previous container is still serving traffic.', $project);
            ActivityLogger::log('routing.failed', "Routing update failed for {$project->name}: ".mb_substr($e->getMessage(), 0, 200), $project);
        }
    }

    protected function formatBytes(int $bytes): string
    {
        if ($bytes >= 1048576) {
            return round($bytes / 1048576, 2).' MB';
        }
        if ($bytes >= 1024) {
            return round($bytes / 1024, 1).' KB';
        }

        return $bytes.' B';
    }
}
