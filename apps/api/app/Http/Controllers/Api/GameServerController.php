<?php

namespace App\Http\Controllers\Api;

use App\Exceptions\OperationException;
use App\Http\Controllers\Controller;
use App\Models\Container;
use App\Models\GameServer;
use App\Models\GameTemplate;
use App\Models\Node;
use App\Services\ActivityLogger;
use App\Services\Agent\AgentClient;
use App\Services\Agent\AgentException;
use App\Services\GameServerService;
use App\Services\HostPortService;
use App\Services\SettingsService;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Str;
use Illuminate\Validation\Rule;
use Illuminate\Validation\ValidationException;

class GameServerController extends Controller
{
    public function __construct(
        private readonly GameServerService $games,
        private readonly SettingsService $settings,
        private readonly HostPortService $hostPorts,
    ) {}

    public function templates(): JsonResponse
    {
        return response()->json(['data' => GameTemplate::orderBy('name')->get()]);
    }

    public function index(Request $request): JsonResponse
    {
        $query = GameServer::with(['node:id,name,status,location,labels', 'template']);
        if ($request->query('node_id')) {
            $query->where('node_id', $request->query('node_id'));
        }
        if ($request->query('status')) {
            $query->where('status', $request->query('status'));
        }
        if ($search = trim((string) $request->query('search', ''))) {
            $query->where('name', 'like', "%{$search}%");
        }
        $servers = $query->orderBy('name')->get();
        $containers = Container::whereIn('game_server_id', $servers->pluck('id'))->get()->keyBy('name');
        foreach ($servers as $server) {
            $server->setAttribute('stats', $containers->get((string) $server->container_name)?->stats);
            $server->setAttribute('public_host', $this->publicHost($server));
            $server->setAttribute('variables', $this->maskSecretVariables($server));
        }

        return response()->json(['data' => $servers]);
    }

