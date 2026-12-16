<?php

namespace App\Services;

use App\Models\Container;
use App\Models\Project;
use App\Services\Agent\AgentClient;
use App\Services\Agent\AgentException;
use Illuminate\Support\Facades\File;
use Illuminate\Support\Str;
use App\Exceptions\OperationException;

class ProjectLifecycleService
{
    public function __construct(
        private readonly AlertService $alerts,
        private readonly DeploymentService $deployments,
        private readonly ProjectSftpService $sftp,
    ) {}

    public function stop(Project $project): Project
    {
        $this->assertNotDeploying($project);
        if (in_array($project->status, ['draft', 'stopped'], true) || ! $project->activeDeployment) {
            try {
                $this->sftp->stop($project);
            } catch (\Throwable) {
                // The SFTP sidecar is optional.
            }
            $project->update(['desired_state' => 'stopped', 'status' => $project->activeDeployment ? 'stopped' : $project->status]);

            return $project->fresh();
        }
        $agent = $this->agentFor($project, allowOfflineMessage: false);
        $container = (string) $project->activeDeployment->container_name;
        if ($container !== '') {
            try {
                $agent->containerAction($container, 'stop', 45);
            } catch (AgentException $e) {
                if ($e->status !== 404) {
                    throw new OperationException('Unable to stop container: '.$e->getMessage());
                }
            }
        }
        try {
            $this->sftp->stop($project);
        } catch (\Throwable) {
            // The SFTP sidecar is optional.
        }
        $project->update(['status' => 'stopped', 'desired_state' => 'stopped']);
        Container::where('node_id', $project->node_id)->where('name', $container)->update(['status' => 'stopped', 'state' => 'exited']);
        $this->alerts->resolve('healthcheck_failed', $project);
        ActivityLogger::log('project.stopped', "Project {$project->name} stopped", $project);

        return $project->fresh();
    }

    public function start(Project $project): Project
    {
        $this->assertNotDeploying($project);
        $deployment = $project->activeDeployment;
        if (! $deployment || ! $deployment->container_name) {
            throw new OperationException('This project has no deployment yet. Deploy it first.');
        }
        $agent = $this->agentFor($project, allowOfflineMessage: false);
        $container = (string) $deployment->container_name;
        try {
            $agent->containerAction($container, 'start');
        } catch (AgentException $e) {
            if ($e->status === 404) {
                throw new OperationException('The active container no longer exists. Redeploy or roll back to restore the project.');
            }
            throw new OperationException('Unable to start container: '.$e->getMessage());
        }
        try {
            $this->sftp->start($project);
            $this->sftp->sync($project, $agent, $project->node);
        } catch (\Throwable) {
            // The SFTP sidecar is optional.
        }
        $project->update(['status' => 'running', 'desired_state' => 'running']);
        Container::where('node_id', $project->node_id)->where('name', $container)->update(['status' => 'running', 'state' => 'running']);
        ActivityLogger::log('project.started', "Project {$project->name} started", $project);

        return $project->fresh();
    }

    public function restart(Project $project): Project
    {
        $this->assertNotDeploying($project);
        $deployment = $project->activeDeployment;
        if (! $deployment || ! $deployment->container_name) {
            throw new OperationException('This project has no deployment yet. Deploy it first.');
        }
        $agent = $this->agentFor($project, allowOfflineMessage: false);
        $container = (string) $deployment->container_name;
        try {
            $status = $agent->containerStatus($container);
            if (! ($status['running'] ?? false)) {
                $agent->containerAction($container, 'start');
            } else {
                $agent->containerAction($container, 'restart', 45);
            }
        } catch (AgentException $e) {
            if ($e->status === 404) {
                throw new OperationException('The active container no longer exists. Redeploy or roll back to restore the project.');
            }
            throw new OperationException('Unable to restart container: '.$e->getMessage());
        }
        try {
            $this->sftp->restart($project);
            $this->sftp->sync($project, $agent, $project->node);
        } catch (\Throwable) {
            // The SFTP sidecar is optional.
        }
        $project->update(['status' => 'running', 'desired_state' => 'running']);
        Container::where('node_id', $project->node_id)->where('name', $container)->update(['status' => 'running', 'state' => 'running']);
        ActivityLogger::log('project.restarted', "Project {$project->name} restarted", $project);

        return $project->fresh();
    }

