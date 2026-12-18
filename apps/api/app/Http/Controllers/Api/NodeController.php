<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\Node;
use App\Models\NodeAgent;
use App\Services\ActivityLogger;
use App\Services\Agent\AgentException;
use App\Services\NodeService;
use App\Services\SettingsService;
use App\Services\TarService;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Http\Response;
use Illuminate\Support\Facades\Cache;
use Illuminate\Validation\Rule;
use Illuminate\Validation\ValidationException;
use Symfony\Component\HttpFoundation\BinaryFileResponse;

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

    protected function readInstallScript(): ?string
    {
        $candidates = [
            base_path('../../install-node.sh'),
            resource_path('scripts/install-node.sh'),
        ];
        foreach ($candidates as $path) {
            if (is_file($path) && is_readable($path)) {
                return str_replace("\r\n", "\n", (string) file_get_contents($path));
            }
        }

        return null;
    }

    public function installScript(): Response
    {
        $script = $this->readInstallScript();
        if ($script === null) {
            abort(404, 'Node installer script is not available on this server.');
        }

        return response($script, 200, [
            'Content-Type' => 'text/x-shellscript; charset=utf-8',
            'Content-Disposition' => 'inline; filename="install-node.sh"',
            'Cache-Control' => 'no-cache, must-revalidate',
        ]);
    }

    public function joinScript(string $token): Response
    {
        $preset = Cache::get('node_join:'.hash('sha256', $token));
        if (! is_array($preset)) {
            $err = "#!/usr/bin/env bash\necho 'Error: This Cloud Panel node join link is invalid or has expired. Generate a new one in Cloud Panel (Nodes -> One-Command Install).' >&2\nexit 1\n";

            return response($err, 404, [
                'Content-Type' => 'text/x-shellscript; charset=utf-8',
                'Cache-Control' => 'no-store',
            ]);
        }

        $script = $this->readInstallScript();
        if ($script === null) {
            abort(404, 'Node installer script is not available on this server.');
        }

        $envLines = [
            '# Pre-configured by Cloud Panel one-click join link',
            'export CP_PANEL_URL='.$this->posixShellArg((string) ($preset['panel_url'] ?? '')),
            'export CP_JOIN_TOKEN='.$this->posixShellArg($token),
            'export CP_NODE_ROLES='.$this->posixShellArg(implode(',', (array) ($preset['roles'] ?? ['web', 'game', 'database', 'general']))),
        ];
        if (! empty($preset['name'])) {
            $envLines[] = 'export CP_NODE_NAME='.$this->posixShellArg((string) $preset['name']);
        }
        if (! empty($preset['location'])) {
            $envLines[] = 'export CP_NODE_LOCATION='.$this->posixShellArg((string) $preset['location']);
        }
        if (! empty($preset['repo_url'])) {
            $envLines[] = 'export CP_REPO_URL='.$this->posixShellArg((string) $preset['repo_url']);
        }
        if (! empty($preset['image'])) {
            $envLines[] = 'export CP_AGENT_IMAGE='.$this->posixShellArg((string) $preset['image']);
        }
        if (! empty($preset['acme_email'])) {
            $envLines[] = 'export CP_ACME_EMAIL='.$this->posixShellArg((string) $preset['acme_email']);
        }
        if (! empty($preset['panel_ip'])) {
            $envLines[] = 'export CP_PANEL_IP='.$this->posixShellArg((string) $preset['panel_ip']);
        }
        if (! empty($preset['tailscale'])) {
            $envLines[] = 'export CP_INSTALL_TAILSCALE=1';
        }
        if (! empty($preset['allow_public_agent'])) {
            $envLines[] = 'export CP_ALLOW_PUBLIC_AGENT=1';
        }
        if (! empty($preset['insecure'])) {
            $envLines[] = 'export CP_INSECURE_TLS=1';
        }

        $injected = implode("\n", $envLines)."\n";
        $marker = "set -euo pipefail\n";
        if (str_contains($script, $marker)) {
            $script = preg_replace('/'.preg_quote($marker, '/').'/', $marker.$injected, $script, 1) ?? ($injected.$script);
        } else {
            $script = "#!/usr/bin/env bash\n".$injected.$script;
        }

        return response($script, 200, [
            'Content-Type' => 'text/x-shellscript; charset=utf-8',
            'Content-Disposition' => 'inline; filename="join-node.sh"',
            'Cache-Control' => 'no-store, no-cache, must-revalidate',
        ]);
    }

    public function agentBundle(Request $request): BinaryFileResponse|JsonResponse
    {
        $joinToken = trim((string) ($request->header('X-Join-Token') ?: $request->query('join_token', '')));
        $authorizedByJoin = $joinToken !== '' && Cache::has('node_join:'.hash('sha256', $joinToken));
        $user = auth('sanctum')->user();
        $authorizedByAdmin = $user && (bool) ($user->is_admin ?? false);

        if (! $authorizedByJoin && ! $authorizedByAdmin) {
            return response()->json(['message' => 'A valid node join token or admin API token is required to download the agent bundle.'], 401);
        }

        $sourceDir = null;
        foreach ([base_path('../agent'), resource_path('agent-src')] as $candidate) {
            if (is_dir($candidate) && is_file($candidate.'/Dockerfile') && is_file($candidate.'/package.json')) {
                $sourceDir = $candidate;
                break;
            }
        }
        if ($sourceDir === null) {
            return response()->json(['message' => 'Agent source bundle is not available on this panel server.'], 404);
        }

        $tmpDir = storage_path('app/tmp');
        $archivePath = $tmpDir.DIRECTORY_SEPARATOR.'agent-bundle-'.bin2hex(random_bytes(8)).'.tar.gz';
        app(TarService::class)->archiveDirectory($sourceDir, $archivePath, [
            './dist',
            './tests',
            './tmp-test-state',
            './ws-test.cjs',
            './vitest.config.ts',
        ]);

        return response()
            ->download($archivePath, 'cloud-panel-agent-src.tar.gz', [
                'Content-Type' => 'application/gzip',
                'Cache-Control' => 'no-store',
            ])
            ->deleteFileAfterSend(true);
    }

    public function createJoinToken(Request $request): JsonResponse
    {
        $data = $request->validate([
            'name' => ['sometimes', 'nullable', 'string', 'min:2', 'max:100'],
            'location' => ['sometimes', 'nullable', 'string', 'max:120'],
            'roles' => ['sometimes', 'array', 'min:1'],
            'roles.*' => ['string', Rule::in(['web', 'game', 'database', 'general'])],
            'repo_url' => ['sometimes', 'nullable', 'string', 'max:500'],
            'image' => ['sometimes', 'nullable', 'string', 'max:300'],
            'acme_email' => ['sometimes', 'nullable', 'email', 'max:255'],
            'panel_url' => ['sometimes', 'nullable', 'url:http,https', 'max:255'],
            'panel_ip' => ['sometimes', 'nullable', 'ip'],
            'tailscale' => ['sometimes', 'boolean'],
            'allow_public_agent' => ['sometimes', 'boolean'],
            'insecure' => ['sometimes', 'boolean'],
            'ttl_minutes' => ['sometimes', 'integer', 'min:5', 'max:1440'],
        ]);

        $ttlMinutes = (int) ($data['ttl_minutes'] ?? 30);
        $expiresAt = now()->addMinutes($ttlMinutes);
        $token = bin2hex(random_bytes(32));
        $roles = array_values(array_unique($data['roles'] ?? ['web', 'game', 'database', 'general']));

        $settings = app(SettingsService::class);
        $panelUrl = rtrim((string) ($data['panel_url'] ?? $settings->get('panel_url') ?? config('panel.url')), '/');
        if ($panelUrl === '') {
            $panelUrl = rtrim($request->getSchemeAndHttpHost(), '/');
        }
        $panelHost = (string) parse_url($panelUrl, PHP_URL_HOST);
        $panelIsIp = (bool) filter_var($panelHost, FILTER_VALIDATE_IP);
        $insecure = array_key_exists('insecure', $data) ? (bool) $data['insecure'] : ($panelIsIp && str_starts_with($panelUrl, 'https://'));

        $acmeEmail = $data['acme_email'] ?? $settings->get('acme_email');
        if (! is_string($acmeEmail) || trim($acmeEmail) === '' || preg_match('/@example\.(com|org|net)$/i', trim($acmeEmail))) {
            $acmeEmail = null;
        } else {
            $acmeEmail = trim($acmeEmail);
        }

        $panelIp = $data['panel_ip'] ?? ($panelIsIp ? $panelHost : ($settings->get('default_dns_target') ?: null));
        if (! is_string($panelIp) || ! filter_var(trim($panelIp), FILTER_VALIDATE_IP)) {
            $panelIp = null;
        } else {
            $panelIp = trim($panelIp);
        }

        Cache::put('node_join:'.hash('sha256', $token), [
            'name' => ! empty($data['name']) ? trim((string) $data['name']) : null,
            'location' => ! empty($data['location']) ? trim((string) $data['location']) : null,
            'roles' => $roles,
            'repo_url' => ! empty($data['repo_url']) ? trim((string) $data['repo_url']) : null,
            'image' => ! empty($data['image']) ? trim((string) $data['image']) : null,
            'acme_email' => $acmeEmail,
            'panel_url' => $panelUrl,
            'panel_ip' => $panelIp,
            'tailscale' => ! empty($data['tailscale']),
            'allow_public_agent' => ! empty($data['allow_public_agent']),
            'insecure' => $insecure,
            'created_by' => $request->user()?->id,
            'expires_at' => $expiresAt->toIso8601String(),
        ], $expiresAt);

        $scriptUrl = $panelUrl.'/install-node.sh';
        $joinUrl = $panelUrl.'/join/'.$token;
        $curlFlags = $insecure ? '-fsSLk' : '-fsSL';
        $shortCommand = "curl {$curlFlags} ".$this->posixShellArg($joinUrl).' | sudo bash';

        $args = [
            '--panel-url', $this->posixShellArg($panelUrl),
            '--join-token', $this->posixShellArg($token),
            '--roles', $this->posixShellArg(implode(',', $roles)),
        ];
        if (! empty($data['repo_url'])) {
            $args[] = '--repo';
            $args[] = $this->posixShellArg(trim((string) $data['repo_url']));
        }
        if (! empty($data['image'])) {
            $args[] = '--image';
            $args[] = $this->posixShellArg(trim((string) $data['image']));
        }
        if (! empty($data['name'])) {
            $args[] = '--name';
            $args[] = $this->posixShellArg(trim((string) $data['name']));
        }
        if (! empty($data['location'])) {
            $args[] = '--location';
            $args[] = $this->posixShellArg(trim((string) $data['location']));
        }
        if ($acmeEmail !== null) {
            $args[] = '--acme-email';
            $args[] = $this->posixShellArg($acmeEmail);
        }
        if ($panelIp !== null) {
            $args[] = '--panel-ip';
            $args[] = $this->posixShellArg($panelIp);
        }
        if (! empty($data['tailscale'])) {
            $args[] = '--tailscale';
        }
        if (! empty($data['allow_public_agent'])) {
            $args[] = '--allow-public-agent';
        }
        if ($insecure) {
            $args[] = '--insecure';
        }

        $fullCommand = "curl {$curlFlags} ".$this->posixShellArg($scriptUrl).' | sudo bash -s -- '.implode(' ', $args);

        ActivityLogger::log('node.join_token_created', 'Generated one-command node installer token', null, [
            'roles' => $roles,
            'expires_at' => $expiresAt->toIso8601String(),
        ]);

        return response()->json([
            'data' => [
                'join_token' => $token,
                'join_url' => $joinUrl,
                'script_url' => $scriptUrl,
                'panel_url' => $panelUrl,
                'command' => $shortCommand,
                'full_command' => $fullCommand,
                'expires_at' => $expiresAt->toIso8601String(),
                'ttl_minutes' => $ttlMinutes,
                'insecure_tls' => $insecure,
            ],
            'message' => "One-line node join command generated (valid for {$ttlMinutes} minutes, no Git repo required).",
        ], 201);
    }

    public function register(Request $request): JsonResponse
    {
        $data = $request->validate([
            'join_token' => ['required', 'string', 'min:32', 'max:256'],
            'name' => ['sometimes', 'nullable', 'string', 'min:2', 'max:100'],
            'hostname' => ['sometimes', 'nullable', 'string', 'max:253'],
            'agent_url' => ['required', 'url:http,https', 'max:500'],
            'agent_token' => ['required', 'string', 'min:24', 'max:512'],
            'public_ip' => ['sometimes', 'nullable', 'ip'],
            'location' => ['sometimes', 'nullable', 'string', 'max:120'],
            'roles' => ['sometimes', 'array', 'min:1'],
            'roles.*' => ['string', Rule::in(['web', 'game', 'database', 'general'])],
        ]);

        $cacheKey = 'node_join:'.hash('sha256', (string) $data['join_token']);
        $preset = Cache::pull($cacheKey);
        if (! is_array($preset)) {
            return response()->json(['message' => 'Invalid or expired node join token. Generate a fresh command in Cloud Panel.'], 401);
        }

        $baseName = trim((string) ($data['name'] ?: ($preset['name'] ?? '') ?: ($data['hostname'] ?? '') ?: 'node'));
        $baseName = mb_substr($baseName, 0, 92);
        $nodeName = $baseName;
        $suffix = 2;
        while (Node::where('name', $nodeName)->exists()) {
            $nodeName = "{$baseName}-{$suffix}";
            $suffix++;
        }

        $roles = array_values(array_unique($data['roles'] ?? ($preset['roles'] ?? ['web', 'game', 'database', 'general'])));
        $labels = [];
        if (! empty($data['public_ip'])) {
            $labels['public_ip'] = trim((string) $data['public_ip']);
        }

        $node = Node::create([
            'name' => $nodeName,
            'hostname' => $data['hostname'] ?? null,
            'agent_url' => rtrim((string) $data['agent_url'], '/'),
            'agent_token' => (string) $data['agent_token'],
            'roles' => $roles,
            'labels' => $labels,
            'location' => ($data['location'] ?? null) ?: ($preset['location'] ?? null),
            'is_local' => false,
            'status' => 'pending',
        ]);

        NodeAgent::create([
            'node_id' => $node->id,
            'name' => 'primary',
            'token_hash' => hash('sha256', (string) $data['agent_token']),
            'metadata' => ['agent_url' => $node->agent_url, 'registered_via' => 'install-node.sh'],
        ]);

        $reached = $this->nodes->heartbeat($node->fresh(), true);
        ActivityLogger::log('node.auto_registered', "Node {$node->name} auto-registered via install-node.sh", $node, [
            'agent_url' => $node->agent_url,
            'roles' => $node->roles,
            'reachable' => $reached,
        ]);

        $fresh = $node->fresh()->loadCount(['projects', 'gameServers', 'databases', 'containers']);

        return response()->json([
            'data' => [
                'id' => $fresh->id,
                'name' => $fresh->name,
                'status' => $fresh->status,
                'agent_url' => $fresh->agent_url,
                'public_ip' => $fresh->labels['public_ip'] ?? null,
                'roles' => $fresh->roles,
                'reachable' => $reached,
            ],
            'message' => $reached
                ? "Node {$fresh->name} registered and online!"
                : "Node {$fresh->name} registered, but the panel could not reach {$fresh->agent_url} yet. Check firewall/VPN rules for port 9090.",
        ], 201);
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

    public function dockerDisk(Node $node): JsonResponse
    {
        try {
            $usage = \App\Services\Agent\AgentClient::for($node)->dockerDiskUsage();
        } catch (AgentException $e) {
            return response()->json(['message' => 'Unable to read Docker disk usage: '.$e->getMessage()], 502);
        }

        return response()->json(['data' => $usage]);
    }

    public function prune(Request $request, Node $node): JsonResponse
    {
        $all = $request->boolean('all', false);
        $volumes = $request->boolean('volumes', false);
        try {
            $result = \App\Services\Agent\AgentClient::for($node)->pruneSystem($all, $volumes);
        } catch (AgentException $e) {
            return response()->json(['message' => 'Docker cleanup failed on this node: '.$e->getMessage()], 502);
        }
        $mb = round(((int) ($result['reclaimed_bytes'] ?? 0)) / 1048576, 2);
        ActivityLogger::log('node.pruned', "Pruned Docker images & cache on {$node->name} ({$mb} MB reclaimed)", $node, $result);
        $volumesText = $volumes ? ', '.($result['volumes_deleted'] ?? 0).' unused volumes removed' : '';

        return response()->json([
            'data' => $result,
            'message' => "Cleanup complete on {$node->name}: reclaimed {$mb} MB (".($result['images_deleted'] ?? 0).' images, '.($result['containers_deleted'] ?? 0).' stopped containers removed'.$volumesText.').',
        ]);
    }

    public function firewall(Node $node): JsonResponse
    {
        try {
            $status = \App\Services\Agent\AgentClient::for($node)->firewallStatus();
        } catch (AgentException $e) {
            return response()->json(['message' => 'Unable to read host firewall status: '.$e->getMessage()], 502);
        }

        return response()->json(['data' => $status]);
    }

    public function firewallRule(Request $request, Node $node): JsonResponse
    {
        $data = $request->validate([
            'action' => ['required', 'string', Rule::in(['allow', 'deny'])],
            'port' => ['required', 'integer', 'min:1', 'max:65535'],
            'protocol' => ['sometimes', 'string', Rule::in(['tcp', 'udp'])],
            'from' => ['sometimes', 'nullable', 'string', 'max:64'],
        ]);
        $from = isset($data['from']) ? trim((string) $data['from']) : null;
        if ($from !== null && $from !== '') {
            $parts = explode('/', $from, 2);
            if (! filter_var($parts[0], FILTER_VALIDATE_IP)) {
                throw ValidationException::withMessages(['from' => ['Enter a valid IP address or CIDR subnet.']]);
            }
            if (isset($parts[1]) && (! ctype_digit($parts[1]) || (int) $parts[1] > (str_contains($parts[0], ':') ? 128 : 32))) {
                throw ValidationException::withMessages(['from' => ['Enter a valid IP address or CIDR subnet.']]);
            }
        }
        try {
            $result = \App\Services\Agent\AgentClient::for($node)->firewallAddRule([
                'action' => $data['action'],
                'port' => (int) $data['port'],
                'protocol' => $data['protocol'] ?? 'tcp',
                'from' => $from ?: null,
            ]);
        } catch (AgentException $e) {
            return response()->json(['message' => 'Could not update host firewall: '.$e->getMessage()], 502);
        }
        ActivityLogger::log('node.firewall_rule_added', "Firewall rule {$data['action']} ".($data['port'] ?? '').'/'.($data['protocol'] ?? 'tcp')." added on {$node->name}", $node, $result);

        return response()->json(['data' => $result, 'message' => 'Firewall rule applied.']);
    }

    public function firewallDeleteRule(Request $request, Node $node): JsonResponse
    {
        $data = $request->validate([
            'rule' => ['required', 'string', 'max:20', 'regex:/^([0-9]{1,4}|[0-9]{1,5}\/(tcp|udp))$/'],
        ]);
        try {
            $result = \App\Services\Agent\AgentClient::for($node)->firewallDeleteRule($data['rule']);
        } catch (AgentException $e) {
            return response()->json(['message' => 'Could not delete host firewall rule: '.$e->getMessage()], 502);
        }
        ActivityLogger::log('node.firewall_rule_deleted', "Firewall rule {$data['rule']} deleted on {$node->name}", $node, $result);

        return response()->json(['data' => $result, 'message' => 'Firewall rule deleted.']);
    }

    public function fail2ban(Node $node): JsonResponse
    {
        try {
            $status = \App\Services\Agent\AgentClient::for($node)->fail2banStatus();
        } catch (AgentException $e) {
            return response()->json(['message' => 'Unable to read fail2ban status: '.$e->getMessage()], 502);
        }

        return response()->json(['data' => $status]);
    }

    public function fail2banUnban(Request $request, Node $node): JsonResponse
    {
        $data = $request->validate([
            'jail' => ['required', 'string', 'max:64', 'regex:/^[A-Za-z0-9_.-]+$/'],
            'ip' => ['required', 'string', 'max:64', 'ip'],
        ]);
        try {
            $result = \App\Services\Agent\AgentClient::for($node)->fail2banUnban($data['jail'], $data['ip']);
        } catch (AgentException $e) {
            return response()->json(['message' => 'Could not unban IP: '.$e->getMessage()], 502);
        }
        ActivityLogger::log('node.fail2ban_unban', "Unbanned {$data['ip']} from fail2ban jail {$data['jail']} on {$node->name}", $node, $result);

        return response()->json(['data' => $result, 'message' => "Unbanned {$data['ip']} from {$data['jail']}."]);
    }

    public function fail2banAction(Request $request, Node $node): JsonResponse
    {
        $data = $request->validate([
            'action' => ['required', 'string', Rule::in(['start', 'stop', 'restart'])],
        ]);
        try {
            $result = \App\Services\Agent\AgentClient::for($node)->fail2banAction($data['action']);
        } catch (AgentException $e) {
            return response()->json(['message' => 'Could not change fail2ban state: '.$e->getMessage()], 502);
        }
        ActivityLogger::log('node.fail2ban_action', "fail2ban {$data['action']} on {$node->name}", $node, $result);

        return response()->json(['data' => $result, 'message' => "fail2ban {$data['action']} completed."]);
    }

    protected function posixShellArg(string $value): string
    {
        return "'".str_replace("'", "'\"'\"'", $value)."'";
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