    public function store(Request $request): JsonResponse
    {
        $data = $request->validate([
            'name' => ['required', 'string', 'min:2', 'max:80'],
            'node_id' => ['required', 'uuid', 'exists:nodes,id'],
            'game_template_id' => ['required', 'integer', 'exists:game_templates,id'],
            'image' => ['sometimes', 'nullable', 'string', 'max:300'],
            'version' => ['sometimes', 'nullable', 'string', 'max:64'],
            'cpu_limit' => ['sometimes', 'numeric', 'min:0.1', 'max:64'],
            'memory_limit_mb' => ['sometimes', 'integer', 'min:128', 'max:524288'],
            'disk_limit_mb' => ['sometimes', 'integer', 'min:256', 'max:1048576'],
            'port' => ['sometimes', 'integer', 'min:1024', 'max:65535'],
            'host_port' => ['sometimes', 'nullable', 'integer', 'min:1024', 'max:65535'],
            'variables' => ['sometimes', 'array', 'max:80'],
            'startup_command' => ['sometimes', 'nullable', 'string', 'max:1000'],
            'working_dir' => ['sometimes', 'nullable', 'string', 'max:512'],
            'sftp_enabled' => ['sometimes', 'boolean'],
            'sftp_port' => ['sometimes', 'nullable', 'integer', 'min:1024', 'max:65535'],
            'backup_schedule' => ['sometimes', 'nullable', Rule::in(['hourly', 'every_6_hours', 'daily', 'weekly'])],
            'backup_retention_days' => ['sometimes', 'nullable', 'integer', 'min:1', 'max:365'],
        ]);

        $template = GameTemplate::findOrFail($data['game_template_id']);
        $node = Node::findOrFail($data['node_id']);
        if (! $node->isHealthy()) {
            throw ValidationException::withMessages(['node_id' => ['The selected node is not online or is in maintenance mode.']]);
        }
        if (! $node->hasRole('game') && ! $node->hasRole('general')) {
            throw ValidationException::withMessages(['node_id' => ['The selected node does not have the game role.']]);
        }

        $image = trim((string) ($data['image'] ?? '')) ?: $template->default_image;
        if (! preg_match('/^[a-zA-Z0-9][a-zA-Z0-9._\/:@-]{0,299}$/', $image)) {
            throw ValidationException::withMessages(['image' => ['Enter a valid Docker image reference.']]);
        }
        if ($template->slug === 'custom' && empty($data['image'])) {
            throw ValidationException::withMessages(['image' => ['Custom game servers need a Docker image.']]);
        }

        $port = (int) ($data['port'] ?? $template->default_port);

        $variables = [];
        foreach (($data['variables'] ?? []) as $key => $value) {
            if (! is_string($key) || ! preg_match('/^[A-Z0-9_]{1,64}$/', $key)) {
                throw ValidationException::withMessages(['variables' => ['Variable keys must use uppercase letters, digits and underscores.']]);
            }
            if (! is_scalar($value) && $value !== null) {
                throw ValidationException::withMessages(['variables' => ["Variable {$key} must be a text, number or boolean value."]]);
            }
            if (strlen((string) $value) > 1024) {
                throw ValidationException::withMessages(['variables' => ["Variable {$key} is too long."]]);
            }
            $variables[$key] = is_bool($value) ? ($value ? 'true' : 'false') : (string) $value;
        }
        // Reject newlines in values that end up in container environment variables.
        foreach ($variables as $key => $value) {
            if (str_contains($value, "\0")) {
                throw ValidationException::withMessages(['variables' => ["Variable {$key} contains an invalid character."]]);
            }
        }
        $startup = $data['startup_command'] ?? null;
        if ($startup !== null && (str_contains($startup, "\n") || str_contains($startup, "\r"))) {
            throw ValidationException::withMessages(['startup_command' => ['Startup command must be a single line.']]);
        }
        $workingDir = $data['working_dir'] ?? null;
        if ($workingDir !== null && (! str_starts_with($workingDir, '/') || str_contains($workingDir, '..'))) {
            throw ValidationException::withMessages(['working_dir' => ['Working directory must be an absolute container path without ..']]);
        }

        $id = (string) Str::uuid();
        $sftpEnabled = (bool) ($data['sftp_enabled'] ?? true);
        $requestedHostPort = isset($data['host_port']) && $data['host_port'] !== null ? (int) $data['host_port'] : null;
        $requestedSftpPort = $sftpEnabled && isset($data['sftp_port']) && $data['sftp_port'] !== null ? (int) $data['sftp_port'] : null;

        // Multiple game servers (e.g. several Minecraft worlds) can share the same
        // container port. Public host ports must be unique per node and free on the
        // Docker daemon (containers started outside the panel count too). The lock
        // serialises concurrent creates so two servers never pick the same port.
        $server = Cache::lock("node-host-ports:{$node->id}", 30)->block(15, function () use (
            $data, $node, $template, $image, $id, $port, $sftpEnabled, $requestedHostPort, $requestedSftpPort, $variables, $startup, $workingDir
        ) {
            $used = $this->hostPorts->usedPorts($node);

            if ($requestedHostPort !== null) {
                if (isset($used[$requestedHostPort])) {
                    throw ValidationException::withMessages(['host_port' => ["Port {$requestedHostPort} is already used by {$used[$requestedHostPort]} on this node."]]);
                }
                $hostPort = $requestedHostPort;
                $used[$hostPort] = 'this game server';
            } else {
                try {
                    $hostPort = $this->hostPorts->allocate($used, $port);
                } catch (OperationException $e) {
                    throw ValidationException::withMessages(['host_port' => [$e->getMessage()]]);
                }
            }

            $additionalPorts = [];
            foreach (($template->additional_ports ?? []) as $extra) {
                if (! is_array($extra) || empty($extra['port'])) {
                    continue;
                }
                $containerPort = (int) $extra['port'];
                $preferred = isset($extra['host_port']) && $extra['host_port'] ? (int) $extra['host_port'] : $containerPort;
                try {
                    $extraHostPort = $this->hostPorts->allocate($used, $preferred);
                } catch (OperationException $e) {
                    throw ValidationException::withMessages(['host_port' => [$e->getMessage()]]);
                }
                $additionalPorts[] = array_merge($extra, [
                    'port' => $containerPort,
                    'host_port' => $extraHostPort,
                ]);
            }

            $sftpPort = null;
            if ($sftpEnabled) {
                if ($requestedSftpPort !== null) {
                    if (isset($used[$requestedSftpPort])) {
                        throw ValidationException::withMessages(['sftp_port' => ["SFTP port {$requestedSftpPort} is already in use on this node."]]);
                    }
                    $sftpPort = $requestedSftpPort;
                    $used[$sftpPort] = 'this game server SFTP';
                } else {
                    try {
                        $sftpPort = $this->hostPorts->allocateSftp($used);
                    } catch (OperationException $e) {
                        throw ValidationException::withMessages(['sftp_port' => [$e->getMessage()]]);
                    }
                }
            }

            return GameServer::create([
                'id' => $id,
                'name' => trim($data['name']),
                'node_id' => $node->id,
                'game_template_id' => $template->id,
                'container_name' => 'cp-game-'.substr(str_replace('-', '', $id), 0, 12),
                'volume_name' => 'cp-game-'.$id.'-data',
                'sftp_container_name' => $sftpEnabled ? 'cp-sftp-'.substr(str_replace('-', '', $id), 0, 12) : null,
                'image' => $image,
                'version' => $data['version'] ?? $template->default_version,
                'status' => 'installing',
                'install_status' => 'pending',
                'cpu_limit' => $data['cpu_limit'] ?? 2,
                'memory_limit_mb' => $data['memory_limit_mb'] ?? 2048,
                'disk_limit_mb' => $data['disk_limit_mb'] ?? 10240,
                'port' => $port,
                'host_port' => $hostPort,
                'additional_ports' => $additionalPorts,
                'working_dir' => $workingDir,
                'startup_command' => $startup,
                'variables' => $variables,
                'sftp_username' => $sftpEnabled ? $this->games->generateSftpUsername($template->slug, trim($data['name'])) : null,
                'sftp_password' => $sftpEnabled ? Str::random(28) : null,
                'sftp_port' => $sftpPort,
                'backup_schedule' => $data['backup_schedule'] ?? null,
                'backup_retention_days' => $data['backup_retention_days'] ?? 14,
            ]);
        });

        ActivityLogger::log('game.queued', "Game server {$server->name} installation queued", $server, ['template' => $template->slug, 'node_id' => $node->id, 'image' => $image]);
        \App\Jobs\ProvisionGameServerJob::dispatch($server->id);

        return response()->json(['data' => $this->detail($server->fresh()), 'message' => 'Game server installation started. It will appear online once the container is running and healthy.'], 202);
    }

