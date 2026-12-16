<?php

namespace App\Services;

use App\Exceptions\OperationException;
use App\Models\GameServer;
use App\Models\Node;
use App\Models\Project;
use App\Services\Agent\AgentClient;
use App\Services\Agent\AgentException;
use Illuminate\Http\Request;
use Illuminate\Support\Str;

/**
 * Optional SFTP sidecar for projects. The sidecar mounts the project's persistent
 * volume as the SFTP user's home directory, so remote drops appear immediately in
 * the project file manager (and vice versa).
 */
class ProjectSftpService
{
    public const SFTP_IMAGE = 'atmoz/sftp:alpine';

    public function __construct(private readonly SettingsService $settings) {}

    public function containerNameFor(Project $project): string
    {
        return $project->sftp_container_name ?: 'cp-sftp-proj-'.substr(str_replace('-', '', $project->id), 0, 10);
    }

    public function generateUsername(Project $project): string
    {
        $base = strtolower(preg_replace('/[^a-zA-Z0-9]/', '', (string) $project->slug) ?: 'project');

        return substr(($base ?: 'project').'_'.bin2hex(random_bytes(2)), 0, 24);
    }

    public function isEnabled(Project $project): bool
    {
        return $project->sftp_username !== null && $project->sftp_password !== null && $project->sftp_port !== null;
    }

    public function enable(Project $project, ?int $requestedPort = null): Project
    {
        $project->refresh()->loadMissing('node');
        $node = $project->node;
        if (! $node) {
            throw new OperationException('The project has no node assigned. Deploy or assign a node first.');
        }
        if (! $node->isHealthy()) {
            throw new OperationException("Node {$node->name} is not available (status: {$node->status}).");
        }

        $port = $requestedPort ?: ($project->sftp_port ?: $this->allocatePort($project, $node));
        $this->assertPortAvailable($project, $node, (int) $port);

        $attributes = [
            'sftp_container_name' => $this->containerNameFor($project),
            'sftp_port' => (int) $port,
        ];
        if (! $this->isEnabled($project)) {
            $attributes['sftp_username'] = $project->sftp_username ?: $this->generateUsername($project);
            $attributes['sftp_password'] = $project->sftp_password ?: Str::random(28);
        }
        $project->update($attributes);

        $this->apply($project->fresh());
        ActivityLogger::log('project.sftp_enabled', "SFTP drop folder enabled for {$project->name}", $project, ['port' => $port, 'username' => $project->sftp_username]);

        return $project->fresh();
    }

    public function rotate(Project $project): Project
    {
        if (! $this->isEnabled($project)) {
            throw new OperationException('Enable SFTP before rotating its password.');
        }
        $project->update(['sftp_password' => Str::random(28)]);
        $this->apply($project->fresh());
        ActivityLogger::log('project.sftp_rotated', "SFTP password rotated for {$project->name}", $project, ['port' => $project->sftp_port]);

        return $project->fresh();
    }

    public function disable(Project $project): Project
    {
        $project->loadMissing('node');
        $node = $project->node;
        if ($node && $node->isHealthy()) {
            try {
                AgentClient::for($node)->removeContainer($this->containerNameFor($project), true);
            } catch (AgentException $e) {
                if ($e->status !== 404) {
                    throw new OperationException('Unable to remove the SFTP container: '.$e->getMessage());
                }
            }
        }
        $project->update([
            'sftp_username' => null,
            'sftp_password' => null,
            'sftp_port' => null,
            'sftp_container_name' => null,
        ]);
        ActivityLogger::log('project.sftp_disabled', "SFTP drop folder disabled for {$project->name}", $project);

        return $project->fresh();
    }

    /** Create or recreate the SFTP sidecar container for the project's current node. */
    public function apply(Project $project): void
    {
        $project->loadMissing('node');
        $node = $project->node;
        if (! $node || ! $node->isHealthy()) {
            throw new OperationException('The project node is not available.');
        }
        if (! $this->isEnabled($project)) {
            throw new OperationException('SFTP is not enabled for this project.');
        }
        $agent = AgentClient::for($node);
        $name = $this->containerNameFor($project);
        try {
            $agent->removeContainer($name, true);
        } catch (AgentException $e) {
            if ($e->status !== 404) {
                throw new OperationException('Unable to replace the SFTP container: '.$e->getMessage());
            }
        }
        try {
            $agent->runContainer($this->sftpSpec($project, $node), 300);
        } catch (AgentException $e) {
            throw new OperationException('Unable to start the SFTP container: '.$e->getMessage().($e->logs !== '' ? ' '.mb_substr($e->logs, 0, 300) : ''));
        }
    }

    /** Make sure the sidecar exists on the node without failing the caller if it cannot start. */
    public function sync(Project $project, ?AgentClient $agent = null, ?Node $node = null): bool
    {
        if (! $this->isEnabled($project)) {
            return false;
        }
        $node ??= $project->node;
        if (! $node || ! $node->isHealthy()) {
            return false;
        }
        $agent ??= AgentClient::for($node);
        $name = $this->containerNameFor($project);
        try {
            $status = $agent->containerStatus($name, 10);
            if (($status['running'] ?? false) === true) {
                return true;
            }
        } catch (AgentException $e) {
            if ($e->status !== 404) {
                return false;
            }
        }
        try {
            $agent->removeContainer($name, true);
        } catch (\Throwable) {
            // best effort; runContainer will surface a conflict if it still exists
        }
        $agent->runContainer($this->sftpSpec($project, $node), 300);

        return true;
    }

