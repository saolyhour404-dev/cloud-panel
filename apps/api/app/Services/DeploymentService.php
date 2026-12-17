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
        private readonly ProjectSftpService $sftp,
        private readonly ProjectPortService $ports,
        private readonly DomainService $domains,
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
            'health_path' => array_key_exists('health_path', $target->meta ?? []) ? $target->meta['health_path'] : $project->health_path,
            'prebuilt_image' => $target->image_tag,
        ]);

        return $this->createQueuedDeployment($project, $triggeredBy, $target, $meta, 'rollback');
    }

    /**
     * Cancel an active (queued/preparing/building/deploying/healthcheck) deployment
     * without disturbing the currently running production container.
     */
    public function cancel(Project $project, ProjectDeployment $deployment, string $cancelledBy = 'panel'): ProjectDeployment
    {
        if ($deployment->project_id !== $project->id) {
            throw new UnprocessableEntityHttpException('The selected deployment does not belong to this project.');
        }
        $active = ['queued', 'preparing', 'building', 'deploying', 'healthcheck'];
        if (! in_array($deployment->status, $active, true)) {
            throw new UnprocessableEntityHttpException('Only active deployments can be cancelled.');
        }

        $cancelLine = '['.now()->format('H:i:s')."] Deployment cancelled by {$cancelledBy}.\n";
        $deployment->update([
            'status' => 'cancelled',
            'step' => 'Cancelled',
            'error_message' => "Cancelled by {$cancelledBy}.",
            'build_logs' => ((string) ($deployment->build_logs ?? '')).$cancelLine,
            'finished_at' => now(),
        ]);

        DeploymentJob::where('project_deployment_id', $deployment->id)
            ->whereIn('status', ['queued', 'running'])
            ->update(['status' => 'failed', 'error_message' => "Cancelled by {$cancelledBy}.", 'finished_at' => now()]);

        $project->refresh();
        $nextStatus = $project->active_deployment_id ? 'running' : ($project->desired_state === 'stopped' ? 'stopped' : 'draft');
        $project->update(['status' => $nextStatus]);

        ActivityLogger::log('deployment.cancelled', "Deployment #{$deployment->number} cancelled for {$project->name}", $project, [
            'deployment_id' => $deployment->id,
            'deployment_number' => $deployment->number,
            'cancelled_by' => $cancelledBy,
        ]);

        return $deployment->fresh();
    }

    protected function isCancelled(string $deploymentId): bool
    {
        return DB::table('project_deployments')->where('id', $deploymentId)->value('status') === 'cancelled';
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
            $ownContainers = $this->projectContainers($project);
            if ($project->expose_host_port !== false) {
                if (! $project->host_port) {
                    try {
                        $project->update(['host_port' => $this->ports->allocate($node, $project->id, $ownContainers)]);
                    } catch (OperationException $e) {
                        throw new UnprocessableEntityHttpException($e->getMessage());
                    }
                } else {
                    // A custom port still has to be free on the selected node before we
                    // try to bind it (other workloads may already own it there).
                    try {
                        $this->ports->assertAvailable((int) $project->host_port, $node, $project->id, $ownContainers);
                    } catch (OperationException $e) {
                        throw new UnprocessableEntityHttpException($e->getMessage());
                    }
                }
            }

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

    /**
     * Pick a healthy node for syncing project files on upload without throwing
     * if the user has not connected an online node yet.
     */
    public function selectNodeForFiles(Project $project): ?Node
    {
        try {
            return $this->selectNode($project);
        } catch (\Throwable) {
            return null;
        }
    }

    /**
     * Sync a prepared workspace directory into the project's persistent Docker
     * volume so all source files are immediately browsable & editable in the Files tab.
     */
    public function syncWorkspaceToVolume(Project $project, AgentClient $agent, string $workspace, ?callable $append = null, bool $clean = false): bool
    {
        if (! is_dir($workspace)) {
            return false;
        }
        $syncTar = dirname($workspace).DIRECTORY_SEPARATOR.'files-sync-'.bin2hex(random_bytes(5)).'.tar.gz';
        try {
            $this->tar->archiveDirectory($workspace, $syncTar, ['./.cloud-panel']);
            $agent->syncVolumeTar($project->volumeName(), $syncTar, $clean, 300);
            if ($append !== null) {
                $append('Synced project files to Files tab ('.$project->volumeName().')');
            }

            return true;
        } catch (\Throwable $e) {
            Log::warning('Unable to sync project files to volume', [
                'project' => $project->id,
                'volume' => $project->volumeName(),
                'error' => $e->getMessage(),
            ]);
            if ($append !== null) {
                $append('Warning: could not sync source files to Files tab: '.$e->getMessage());
            }

            return false;
        } finally {
            if (is_file($syncTar)) {
                @unlink($syncTar);
            }
        }
    }

    /**
     * Extract an uploaded ZIP/tar.gz archive and sync its files into the project's
     * persistent volume immediately on upload/drop. Auto-assigns a healthy node if
     * the project has none yet so the Files tab works right away.
     */
    public function syncArchiveToVolume(Project $project, string $archivePath, bool $clean = false): bool
    {
        if (! is_file($archivePath)) {
            return false;
        }
        $node = $this->selectNodeForFiles($project);
        if (! $node) {
            return false;
        }
        if (! $project->node_id) {
            $project->update(['node_id' => $node->id]);
        }

        $base = rtrim((string) config('panel.build_workspace_root'), '/\\');
        $tempRoot = $base.DIRECTORY_SEPARATOR.'sync-'.$project->id.'-'.bin2hex(random_bytes(6));
        $workspace = $tempRoot.DIRECTORY_SEPARATOR.'src';
        try {
            File::ensureDirectoryExists($workspace, 0775, true);
            $this->sources->extractArchive($archivePath, $workspace);

            return $this->syncWorkspaceToVolume($project, AgentClient::for($node), $workspace, null, $clean);
        } catch (\Throwable $e) {
            Log::warning('Unable to sync uploaded archive to project volume', [
                'project' => $project->id,
                'error' => $e->getMessage(),
            ]);

            return false;
        } finally {
            File::deleteDirectory($tempRoot);
        }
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
        $project = Project::with(['environmentVariables', 'envGroups.variables', 'domains', 'node'])->findOrFail($deployment->project_id);

        if (! in_array($deployment->status, ['queued', 'preparing'], true)) {
            // A duplicate or stale queue entry for an already finished deployment:
            // close the job so the project is not blocked from future operations.
            $job->update(['status' => 'completed', 'finished_at' => now(), 'error_message' => 'Deployment was already finalized.']);

            return;
        }

        $deployment->update(['status' => 'preparing', 'step' => 'Validating project', 'progress' => 5, 'started_at' => now()]);
        $logBuffer = '';
        $append = function (string $text, ?string $step = null, ?int $progress = null, ?string $status = null) use (&$deployment, &$logBuffer) {
            $line = '['.now()->format('H:i:s').'] '.rtrim($text)."\n";
            $logBuffer .= $line;
            if (strlen($logBuffer) > 200000) {
                $logBuffer = substr($logBuffer, -160000);
            }
            $update = [
                'build_logs' => $logBuffer,
                'updated_at' => now(),
            ];
            if ($step !== null) {
                $update['step'] = $step;
            }
            if ($progress !== null) {
                $update['progress'] = $progress;
            }
            if ($status !== null) {
                $update['status'] = $status;
            }
            // Direct query update avoids Eloquent model hydration & event overhead on frequent log flushes.
            DB::table('project_deployments')->where('id', $deployment->id)->update($update);
        };

        $workspace = null;
        $contextTar = null;
        $archiveOverride = is_string($deployment->meta['source_archive_override'] ?? null) ? $deployment->meta['source_archive_override'] : null;
        $newContainerName = null;
        $autoCreatedDomain = null;
        $agent = null;
        $stoppedPreviousContainer = null;
        $previousContainer = null;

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
            if (! $project->host_port) {
                $project->update(['host_port' => $this->ports->allocate($node, $project->id, $this->projectContainers($project))]);
                $append("Public HTTP port auto-allocated: {$project->host_port}");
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
                    $append($archiveOverride ? 'Preparing edited project files from Files tab' : 'Fetching source ('.$deploymentMethod.')', 'Fetching source', 10);
                    $source = $this->sources->prepare($project, $archiveOverride);
                    $workspace = $source['workspace'];
                    $provider = $source['source'];
                    if (! empty($source['commit_sha'])) {
                        $deployment->update(['commit_sha' => $source['commit_sha'], 'commit_message' => $source['commit_message']]);
                        $append('Commit '.substr($source['commit_sha'], 0, 10).' — '.($source['commit_message'] ?: 'no message'));
                    } else {
                        if (! empty($source['commit_message']) && ! $deployment->commit_message) {
                            $deployment->update(['commit_message' => $source['commit_message']]);
                        }
                        $append('Source '.$source['source'].' prepared');
                    }
                    if (empty($deployment->meta['from_files']) && empty($deployment->meta['skip_volume_sync'])) {
                        $this->syncWorkspaceToVolume($project, $agent, $workspace, $append);
                    }
                }

                $detected = $workspace ? $this->runtime->detect($workspace) : ['runtime' => 'image', 'package_manager' => null];
                $runtime = $this->runtime->resolveRuntime($project, $detected);
                if (! in_array($runtime, RuntimeService::RUNTIMES, true) && ! \App\Models\RuntimeTemplate::where('slug', $runtime)->exists()) {
                    throw new OperationException("Unsupported runtime [{$runtime}].");
                }
                if (RuntimeService::isBotRuntime($runtime)) {
                    // Bot presets are long-running processes without an HTTP server:
                    // always verify process stability instead of probing a health path.
                    $detected['is_worker'] = true;
                    $append('Bot runtime preset selected — verifying process stability instead of an HTTP health check');
                }
                $append('Runtime: '.$runtime.($project->runtime_version ? ' '.$project->runtime_version : '').' · package manager: '.($detected['package_manager'] ?? 'n/a'));
                if (! empty($detected['detected_files'])) {
                    $append('Detected from: '.implode(', ', (array) $detected['detected_files']));
                }
                if (! empty($detected['install_command'])) {
                    $append('Detected install command: '.$detected['install_command']);
                }
                if (! empty($detected['build_command'])) {
                    $append('Detected build command: '.$detected['build_command']);
                }
                if (! empty($detected['start_command'])) {
                    $append('Detected start command: '.$detected['start_command']);
                }
                if (! empty($detected['entrypoint'])) {
                    $append('Entrypoint: '.$detected['entrypoint']);
                }
                // Persist the detection result immediately so it is visible in the panel
                // even while the build is running or if the deployment fails later.
                $previewStart = $this->runtime->resolveStartCommand($project, $runtime, $detected);
                $project->update(['detected_meta' => array_merge($detected, [
                    'runtime' => $runtime,
                    'effective_start_command' => $previewStart ?? ($detected['effective_start_command'] ?? null),
                ])]);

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
                        if (! empty($rendered['addons'])) {
                            $append('Installing add-ons into the image: '.implode(', ', $rendered['addon_names'] ?? $rendered['addons']));
                        }
                        if ($rendered['support_files'] !== []) {
                            $append('Generated support files: '.implode(', ', $rendered['support_files']));
                        }
                    }

                    $append('Archiving build context', 'Building image', 20, 'building');
                    $contextTar = dirname($workspace).DIRECTORY_SEPARATOR.'context-'.bin2hex(random_bytes(5)).'.tar.gz';
                    $this->tar->archiveDirectory($workspace, $contextTar);
                    $append('Build context: '.$this->formatBytes($this->tar->archiveSize($contextTar)).' · image '.$imageTag, 'Building image', 22, 'building');

                    $buildArgs = [];
                    foreach (($buildConfig['build_args'] ?? []) as $k => $v) {
                        if (is_string($k) && preg_match('/^[A-Za-z_][A-Za-z0-9_]*$/', $k) && is_scalar($v)) {
                            $buildArgs[$k] = (string) $v;
                        }
                    }

                    // Stream Docker build output into the deployment record while the build runs.
                    $streamPending = '';
                    $streamTotal = 0;
                    $streamHeaderSent = false;
                    $lastStreamFlush = 0.0;
                    $flushBuildLog = function (bool $force = false) use (&$streamPending, &$streamTotal, &$streamHeaderSent, &$lastStreamFlush, $append): void {
                        if ($streamPending === '') {
                            return;
                        }
                        $now = microtime(true);
                        if (! $force && $now - $lastStreamFlush < 1.5) {
                            return;
                        }
                        $text = ($streamHeaderSent ? '' : "---- Docker build output ----\n").rtrim($streamPending, "\n");
                        $streamHeaderSent = true;
                        $streamPending = '';
                        $lastStreamFlush = $now;
                        $append($text, 'Building image', 25 + min(19, (int) floor($streamTotal / 1500)));
                    };

                    try {
                        $build = $agent->buildImageStreaming(
                            $contextTar,
                            $imageTag,
                            $buildDockerfile,
                            $buildArgs,
                            ['cloud-panel.project' => $project->id, 'cloud-panel.deployment' => (string) $deployment->number],
                            (bool) (($deployment->meta['no_cache'] ?? false) || ($buildConfig['no_cache'] ?? false)),
                            (int) config('panel.agent_build_timeout', 2400) + 60,
                            function (array $event) use (&$streamPending, &$streamTotal, $flushBuildLog): void {
                                $line = (string) ($event['line'] ?? '');
                                if ($line === '') {
                                    return;
                                }
                                $streamPending .= $line;
                                $streamTotal += strlen($line);
                                $flushBuildLog();
                            },
                        );
                        $flushBuildLog(true);
                    } catch (AgentException $e) {
                        $flushBuildLog(true);
                        if ($e->logs !== '' && ! $streamHeaderSent) {
                            $append("---- Docker build output ----\n".rtrim($e->logs));
                        }
                        throw new OperationException('Image build failed: '.$e->getMessage());
                    }
                    if (! $streamHeaderSent && ! empty($build['logs'])) {
                        $append("---- Docker build output ----\n".rtrim($build['logs']));
                    }
                    $append('Image built: '.substr((string) ($build['imageId'] ?? 'unknown'), 0, 19), 'Starting container', 45, 'deploying');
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
            [$effectiveHealthPath, $processOnly, $detectedWorker] = $this->resolveHealthCheck((string) $project->health_path, is_array($detected) ? $detected : []);
            if ($detectedWorker && $processOnly && trim((string) $project->health_path) === '/') {
                $append('Detected background worker/bot (no HTTP server) — checking process stability instead of GET /');
            }
            if ($processOnly && trim((string) $project->health_path) === '') {
                $append('No HTTP health path configured — checking process stability (container must stay running)');
            }
            if (! $processOnly && ! $detectedWorker && $project->auto_domain !== false) {
                try {
                    $autoCreatedDomain = $this->domains->provisionAutoDomain($project, $node, false, 'https', false);
                    if ($autoCreatedDomain) {
                        $scheme = $autoCreatedDomain->ssl_enabled ? 'https' : 'http';
                        $append("Auto-provisioned domain: {$scheme}://{$autoCreatedDomain->host}");
                    }
                } catch (\Throwable $e) {
                    $append('Warning: could not auto-provision domain: '.$e->getMessage());
                }
            }
            $spec = $this->containerSpec($project, $node, $deployment, $runtime, $imageRef, $startCommand, $detected, $version, $processOnly);
            $previousContainer = $project->activeDeployment?->container_name;
            $shouldExposeHostPort = $project->expose_host_port !== false && (bool) $project->host_port;
            if ($previousContainer && $previousContainer !== $newContainerName && $shouldExposeHostPort) {
                // A host port can only be bound by one container at a time. Stop the
                // previous production container before starting the replacement; it is
                // restarted automatically if the new deployment fails its health check.
                try {
                    $previousStatus = $agent->containerStatus($previousContainer, 10);
                    $bindsHostPort = collect($previousStatus['ports'] ?? [])->contains(fn ($p) => (int) ($p['host'] ?? 0) === (int) $project->host_port);
                    if (($previousStatus['running'] ?? false) && $bindsHostPort) {
                        $append("Stopping previous container {$previousContainer} to release public port {$project->host_port}");
                        $agent->containerAction($previousContainer, 'stop', 45);
                        $stoppedPreviousContainer = $previousContainer;
                    }
                } catch (AgentException $e) {
                    if ($e->status !== 404) {
                        $append("Warning: could not inspect previous container {$previousContainer}: {$e->getMessage()}");
                    }
                }
            }
            $append("Creating container {$newContainerName} (CPU {$project->cpu_limit} vCPU, RAM {$project->memory_limit_mb} MB, storage limit {$project->storage_limit_mb} MB)");

            try {
                try {
                    $agent->runContainer($spec, 600);
                } catch (AgentException $e) {
                    // The reserved public port may be bound by a container the panel
                    // does not know about (or a host service). Allocate a fresh port
                    // and retry once instead of failing the whole deployment.
                    if (! $this->isPortConflict($e) || empty($spec['ports'][0]['host'])) {
                        throw $e;
                    }
                    $oldPort = (int) $project->host_port;
                    $newPort = $this->ports->allocate($node, $project->id, array_values(array_filter([$newContainerName, $previousContainer])));
                    $project->update(['host_port' => $newPort]);
                    $spec['ports'] = [['container' => (int) $project->port, 'host' => $newPort, 'protocol' => 'tcp']];
                    $append("Public port {$oldPort} is already in use on the node; retrying with free port {$newPort}");
                    $agent->runContainer($spec, 600);
                }
            } catch (AgentException $e) {
                if ($e->logs !== '') {
                    $append("---- Container logs ----\n".rtrim($e->logs));
                }
                throw new OperationException('Container failed to start: '.$e->getMessage());
            }
            $append('Container started · waiting for health checks', 'Waiting for health check', 75, 'healthcheck');

            $healthPath = $effectiveHealthPath;
            $this->waitForHealthy($agent, $newContainerName, $healthPath, max(10, (int) $project->health_check_grace_seconds), $append, $deployment);

            if ($this->isCancelled($deployment->id)) {
                throw new OperationException('Deployment was cancelled.');
            }

            // Optional pre-deploy hook (e.g. database migrations) runs before marking live.
            $hookConfig = $project->build_config ?? [];
            $preHook = isset($hookConfig['pre_deploy_command']) && is_string($hookConfig['pre_deploy_command'])
                ? trim($hookConfig['pre_deploy_command'])
                : '';
            if ($preHook !== '') {
                $safePreHook = $this->runtime->sanitizeCommand($preHook);
                $append("Running pre-deploy hook: {$safePreHook}", 'Running pre-deploy hook', 85, 'deploying');
                $hookResult = $agent->exec($newContainerName, ['/bin/sh', '-c', $safePreHook], [], null, 300000, 320);
                $hookOut = trim((string) (($hookResult['stdout'] ?? '')."\n".($hookResult['stderr'] ?? '')));
                if ($hookOut !== '') {
                    $append("---- Pre-deploy hook output ----\n".$hookOut);
                }
                $hookExit = $hookResult['exit_code'] ?? $hookResult['exitCode'] ?? -1;
                if ((int) $hookExit !== 0) {
                    throw new OperationException('Pre-deploy hook failed with exit code '.$hookExit.'.');
                }
            }

            if ($this->isCancelled($deployment->id)) {
                throw new OperationException('Deployment was cancelled.');
            }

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
                    'health_path' => $healthPath ?: null,
                    'is_worker' => $detectedWorker,
                    'detected' => $detected,
                    'addons' => $project->addonIds(),
                    'node_id' => $node->id,
                ],
            ]);
            $append('Deployment successful · routing traffic to '.$newContainerName);

            $previousContainer = $previousContainer ?: $project->activeDeployment?->container_name;
            $project->update([
                'active_deployment_id' => $deployment->id,
                'status' => 'running',
                'desired_state' => 'running',
                'detected_meta' => array_merge($detected ?? [], [
                    'runtime' => $runtime,
                    'effective_start_command' => $startCommand ?? ($detected['effective_start_command'] ?? null),
                ]),
            ]);

            Container::updateOrCreate(
                ['node_id' => $node->id, 'name' => $newContainerName],
                [
                    'project_id' => $project->id,
                    'docker_id' => null,
                    'image' => $imageRef,
                    'status' => 'running',
                    'state' => 'running',
                    'ports' => [['container' => (int) $project->port, 'host' => ($project->expose_host_port !== false && $project->host_port) ? (int) $project->host_port : null, 'protocol' => 'tcp']],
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

            try {
                if ($this->sftp->isEnabled($project)) {
                    $this->sftp->sync($project->fresh(), $agent, $node);
                    $append('SFTP drop folder is ready on port '.$project->sftp_port);
                }
            } catch (\Throwable $e) {
                $append('Warning: SFTP drop folder could not be started: '.$e->getMessage());
            }

            // Optional post-deploy hook runs inside the live container after switchover.
            $postHook = isset($hookConfig['post_deploy_command']) && is_string($hookConfig['post_deploy_command'])
                ? trim($hookConfig['post_deploy_command'])
                : '';
            if ($postHook !== '') {
                try {
                    $safePostHook = $this->runtime->sanitizeCommand($postHook);
                    $append("Running post-deploy hook: {$safePostHook}");
                    $postRes = $agent->exec($newContainerName, ['/bin/sh', '-c', $safePostHook], [], null, 300000, 320);
                    $postOut = trim((string) (($postRes['stdout'] ?? '')."\n".($postRes['stderr'] ?? '')));
                    if ($postOut !== '') {
                        $append("---- Post-deploy hook output ----\n".$postOut);
                    }
                    $postExit = $postRes['exit_code'] ?? $postRes['exitCode'] ?? 0;
                    if ((int) $postExit !== 0) {
                        $append('Warning: post-deploy hook exited with code '.$postExit);
                    }
                } catch (\Throwable $e) {
                    $append('Warning: post-deploy hook failed: '.$e->getMessage());
                }
            }

            $job->update(['status' => 'completed', 'finished_at' => now(), 'error_message' => null]);
            $this->alerts->resolve('deployment_failed', $project);
            $this->alerts->resolve('healthcheck_failed', $project);
            $this->alerts->notifyEvent(
                'deploy_success',
                'info',
                "Deployment succeeded: {$project->name}",
                ($isRollback ? 'Rollback' : 'Deployment')." #{$deployment->number} is now live on {$node->name}.",
                ['project' => $project->slug, 'deployment' => $deployment->number, 'node' => $node->name],
            );
            ActivityLogger::log('deployment.succeeded', ($isRollback ? 'Rollback' : 'Deployment')." #{$deployment->number} is live for {$project->name}", $project, [
                'deployment_id' => $deployment->id,
                'deployment_number' => $deployment->number,
                'container' => $newContainerName,
            ]);
        } catch (\Throwable $e) {
            if ($autoCreatedDomain !== null) {
                try {
                    $autoCreatedDomain->certificate()->delete();
                    $autoCreatedDomain->delete();
                } catch (\Throwable) {
                }
            }
            if ($stoppedPreviousContainer && $agent) {
                try {
                    $agent->containerAction($stoppedPreviousContainer, 'start');
                    $append("Restored previous container {$stoppedPreviousContainer}");
                } catch (\Throwable $restoreError) {
                    $append("Warning: previous container {$stoppedPreviousContainer} could not be restarted: {$restoreError->getMessage()}");
                }
            }
            if ($this->isCancelled($deployment->id)) {
                if ($newContainerName && $agent) {
                    try {
                        $agent->removeContainer($newContainerName, true);
                    } catch (\Throwable) {
                    }
                }
                $job->update(['status' => 'failed', 'error_message' => 'Cancelled by user.', 'finished_at' => now()]);
            } else {
                $this->markDeploymentFailed($deployment, $job, $e->getMessage(), $newContainerName, $agent, $logBuffer);
            }
        } finally {
            if ($workspace) {
                File::deleteDirectory(dirname($workspace));
                if ($contextTar && is_file($contextTar)) {
                    @unlink($contextTar);
                }
            }
            if ($archiveOverride && $archiveOverride !== $project->fresh()?->source_archive_path && is_file($archiveOverride)) {
                @unlink($archiveOverride);
            }
        }
    }

    /**
     * Decide how a deployment is checked after the container starts. Background
     * workers/bots have no HTTP endpoint: an explicit empty health path or the
     * default "/" on a detected worker falls back to process stability checks.
     *
     * @return array{0: string, 1: bool, 2: bool} [effective health path, process-only mode, detected worker]
     */
    protected function resolveHealthCheck(string $configuredHealthPath, array $detected): array
    {
        $path = trim($configuredHealthPath);
        $detectedWorker = ! empty($detected['is_worker']);
        $processOnly = $path === '' || ($detectedWorker && $path === '/');

        return [$processOnly ? '' : $path, $processOnly, $detectedWorker];
    }

    /** @return array<string, mixed>|null */
    protected function httpHealthcheckSpec(Project $project): ?array
    {
        $healthPath = trim((string) $project->health_path);
        if ($healthPath === '') {
            return null;
        }
        if (! str_starts_with($healthPath, '/')) {
            $healthPath = '/'.$healthPath;
        }
        $port = (int) $project->port;
        $url = escapeshellarg("http://127.0.0.1:{$port}{$healthPath}");

        return [
            'test' => ['CMD-SHELL', "curl -fsS -o /dev/null --max-time 4 {$url} || wget -q -T 4 -O /dev/null {$url}"],
            'intervalMs' => 2000,
            'timeoutMs' => 4000,
            'retries' => 15,
            'startPeriodMs' => 1000,
        ];
    }

    /** @return array<string, mixed>|null */
    protected function composeHealthcheckSpec(Project $project): ?array
    {
        $health = $this->httpHealthcheckSpec($project);
        if ($health === null) {
            return null;
        }

        return [
            'test' => $health['test'],
            'interval' => '2s',
            'timeout' => '4s',
            'retries' => $health['retries'],
            'start_period' => '1s',
        ];
    }

    /** @return array<string, mixed> */
    protected function containerSpec(Project $project, Node $node, ProjectDeployment $deployment, string $runtime, string $imageRef, ?string $startCommand, array $detected, ?string $version, bool $processOnly = false): array
    {
        $env = $this->buildEnv($project, $runtime);
        $domains = $project->domains()->whereNotIn('status', ['disabled', 'error'])->get();
        foreach ($domains as $d) {
            if ($d->has_custom_ssl || ! empty($d->proxy_routes)) {
                $this->domains->syncDynamicConfig($d);
            }
        }
        $labels = array_merge($this->traefik->baseLabels(), $this->traefik->labelsForProject($project, $domains), [
            'cloud-panel.project' => $project->id,
            'cloud-panel.project_slug' => $project->slug,
            'cloud-panel.deployment' => (string) $deployment->number,
            'cloud-panel.role' => 'application',
        ]);

        $health = $processOnly ? null : $this->httpHealthcheckSpec($project);

        $config = $project->build_config ?? [];
        $registry = null;
        if ($runtime === 'image' && ! empty($config['registry_username'])) {
            $registry = [
                'server' => (string) ($config['registry_server'] ?? 'https://index.docker.io/v1/'),
                'username' => (string) $config['registry_username'],
                'password' => (string) ($project->registry_password ?? ''),
            ];
        }

        $publishHostPort = ($project->expose_host_port !== false && $project->host_port) ? (int) $project->host_port : null;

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
            'ports' => [['container' => (int) $project->port, 'host' => $publishHostPort, 'protocol' => 'tcp']],
            'network' => $this->traefik->network(),
            'networkAliases' => [$project->slug],
            'restartPolicy' => 'unless-stopped',
            'healthcheck' => $health,
            'volumes' => [
                ['name' => $project->volumeName(), 'target' => '/data'],
            ],
            'registry' => $registry,
            // Interactive stdin/TTY lets the panel attach to the main process as a console.
            'tty' => true,
            'openStdin' => true,
        ];

        return $spec;
    }

    /** @return array<string, string> */
    public function buildEnv(Project $project, string $runtime): array
    {
        $store = $project->environmentVariables->mapWithKeys(fn ($v) => [$v->key => (string) $v->value])->all();
        $groupStore = [];
        $groups = $project->relationLoaded('envGroups') ? $project->envGroups : $project->envGroups()->with('variables')->get();
        foreach ($groups as $group) {
            foreach ($group->variables as $v) {
                $groupStore[$v->key] = (string) $v->value;
            }
        }
        $env = $this->databaseEnv->envFor($project);
        $config = $project->build_config ?? [];
        $port = (string) $project->port;
        $baseRuntime = RuntimeService::baseRuntime($runtime);

        $defaults = ['PORT' => $port];
        if (in_array($baseRuntime, ['node', 'next', 'react', 'vue', 'laravel', 'php', 'python', 'django', 'fastapi', 'flask'], true)) {
            $defaults['NODE_ENV'] = 'production';
        }
        if (in_array($baseRuntime, ['laravel', 'php'], true)) {
            $isLaravel = $baseRuntime === 'laravel';
            $defaults['APP_ENV'] = 'production';
            $defaults['RUN_MIGRATIONS'] = array_key_exists('migrations', $config)
                ? (! empty($config['migrations']) ? 'true' : 'false')
                : ($isLaravel ? 'true' : 'false');
            $defaults['RUN_DB_SHOW'] = array_key_exists('db_show', $config)
                ? (! empty($config['db_show']) ? 'true' : 'false')
                : ($isLaravel ? 'true' : 'false');
            $defaults['RUN_STORAGE_LINK'] = array_key_exists('storage_link', $config)
                ? (! empty($config['storage_link']) ? 'true' : 'false')
                : ($isLaravel ? 'true' : 'false');
            $defaults['RUN_QUEUE_WORKER'] = ! empty($config['queue_worker']) ? 'true' : 'false';
            $defaults['RUN_SCHEDULER'] = ! empty($config['scheduler']) ? 'true' : 'false';
            $defaults['RUN_OPTIMIZE'] = ! empty($config['optimize_cache']) ? 'true' : 'false';
            $defaults['AUTO_APP_KEY'] = array_key_exists('auto_app_key', $config)
                ? (! empty($config['auto_app_key']) ? 'true' : 'false')
                : 'true';
        }
        if (in_array($baseRuntime, ['django', 'fastapi', 'flask', 'python'], true)) {
            $defaults['PYTHONUNBUFFERED'] = '1';
        }

        // Precedence: generated DB defaults < runtime defaults < shared env groups < explicit project env.
        return array_merge($env, $defaults, $groupStore, $store);
    }

    protected function waitForHealthy(AgentClient $agent, string $containerName, ?string $healthPath, int $graceSeconds, callable $append, ProjectDeployment $deployment): void
    {
        $deadline = now()->addSeconds($graceSeconds);
        $startedAt = now();
        $processOnly = trim((string) $healthPath) === '';
        $stableSince = null;
        $sawHealth = false;

        $reportLogs = function () use ($agent, $containerName, $append): ?string {
            $logs = '';
            try {
                $logs = $agent->logs($containerName, 120, false);
            } catch (\Throwable) {
                // Log retrieval is best-effort; the health failure is still reported.
            }
            if ($logs !== '') {
                $append("---- Container logs ----\n".rtrim($logs));
            }
            $hint = $this->failureHint($logs);
            if ($hint !== null) {
                $append('Hint: '.$hint);
            }

            return $hint;
        };

        while (true) {
            if ($this->isCancelled($deployment->id)) {
                throw new OperationException('Deployment was cancelled.');
            }
            try {
                $status = $agent->containerStatus($containerName, 10);
            } catch (AgentException $e) {
                throw new OperationException('Unable to inspect container health: '.$e->getMessage());
            }
            $state = $status['state'] ?? 'unknown';
            $health = $status['health'] ?? null;
            $restartCount = (int) ($status['restartCount'] ?? 0);

            if (! in_array($state, ['running', 'created', 'restarting'], true)) {
                $hint = $reportLogs();
                throw new OperationException("Container exited before becoming healthy (state: {$state}, exit code: ".($status['exitCode'] ?? '?').').'.($hint ? ' '.$hint : ''));
            }

            if ($state === 'restarting' || $restartCount > 0) {
                $hint = $reportLogs();
                throw new OperationException("Container is restarting instead of staying up (restart count: {$restartCount}, state: {$state}). The process exits during startup.".($hint ? ' '.$hint : ''));
            }

            if ($health !== null) {
                $sawHealth = true;
                if ($health === 'healthy') {
                    $append('Health check passed (Docker health: healthy)');

                    return;
                }
                if ($health === 'unhealthy') {
                    $hint = $reportLogs();
                    throw new OperationException('Health check failed: container is marked unhealthy.'.($hint ? ' '.$hint : ''));
                }
            } elseif ($processOnly) {
                // Workers/bots have no HTTP endpoint: require the process to stay up
                // for a few seconds instead of trusting the first "running" sample.
                if ($state === 'running') {
                    $stableSince ??= now();
                    if ($stableSince->diffInSeconds(now()) >= 3) {
                        $append('Container is running (process health check passed; no HTTP health endpoint configured)');

                        return;
                    }
                } else {
                    $stableSince = null;
                }
            }

            if (now()->greaterThan($deadline)) {
                $reportLogs();
                throw new OperationException("Health check timed out after {$graceSeconds}s".($health ? " (Docker health: {$health})" : '').'.');
            }
            sleep(1);
        }
    }

    protected function failureHint(string $logs): ?string
    {
        if ($logs !== '' && preg_match('/TelegramUnauthorizedError|Telegram server says - Unauthorized|TokenValidationError|telegram\.error\.(?:Unauthorized|InvalidToken)/i', $logs)) {
            return 'Telegram rejected the bot token (Unauthorized). Set a valid BOT_TOKEN/TELEGRAM_BOT_TOKEN in the project environment variables and redeploy.';
        }
        if ($logs !== '' && preg_match('/discord\.errors\.LoginFailure|Improper token has been passed|An invalid token was provided/i', $logs)) {
            return 'Discord rejected the bot token (Unauthorized). Set a valid DISCORD_TOKEN/BOT_TOKEN in the project environment variables and redeploy.';
        }

        return null;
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
        $autoCreatedDomain = null;
        $archiveOverride = is_string($deployment->meta['source_archive_override'] ?? null) ? $deployment->meta['source_archive_override'] : null;
        try {
            $append($archiveOverride ? 'Preparing edited Compose files from Files tab' : 'Fetching Compose source', 'Fetching source', 10);
            $source = $this->sources->prepare($project, $archiveOverride);
            $workspace = $source['workspace'];
            if (! empty($source['commit_sha'])) {
                $deployment->update(['commit_sha' => $source['commit_sha'], 'commit_message' => $source['commit_message']]);
            } elseif (! empty($source['commit_message']) && ! $deployment->commit_message) {
                $deployment->update(['commit_message' => $source['commit_message']]);
            }
            if (empty($deployment->meta['from_files']) && empty($deployment->meta['skip_volume_sync'])) {
                $this->syncWorkspaceToVolume($project, $agent, $workspace, $append);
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
            if (trim((string) $project->health_path) !== '' && $project->auto_domain !== false) {
                try {
                    $autoCreatedDomain = $this->domains->provisionAutoDomain($project, $node, false, 'https', false);
                    if ($autoCreatedDomain) {
                        $scheme = $autoCreatedDomain->ssl_enabled ? 'https' : 'http';
                        $append("Auto-provisioned domain: {$scheme}://{$autoCreatedDomain->host}");
                    }
                } catch (\Throwable $e) {
                    $append('Warning: could not auto-provision domain: '.$e->getMessage());
                }
            }
            $domains = $project->domains()->whereNotIn('status', ['disabled', 'error'])->get();
            foreach ($domains as $d) {
                if ($d->has_custom_ssl || ! empty($d->proxy_routes)) {
                    $this->domains->syncDynamicConfig($d);
                }
            }
            $labels = array_merge($this->traefik->baseLabels(), $this->traefik->labelsForProject($project, $domains), [
                'cloud-panel.project' => $project->id,
                'cloud-panel.project_slug' => $project->slug,
                'cloud-panel.deployment' => (string) $deployment->number,
                'cloud-panel.role' => 'application',
            ]);
            // Docker Compose expands $VAR in override YAML labels (corrupting bcrypt hashes like $2y$10$...).
            $composeLabels = array_map(
                static fn (string $value): string => str_replace('$', '$$', $value),
                $labels,
            );
            $env = $this->buildEnv($project, 'docker_compose');
            $serviceDefinition = is_array($parsed['services'][$service] ?? null) ? $parsed['services'][$service] : [];
            $composeHealthcheck = ! empty($serviceDefinition['healthcheck']) ? null : $this->composeHealthcheckSpec($project);
            $override = [
                'services' => [
                    $service => [
                        'networks' => [$network],
                        'labels' => $composeLabels,
                        'environment' => $env,
                        'restart' => 'unless-stopped',
                        'mem_limit' => ((int) $project->memory_limit_mb).'m',
                        'cpus' => (float) $project->cpu_limit,
                        ...($composeHealthcheck ? ['healthcheck' => $composeHealthcheck] : []),
                        ...($project->expose_host_port !== false && $project->host_port ? ['ports' => ['0.0.0.0:'.(int) $project->host_port.':'.(int) $project->port]] : []),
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
            $effectiveHealthPath = trim((string) $project->health_path) === '' ? null : trim((string) $project->health_path);

            $previousContainer = $project->activeDeployment?->container_name;
            $deployment->update([
                'status' => 'success', 'step' => 'Live', 'progress' => 100, 'container_name' => $containerName,
                'image_tag' => null, 'finished_at' => now(), 'error_message' => null,
                'meta' => [
                    'runtime' => 'docker_compose', 'compose_file' => $composeFile, 'compose_service' => $service,
                    'compose_directory' => $result['directory'] ?? null, 'compose_project' => $projectName,
                    'port' => (int) $project->port, 'start_command' => null, 'health_path' => $effectiveHealthPath,
                ],
            ]);
            $project->update([
                'active_deployment_id' => $deployment->id, 'status' => 'running', 'desired_state' => 'running',
                'compose_service' => $service, 'compose_directory' => $result['directory'] ?? null,
                'detected_meta' => ['runtime' => 'docker_compose'],
            ]);
            Container::updateOrCreate(
                ['node_id' => $node->id, 'name' => $containerName],
                ['project_id' => $project->id, 'image' => $chosen['image'] ?? null, 'status' => 'running', 'state' => 'running', 'ports' => [['container' => (int) $project->port, 'host' => ($project->expose_host_port !== false && $project->host_port) ? (int) $project->host_port : null, 'protocol' => 'tcp']], 'last_seen_at' => now()],
            );
            if ($previousContainer && $previousContainer !== $containerName) {
                try {
                    $agent->removeContainer($previousContainer, true);
                } catch (\Throwable) {
                    // Compose normally replaces the container itself.
                }
                Container::where('node_id', $node->id)->where('name', $previousContainer)->delete();
            }
            try {
                if ($this->sftp->isEnabled($project)) {
                    $this->sftp->sync($project->fresh(), $agent, $node);
                    $append('SFTP drop folder is ready on port '.$project->sftp_port);
                }
            } catch (\Throwable $e) {
                $append('Warning: SFTP drop folder could not be started: '.$e->getMessage());
            }
            $job->update(['status' => 'completed', 'finished_at' => now(), 'error_message' => null]);
            $this->alerts->resolve('deployment_failed', $project);
            $this->alerts->resolve('healthcheck_failed', $project);
            ActivityLogger::log('deployment.succeeded', "Compose deployment #{$deployment->number} is live for {$project->name}", $project, [
                'deployment_id' => $deployment->id, 'deployment_number' => $deployment->number, 'service' => $service,
            ]);
        } catch (\Throwable $e) {
            if ($autoCreatedDomain !== null) {
                try {
                    $autoCreatedDomain->certificate()->delete();
                    $autoCreatedDomain->delete();
                } catch (\Throwable) {
                }
            }
            $this->markDeploymentFailed($deployment, $job, $e->getMessage(), null, null, (string) ($deployment->build_logs ?? ''));
        } finally {
            if ($workspace) {
                File::deleteDirectory(dirname($workspace));
            }
            if ($contextTar && is_file($contextTar)) {
                @unlink($contextTar);
            }
            if ($archiveOverride && $archiveOverride !== $project->fresh()?->source_archive_path && is_file($archiveOverride)) {
                @unlink($archiveOverride);
            }
        }
    }

    // ---- Routing sync (zero-downtime container replacement on domain changes) ----

    protected function runRoutingSync(DeploymentJob $job): void
    {
        $project = Project::with(['environmentVariables', 'envGroups.variables', 'domains', 'node', 'activeDeployment'])->find($job->project_id);
        if (! $project || ! $project->activeDeployment || $project->status !== 'running' || $project->desired_state !== 'running') {
            $job->update(['status' => 'completed', 'finished_at' => now(), 'error_message' => 'Project is not running; routing will apply on next deployment.']);

            return;
        }
        $active = $project->activeDeployment;
        if (($active->meta['runtime'] ?? null) === 'docker_compose' || ! $active->image_tag || ! $active->container_name) {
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
        $routingDetected = is_array($meta['detected'] ?? null) ? $meta['detected'] : [];
        if (! empty($meta['is_worker']) && empty($routingDetected['is_worker'])) {
            $routingDetected['is_worker'] = true;
        }
        $storedHealthPath = array_key_exists('health_path', $meta) ? (string) ($meta['health_path'] ?? '') : (string) $project->health_path;
        [$routingHealthPath, $routingProcessOnly] = $this->resolveHealthCheck($storedHealthPath, $routingDetected);
        $spec = $this->containerSpec($project, $node, $active, $runtime, (string) $active->image_tag, $meta['start_command'] ?? null, $routingDetected, $meta['version'] ?? null, $routingProcessOnly);
        $spec['name'] = $newName;
        $log = '';
        $append = function (string $text) use (&$log) {
            $log .= '['.now()->format('H:i:s').'] '.$text."\n";
        };
        $deployment = $active;
        $stoppedOld = false;
        try {
            $append("Applying routing changes with replacement container {$newName}");
            $shouldExposeHostPort = $project->expose_host_port !== false && (bool) $project->host_port;
            if ($shouldExposeHostPort) {
                try {
                    $oldStatus = $agent->containerStatus($oldName, 10);
                    $oldBindsPort = collect($oldStatus['ports'] ?? [])->contains(fn ($p) => (int) ($p['host'] ?? 0) === (int) $project->host_port);
                    if (($oldStatus['running'] ?? false) && $oldBindsPort) {
                        $append("Stopping previous container {$oldName} to release public port {$project->host_port}");
                        $agent->containerAction($oldName, 'stop', 45);
                        $stoppedOld = true;
                    }
                } catch (AgentException $e) {
                    if ($e->status !== 404) {
                        $append("Warning: could not inspect previous container {$oldName}: {$e->getMessage()}");
                    }
                }
            }
            $agent->runContainer($spec, 300);
            $this->waitForHealthy($agent, $newName, $routingHealthPath, max(10, (int) $project->health_check_grace_seconds), $append, $deployment);
            $active->update(['container_name' => $newName]);
            Container::updateOrCreate(
                ['node_id' => $node->id, 'name' => $newName],
                ['project_id' => $project->id, 'image' => $active->image_tag, 'status' => 'running', 'state' => 'running', 'ports' => [['container' => (int) $project->port, 'host' => ($project->expose_host_port !== false && $project->host_port) ? (int) $project->host_port : null, 'protocol' => 'tcp']], 'last_seen_at' => now()],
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
            if ($stoppedOld) {
                try {
                    $agent->containerAction($oldName, 'start');
                } catch (\Throwable) {
                    // The failure below already reports the routing problem.
                }
            }
            $job->update(['status' => 'failed', 'error_message' => mb_substr($e->getMessage(), 0, 2000), 'finished_at' => now()]);
            $this->alerts->raise('routing_failed', 'warning', "Routing update failed: {$project->name}", $e->getMessage().' The previous container is still serving traffic.', $project);
            ActivityLogger::log('routing.failed', "Routing update failed for {$project->name}: ".mb_substr($e->getMessage(), 0, 200), $project);
        }
    }

    /** @return string[] Containers owned by this project that may currently bind its public port. */
    protected function projectContainers(Project $project): array
    {
        $names = [];
        $active = $project->activeDeployment?->container_name;
        if (is_string($active) && $active !== '') {
            $names[] = $active;
        }
        if (! empty($project->sftp_container_name)) {
            $names[] = (string) $project->sftp_container_name;
        }

        return $names;
    }

    protected function isPortConflict(AgentException $e): bool
    {
        if ($e->errorCode === 'port_conflict') {
            return true;
        }
        $message = strtolower($e->getMessage());

        return str_contains($message, 'port is already allocated')
            || str_contains($message, 'address already in use')
            || str_contains($message, 'ports are not available')
            || str_contains($message, 'failed to set up container networking');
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