    public function show(GameServer $gameServer): JsonResponse
    {
        return response()->json(['data' => $this->detail($gameServer)]);
    }

    public function update(Request $request, GameServer $gameServer): JsonResponse
    {
        $server = $gameServer;
        if (in_array($server->status, ['installing', 'stopping'], true)) {
            throw ValidationException::withMessages(['game' => ['Wait for the current game server operation to finish.']]);
        }
        $data = $request->validate([
            'name' => ['sometimes', 'string', 'min:2', 'max:80'],
            'image' => ['sometimes', 'string', 'max:300', 'regex:/^[a-zA-Z0-9][a-zA-Z0-9._\/:@-]*$/'],
            'version' => ['sometimes', 'nullable', 'string', 'max:64'],
            'cpu_limit' => ['sometimes', 'numeric', 'min:0.1', 'max:64'],
            'memory_limit_mb' => ['sometimes', 'integer', 'min:128', 'max:524288'],
            'disk_limit_mb' => ['sometimes', 'integer', 'min:256', 'max:1048576'],
            'variables' => ['sometimes', 'array', 'max:80'],
            'startup_command' => ['sometimes', 'nullable', 'string', 'max:1000'],
            'working_dir' => ['sometimes', 'nullable', 'string', 'max:512'],
            'backup_schedule' => ['sometimes', 'nullable', Rule::in(['hourly', 'every_6_hours', 'daily', 'weekly'])],
            'backup_retention_days' => ['sometimes', 'nullable', 'integer', 'min:1', 'max:365'],
        ]);
        $restartRequired = false;
        foreach (['image', 'version', 'cpu_limit', 'memory_limit_mb', 'disk_limit_mb', 'variables', 'startup_command', 'working_dir'] as $key) {
            if (array_key_exists($key, $data)) {
                if ($key === 'variables') {
                    $existingVars = is_array($server->variables) ? $server->variables : [];
                    $vars = [];
                    foreach ($data['variables'] as $k => $v) {
                        if (! is_string($k) || ! preg_match('/^[A-Z0-9_]{1,64}$/', $k)) {
                            throw ValidationException::withMessages(['variables' => ['Variable keys must use uppercase letters, digits and underscores.']]);
                        }
                        if (! is_scalar($v) && $v !== null) {
                            throw ValidationException::withMessages(['variables' => ["Variable {$k} must be a text, number or boolean value."]]);
                        }
                        $strVal = is_bool($v) ? ($v ? 'true' : 'false') : (string) $v;
                        if (strlen($strVal) > 1024 || str_contains($strVal, "\0")) {
                            throw ValidationException::withMessages(['variables' => ["Variable {$k} is invalid or too long."]]);
                        }
                        // Keep stored secret value when the masked placeholder is submitted unchanged.
                        if ($strVal === '••••••••••••' && array_key_exists($k, $existingVars)) {
                            $vars[$k] = (string) $existingVars[$k];
                        } else {
                            $vars[$k] = $strVal;
                        }
                    }
                    $data['variables'] = $vars;
                }
                if ($key === 'working_dir' && $data[$key] !== null && (! str_starts_with($data[$key], '/') || str_contains($data[$key], '..'))) {
                    throw ValidationException::withMessages(['working_dir' => ['Working directory must be an absolute container path without ..']]);
                }
                if ($key === 'startup_command' && $data[$key] !== null && (str_contains($data[$key], "\n") || str_contains($data[$key], "\r"))) {
                    throw ValidationException::withMessages(['startup_command' => ['Startup command must be a single line.']]);
                }
                if (json_encode($server->{$key}) !== json_encode($data[$key])) {
                    $restartRequired = true;
                }
            }
        }
        $server->update($data);
        $message = 'Game server updated.';
        if ($restartRequired) {
            $server->update(['status' => 'installing', 'install_status' => 'installing', 'last_error' => null]);
            \App\Jobs\ProvisionGameServerJob::dispatch($server->id);
            $message = 'Startup configuration changed. The server is restarting with the new settings; world data is preserved.';
        }
        ActivityLogger::log('game.updated', "Game server {$server->name} updated", $server, ['restart_required' => $restartRequired]);

        return response()->json(['data' => $this->detail($server->fresh()), 'message' => $message], $restartRequired ? 202 : 200);
    }