    public function stop(Project $project): void
    {
        $this->lifecycleAction($project, 'stop', 15);
    }

    public function start(Project $project): void
    {
        $this->lifecycleAction($project, 'start');
    }

    public function restart(Project $project): void
    {
        $this->lifecycleAction($project, 'restart', 15);
    }

    public function remove(Project $project): void
    {
        $project->loadMissing('node');
        $node = $project->node;
        if (! $node || ! $node->isHealthy()) {
            return;
        }
        try {
            AgentClient::for($node)->removeContainer($this->containerNameFor($project), true);
        } catch (\Throwable) {
            // Removing the project should continue even if the optional sidecar is already gone.
        }
    }

    protected function lifecycleAction(Project $project, string $action, int $timeout = 30): void
    {
        if (! $this->isEnabled($project) || ! $project->sftp_container_name) {
            return;
        }
        $project->loadMissing('node');
        $node = $project->node;
        if (! $node || ! $node->isHealthy()) {
            return;
        }
        try {
            AgentClient::for($node)->containerAction($this->containerNameFor($project), $action, $timeout);
        } catch (AgentException) {
            // The sidecar is optional; lifecycle actions on the app container must still succeed.
        }
    }

    /** @return array<string, mixed> */
    public function sftpSpec(Project $project, Node $node): array
    {
        $user = (string) $project->sftp_username;
        $pass = (string) $project->sftp_password;

        return [
            'name' => $this->containerNameFor($project),
            'image' => self::SFTP_IMAGE,
            'labels' => [
                'cloud-panel.role' => 'sftp',
                'cloud-panel.project' => $project->id,
                'cloud-panel.project_slug' => $project->slug,
                'traefik.enable' => 'false',
            ],
            // atmoz/sftp reads users from command arguments: user:pass:uid:gid[:e]
            'cmd' => ["{$user}:{$pass}:1000:1000"],
            'workingDir' => null,
            'cpuLimit' => 0.25,
            'memoryLimitMb' => 128,
            'storageLimitMb' => null,
            'ports' => [['container' => 22, 'host' => (int) $project->sftp_port, 'protocol' => 'tcp']],
            'network' => config('panel.traefik_network', 'cloud-panel'),
            'networkAliases' => [$this->containerNameFor($project)],
            'restartPolicy' => 'unless-stopped',
            'healthcheck' => null,
            'volumes' => [['name' => $project->volumeName(), 'target' => "/home/{$user}"]],
        ];
    }

    /** @return array<string, mixed> */
    public function credentials(Project $project, Request $request): array
    {
        if (! $this->isEnabled($project)) {
            throw new OperationException('SFTP is not enabled for this project. Enable the drop folder first.');
        }
        $project->loadMissing('node');
        $node = $project->node;
        $host = $node && ! empty($node->labels['public_ip'])
            ? (string) $node->labels['public_ip']
            : null;
        if (! $host) {
            $default = $this->settings->get('default_dns_target');
            $host = is_string($default) && $default !== '' ? $default : ($node?->hostname ?: $request->getHost());
        }
        ActivityLogger::log('project.sftp_revealed', "SFTP credentials for {$project->name} viewed", $project, ['sftp_port' => $project->sftp_port]);

        return [
            'host' => $host,
            'port' => (int) $project->sftp_port,
            'username' => $project->sftp_username,
            'password' => $project->sftp_password,
            'path' => '/',
            'url' => 'sftp://'.$project->sftp_username.'@'.$host.':'.$project->sftp_port.'/',
        ];
    }

    protected function allocatePort(Project $project, Node $node): int
    {
        $used = Project::where('id', '!=', $project->id)
            ->get(['host_port', 'sftp_port'])
            ->flatMap(fn ($p) => array_filter([$p->host_port, $p->sftp_port]))
            ->map(fn ($p) => (int) $p)
            ->all();
        $gameUsed = GameServer::where('node_id', $node->id)->get(['sftp_port', 'port', 'host_port']);
        foreach ($gameUsed as $game) {
            foreach ([$game->sftp_port, $game->port, $game->host_port] as $port) {
                if ($port) {
                    $used[] = (int) $port;
                }
            }
        }
        for ($i = 0; $i < 2000; $i++) {
            $candidate = random_int(20000, 29999);
            if (! in_array($candidate, $used, true)) {
                return $candidate;
            }
        }
        throw new OperationException('No free SFTP port could be allocated. Choose one manually.');
    }

    protected function assertPortAvailable(Project $project, Node $node, int $port): void
    {
        if ($port < 1024 || $port > 65535) {
            throw new OperationException('SFTP port must be between 1024 and 65535.');
        }
        $projectClash = Project::where('id', '!=', $project->id)
            ->where(fn ($q) => $q->where('sftp_port', $port)->orWhere('host_port', $port))
            ->exists();
        if ($projectClash) {
            throw new OperationException("Port {$port} is already used by another project.");
        }
        if ($project->host_port && (int) $project->host_port === $port) {
            throw new OperationException('SFTP port must differ from the project public HTTP port.');
        }
        $gameClash = GameServer::where('node_id', $node->id)
            ->where(fn ($q) => $q->where('sftp_port', $port)->orWhere('port', $port)->orWhere('host_port', $port))
            ->exists();
        if ($gameClash) {
            throw new OperationException("SFTP port {$port} is already used by a game server on this node.");
        }
    }
}