    public function destroy(Project $project, bool $removeVolume = false, bool $force = false): void
    {
        $live = $project->deployments()->whereIn('status', ['queued', 'preparing', 'building', 'deploying', 'healthcheck'])->exists()
            || $project->jobs()->whereIn('type', ['deploy', 'rollback', 'sync_routing'])->whereIn('status', ['queued', 'running'])->exists();
        if ($live) {
            throw new OperationException('A deployment or routing update is in progress. Wait for it to finish before deleting the project.');
        }
        $project->loadMissing(['node', 'activeDeployment']);
        $node = $project->node;
        $container = $project->activeDeployment?->container_name;
        $composeDir = $project->compose_directory;
        $composeFile = $project->activeDeployment?->meta['compose_file'] ?? null;

        if ($node && ($container || $project->volumeName())) {
            if (! $node->isHealthy() && $container && ! $force) {
                throw new OperationException("Node {$node->name} is {$node->status}. The container cannot be removed safely right now. Retry when the node is online or force deletion to remove the panel record only.");
            }
            if ($node->isHealthy()) {
                $agent = AgentClient::for($node);
                $this->sftp->remove($project);
                if ($container) {
                    try {
                        $agent->removeContainer($container, true);
                    } catch (AgentException $e) {
                        if ($e->status !== 404) {
                            throw new OperationException('Unable to remove container: '.$e->getMessage());
                        }
                    }
                    Container::where('node_id', $node->id)->where('name', $container)->delete();
                }
                if ($project->deployment_method === 'docker_compose' && $composeDir && $composeFile) {
                    try {
                        $agent->composeDown('cp-'.$project->slug, $composeDir, $composeFile);
                    } catch (AgentException) {
                        // Containers may already be removed by an earlier compose down.
                    }
                }
                if ($removeVolume) {
                    try {
                        $agent->removeVolume($project->volumeName());
                    } catch (AgentException $e) {
                        throw new OperationException('Workload removed, but the persistent volume could not be deleted: '.$e->getMessage());
                    }
                }
            }
        }

        // Clean local artifacts belonging to this project (sources and workspaces).
        $sourceDir = rtrim((string) config('panel.source_archive_root'), '/\\').DIRECTORY_SEPARATOR.$project->id;
        if (is_dir($sourceDir)) {
            File::deleteDirectory($sourceDir);
        }
        $workspaceDir = rtrim((string) config('panel.build_workspace_root'), '/\\').DIRECTORY_SEPARATOR.$project->id;
        if (is_dir($workspaceDir)) {
            File::deleteDirectory($workspaceDir);
        }

        $name = $project->name;
        $id = $project->id;
        ActivityLogger::log('project.deleted', "Project {$name} deleted", $project, ['project_id' => $id, 'volume_removed' => $removeVolume, 'forced' => $force]);
        $this->alerts->resolve('deployment_failed', $project);
        $this->alerts->resolve('healthcheck_failed', $project);
        $project->delete();
    }

    public function logs(Project $project, int $tail = 200): array
    {
        $project->loadMissing(['node', 'activeDeployment']);
        $deployment = $project->activeDeployment;
        if (! $deployment || ! $deployment->container_name) {
            return ['logs' => '', 'container' => null, 'available' => false, 'message' => 'No deployed container yet.'];
        }
        $node = $project->node;
        if (! $node || ! $node->isHealthy()) {
            return ['logs' => '', 'container' => $deployment->container_name, 'available' => false, 'message' => 'Node is not available.'];
        }
        try {
            $logs = AgentClient::for($node)->logs($deployment->container_name, $tail, true);

            return ['logs' => $logs, 'container' => $deployment->container_name, 'available' => true, 'message' => null];
        } catch (AgentException $e) {
            return ['logs' => '', 'container' => $deployment->container_name, 'available' => false, 'message' => $e->status === 404 ? 'Container not found on the node.' : 'Unable to read container logs: '.$e->getMessage()];
        }
    }

    protected function agentFor(Project $project, bool $allowOfflineMessage = true): AgentClient
    {
        $project->loadMissing('node');
        $node = $project->node;
        if (! $node) {
            throw new OperationException('The project has no node assigned.');
        }
        if (! $node->isHealthy()) {
            throw new OperationException("Node {$node->name} is not available (status: {$node->status}".($node->maintenance_mode ? ', maintenance' : '').').');
        }

        return AgentClient::for($node);
    }

    protected function assertNotDeploying(Project $project): void
    {
        if ($project->status === 'deploying' || $project->jobs()->where('type', 'deploy')->whereIn('status', ['queued', 'running'])->exists()) {
            throw new OperationException('A deployment is in progress. Wait for it to complete before changing the project state.');
        }
    }
}