    public function destroy(Request $request, GameServer $gameServer): JsonResponse
    {
        $server = $gameServer;
        $data = $request->validate(['confirm_name' => ['required', 'string']]);
        if ($data['confirm_name'] !== $server->name) {
            throw ValidationException::withMessages(['confirm_name' => ['Type the game server name exactly to confirm deletion.']]);
        }
        $this->games->destroy($server, $request->boolean('remove_volume', true));

        return response()->json(['data' => ['deleted' => true]]);
    }

    public function action(Request $request, GameServer $gameServer, string $action): JsonResponse
    {
        $server = $gameServer;
        if (! in_array($action, ['start', 'stop', 'restart', 'kill'], true)) {
            abort(404);
        }
        if (in_array($server->status, ['installing', 'stopping'], true)) {
            throw ValidationException::withMessages(['game' => ['Wait for the current installation or start operation to finish.']]);
        }
        try {
            $server = $this->games->action($server, $action);
        } catch (\App\Exceptions\OperationException $e) {
            throw ValidationException::withMessages(['game' => [$e->getMessage()]]);
        }

        return response()->json(['data' => $this->detail($server)]);
    }

    public function reinstall(Request $request, GameServer $gameServer): JsonResponse
    {
        $server = $gameServer;
        if (in_array($server->status, ['installing', 'stopping'], true)) {
            throw ValidationException::withMessages(['game' => ['An installation is already in progress.']]);
        }
        $wipe = $request->boolean('wipe');
        if ($wipe) {
            $server->loadMissing('node');
            $node = $server->node;
            if (! $node || ! $node->isHealthy()) {
                throw ValidationException::withMessages(['game' => ['Node unavailable; cannot wipe server files right now.']]);
            }
            $agent = AgentClient::for($node);
            foreach (array_filter([$server->container_name, $server->sftp_container_name]) as $name) {
                try {
                    $agent->removeContainer($name, true);
                } catch (AgentException $e) {
                    if ($e->status !== 404) {
                        throw ValidationException::withMessages(['game' => [$e->getMessage()]]);
                    }
                }
            }
            try {
                $agent->removeVolume($server->volume_name ?: 'cp-game-'.$server->id.'-data');
            } catch (AgentException $e) {
                throw ValidationException::withMessages(['game' => ['Unable to wipe data volume: '.$e->getMessage()]]);
            }
            ActivityLogger::log('game.wiped', "Data volume wiped for game server {$server->name}", $server);
        }
        $server->update(['status' => 'installing', 'install_status' => 'installing', 'last_error' => null]);
        \App\Jobs\ProvisionGameServerJob::dispatch($server->id);
        ActivityLogger::log('game.reinstall', "Reinstall started for game server {$server->name}", $server, ['wipe' => $wipe]);

        return response()->json(['data' => $this->detail($server->fresh()), 'message' => $wipe ? 'Reinstall started with a clean data volume.' : 'Reinstall started. Existing world data is preserved.'], 202);
    }

    public function command(Request $request, GameServer $gameServer): JsonResponse
    {
        $server = $gameServer;
        $data = $request->validate(['command' => ['required', 'string', 'max:1000']]);
        if (str_contains($data['command'], "\n") || str_contains($data['command'], "\r")) {
            throw ValidationException::withMessages(['command' => ['Send one console command at a time.']]);
        }
        try {
            $this->games->sendCommand($server, $data['command']);
        } catch (\App\Exceptions\OperationException $e) {
            throw ValidationException::withMessages(['command' => [$e->getMessage()]]);
        }

        return response()->json(['data' => ['sent' => true]]);
    }

    public function logs(Request $request, GameServer $gameServer): JsonResponse
    {
        $server = $gameServer;
        $server->loadMissing('node');
        $node = $server->node;
        if (! $node || ! $node->isHealthy()) {
            return response()->json(['data' => ['logs' => '', 'available' => false, 'message' => 'Node is not available.']]);
        }
        $tail = min(2000, max(10, (int) $request->query('tail', 250)));
        try {
            $logs = AgentClient::for($node)->logs((string) $server->container_name, $tail, true);

            return response()->json(['data' => ['logs' => $logs, 'available' => true, 'message' => null]]);
        } catch (AgentException $e) {
            return response()->json(['data' => ['logs' => '', 'available' => false, 'message' => $e->status === 404 ? 'Game server container has not been created yet.' : $e->getMessage()]]);
        }
    }

    public function revealSftp(GameServer $gameServer): JsonResponse
    {
        $server = $gameServer;
        ActivityLogger::log('game.sftp_revealed', "SFTP credentials for {$server->name} viewed", $server, ['sftp_port' => $server->sftp_port]);
        $server->loadMissing('node');

        return response()->json(['data' => [
            'host' => $this->publicHost($server),
            'port' => $server->sftp_port,
            'username' => $server->sftp_username,
            'password' => $server->sftp_password,
            'path' => $server->working_dir ?: ($server->template?->working_dir ?: '/data'),
        ]]);
    }

    protected function detail(GameServer $server): array
    {
        $server->load(['node:id,name,status,location,labels,hostname', 'template']);
        $containers = Container::where('game_server_id', $server->id)->get()->keyBy('name');
        $server->setAttribute('stats', $containers->get((string) $server->container_name)?->stats);
        $server->setAttribute('public_host', $this->publicHost($server));
        $payload = $server->toArray();
        $payload['variables'] = $this->maskSecretVariables($server);

        return $payload;
    }

    /** @return array<string, mixed> */
    protected function maskSecretVariables(GameServer $server): array
    {
        $vars = is_array($server->variables) ? $server->variables : [];
        if ($vars === []) {
            return [];
        }
        $secretKeys = [];
        foreach (($server->template?->variables ?? []) as $def) {
            if (is_array($def) && ! empty($def['secret']) && ! empty($def['key'])) {
                $secretKeys[(string) $def['key']] = true;
            }
        }
        foreach ($vars as $k => $v) {
            if (isset($secretKeys[$k]) || preg_match('/(PASSWORD|PASS|SECRET|TOKEN|API_KEY)/i', (string) $k)) {
                $vars[$k] = $v === '' || $v === null ? '' : '••••••••••••';
            }
        }

        return $vars;
    }

    protected function publicHost(GameServer $server): ?string
    {
        $server->loadMissing('node');
        $node = $server->node;
        if ($node && ! empty($node->labels['public_ip'])) {
            return (string) $node->labels['public_ip'];
        }
        $default = $this->settings->get('default_dns_target');

        return is_string($default) && $default !== '' ? $default : ($node?->hostname ?: null);
    }

}
