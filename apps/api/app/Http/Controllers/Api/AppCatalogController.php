<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\Node;
use App\Models\Project;
use App\Services\ActivityLogger;
use App\Services\DeploymentService;
use App\Services\DomainService;
use App\Services\ProjectPortService;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Str;

class AppCatalogController extends Controller
{
    public function __construct(
        private readonly DeploymentService $deployments,
        private readonly DomainService $domains,
        private readonly ProjectPortService $ports,
    ) {}

    /** @return array<int, array<string, mixed>> */
    public static function catalog(): array
    {
        return [
            [
                'id' => 'n8n',
                'name' => 'n8n',
                'category' => 'Automation',
                'tagline' => 'Workflow automation platform with 400+ integrations and AI agents.',
                'image' => 'n8nio/n8n:latest',
                'port' => 5678,
                'health_path' => '/healthz',
                'memory_limit_mb' => 1024,
                'cpu_limit' => 1.0,
                'env' => [
                    ['key' => 'N8N_ENCRYPTION_KEY', 'generate' => 'hex32', 'is_secret' => true],
                    ['key' => 'GENERIC_TIMEZONE', 'value' => 'UTC', 'is_secret' => false],
                    ['key' => 'N8N_SECURE_COOKIE', 'value' => 'false', 'is_secret' => false],
                ],
                'docs_url' => 'https://docs.n8n.io',
            ],
            [
                'id' => 'uptime-kuma',
                'name' => 'Uptime Kuma',
                'category' => 'Monitoring',
                'tagline' => 'Self-hosted status pages and multi-protocol uptime monitoring.',
                'image' => 'louislam/uptime-kuma:1',
                'port' => 3001,
                'health_path' => '/',
                'memory_limit_mb' => 512,
                'cpu_limit' => 0.5,
                'env' => [],
                'docs_url' => 'https://github.com/louislam/uptime-kuma',
            ],
            [
                'id' => 'vaultwarden',
                'name' => 'Vaultwarden',
                'category' => 'Security',
                'tagline' => 'Lightweight Bitwarden-compatible password manager server.',
                'image' => 'vaultwarden/server:latest',
                'port' => 80,
                'health_path' => '/alive',
                'memory_limit_mb' => 256,
                'cpu_limit' => 0.5,
                'env' => [
                    ['key' => 'ADMIN_TOKEN', 'generate' => 'hex32', 'is_secret' => true],
                    ['key' => 'SIGNUPS_ALLOWED', 'value' => 'true', 'is_secret' => false],
                ],
                'docs_url' => 'https://github.com/dani-garcia/vaultwarden',
            ],
            [
                'id' => 'gitea',
                'name' => 'Gitea',
                'category' => 'Developer Tools',
                'tagline' => 'Fast, self-hosted Git service with Actions, Issues, and Packages.',
                'image' => 'gitea/gitea:latest',
                'port' => 3000,
                'health_path' => '/api/healthz',
                'memory_limit_mb' => 768,
                'cpu_limit' => 1.0,
                'env' => [
                    ['key' => 'USER_UID', 'value' => '1000', 'is_secret' => false],
                    ['key' => 'USER_GID', 'value' => '1000', 'is_secret' => false],
                ],
                'docs_url' => 'https://docs.gitea.com',
            ],
            [
                'id' => 'pocketbase',
                'name' => 'PocketBase',
                'category' => 'Backend',
                'tagline' => 'Open-source backend in 1 file: SQLite, realtime, auth, and file storage.',
                'image' => 'ghcr.io/muchobien/pocketbase:latest',
                'port' => 8090,
                'health_path' => '/api/health',
                'memory_limit_mb' => 512,
                'cpu_limit' => 0.5,
                'env' => [],
                'docs_url' => 'https://pocketbase.io/docs/',
            ],
            [
                'id' => 'minio',
                'name' => 'MinIO',
                'category' => 'Storage',
                'tagline' => 'High-performance S3-compatible object storage with web console.',
                'image' => 'quay.io/minio/minio:latest',
                'port' => 9001,
                'start_command' => 'server /data --console-address :9001',
                'health_path' => '/',
                'memory_limit_mb' => 768,
                'cpu_limit' => 1.0,
                'env' => [
                    ['key' => 'MINIO_ROOT_USER', 'value' => 'admin', 'is_secret' => false],
                    ['key' => 'MINIO_ROOT_PASSWORD', 'generate' => 'hex24', 'is_secret' => true],
                ],
                'docs_url' => 'https://min.io/docs/minio/container/index.html',
            ],
            [
                'id' => 'ghost',
                'name' => 'Ghost',
                'category' => 'Publishing',
                'tagline' => 'Modern open-source publishing, blog, and newsletter platform.',
                'image' => 'ghost:5-alpine',
                'port' => 2368,
                'health_path' => '/',
                'memory_limit_mb' => 768,
                'cpu_limit' => 1.0,
                'env' => [
                    ['key' => 'NODE_ENV', 'value' => 'production', 'is_secret' => false],
                    ['key' => 'database__client', 'value' => 'sqlite3', 'is_secret' => false],
                    ['key' => 'database__connection__filename', 'value' => '/var/lib/ghost/content/data/ghost.db', 'is_secret' => false],
                ],
                'docs_url' => 'https://ghost.org/docs/',
            ],
            [
                'id' => 'metabase',
                'name' => 'Metabase',
                'category' => 'Analytics',
                'tagline' => 'Business intelligence dashboards and SQL exploration for your databases.',
                'image' => 'metabase/metabase:latest',
                'port' => 3000,
                'health_path' => '/api/health',
                'memory_limit_mb' => 1536,
                'cpu_limit' => 1.5,
                'env' => [
                    ['key' => 'MB_DB_FILE', 'value' => '/data/metabase.db', 'is_secret' => false],
                ],
                'docs_url' => 'https://www.metabase.com/docs/latest/',
            ],
            [
                'id' => 'redis-insight',
                'name' => 'Redis Insight',
                'category' => 'Developer Tools',
                'tagline' => 'Visual GUI to browse, analyze, and debug Redis databases.',
                'image' => 'redis/redisinsight:latest',
                'port' => 5540,
                'health_path' => '/api/health/',
                'memory_limit_mb' => 512,
                'cpu_limit' => 0.5,
                'env' => [],
                'docs_url' => 'https://redis.io/insight/',
            ],
            [
                'id' => 'code-server',
                'name' => 'code-server',
                'category' => 'Developer Tools',
                'tagline' => 'Run VS Code in your browser on your personal cloud VPS.',
                'image' => 'codercom/code-server:latest',
                'port' => 8080,
                'health_path' => '/healthz',
                'memory_limit_mb' => 1536,
                'cpu_limit' => 2.0,
                'env' => [
                    ['key' => 'PASSWORD', 'generate' => 'hex24', 'is_secret' => true],
                ],
                'docs_url' => 'https://coder.com/docs/code-server',
            ],
            [
                'id' => 'grafana',
                'name' => 'Grafana',
                'category' => 'Monitoring',
                'tagline' => 'Dashboards and alerting for metrics, logs and time-series data.',
                'image' => 'grafana/grafana:latest',
                'port' => 3000,
                'health_path' => '/api/health',
                'memory_limit_mb' => 512,
                'cpu_limit' => 0.5,
                'env' => [
                    ['key' => 'GF_SECURITY_ADMIN_USER', 'value' => 'admin', 'is_secret' => false],
                    ['key' => 'GF_SECURITY_ADMIN_PASSWORD', 'generate' => 'hex24', 'is_secret' => true],
                    ['key' => 'GF_USERS_ALLOW_SIGN_UP', 'value' => 'false', 'is_secret' => false],
                    ['key' => 'GF_PATHS_DATA', 'value' => '/data', 'is_secret' => false],
                ],
                'docs_url' => 'https://grafana.com/docs/grafana/latest/',
            ],
            [
                'id' => 'it-tools',
                'name' => 'IT-Tools',
                'category' => 'Developer Tools',
                'tagline' => 'Collection of handy developer and sysadmin utilities in one clean web app.',
                'image' => 'corentinth/it-tools:latest',
                'port' => 80,
                'health_path' => '/',
                'memory_limit_mb' => 128,
                'cpu_limit' => 0.25,
                'env' => [],
                'docs_url' => 'https://github.com/CorentinTh/it-tools',
            ],
            [
                'id' => 'syncthing',
                'name' => 'Syncthing',
                'category' => 'Storage',
                'tagline' => 'Continuous peer-to-peer file synchronisation between your devices.',
                'image' => 'syncthing/syncthing:latest',
                'port' => 8384,
                'health_path' => '/',
                'memory_limit_mb' => 512,
                'cpu_limit' => 0.5,
                'env' => [
                    ['key' => 'STGUIADDRESS', 'value' => '0.0.0.0:8384', 'is_secret' => false],
                ],
                'docs_url' => 'https://docs.syncthing.net/',
            ],
            [
                'id' => 'memos',
                'name' => 'Memos',
                'category' => 'Productivity',
                'tagline' => 'Lightweight, Markdown-based note taking and personal knowledge base.',
                'image' => 'neosmemo/memos:stable',
                'port' => 5230,
                'health_path' => '/healthz',
                'memory_limit_mb' => 256,
                'cpu_limit' => 0.25,
                'env' => [],
                'docs_url' => 'https://www.usememos.com/docs',
            ],
            [
                'id' => 'excalidraw',
                'name' => 'Excalidraw',
                'category' => 'Productivity',
                'tagline' => 'Virtual whiteboard for sketching hand-drawn diagrams and architecture plans.',
                'image' => 'excalidraw/excalidraw:latest',
                'port' => 80,
                'health_path' => '/',
                'memory_limit_mb' => 256,
                'cpu_limit' => 0.5,
                'env' => [],
                'docs_url' => 'https://docs.excalidraw.com/',
            ],
        ];
    }

    public function index(): JsonResponse
    {
        return response()->json(['data' => self::catalog()]);
    }

    public function deploy(Request $request, string $appId): JsonResponse
    {
        $template = collect(self::catalog())->firstWhere('id', $appId);
        abort_unless($template !== null, 404, 'Catalog app not found.');

        $data = $request->validate([
            'name' => ['nullable', 'string', 'max:80'],
            'node_id' => ['nullable', 'uuid', 'exists:nodes,id'],
            'domain' => ['nullable', 'string', 'max:253'],
            'memory_limit_mb' => ['nullable', 'integer', 'min:128', 'max:32768'],
            'cpu_limit' => ['nullable', 'numeric', 'min:0.1', 'max:32'],
        ]);

        $node = isset($data['node_id'])
            ? Node::findOrFail($data['node_id'])
            : Node::query()->where('status', 'online')->where('maintenance_mode', false)->first();

        if (! $node) {
            return response()->json(['message' => 'No online node available for deployment.'], 422);
        }

        $name = trim((string) ($data['name'] ?? '')) ?: $template['name'];
        $baseSlug = Str::slug($name) ?: $template['id'];
        $slug = $baseSlug;
        $suffix = 2;
        while (Project::query()->where('slug', $slug)->exists()) {
            $slug = "{$baseSlug}-{$suffix}";
            $suffix++;
        }

        $hostPort = $this->ports->allocate($node);
        $project = Project::create([
            'name' => $name,
            'slug' => $slug,
            'description' => $template['tagline'],
            'type' => 'web',
            'runtime' => 'prebuilt_image',
            'deployment_method' => 'prebuilt_image',
            'image' => $template['image'],
            'start_command' => $template['start_command'] ?? null,
            'port' => $template['port'],
            'host_port' => $hostPort,
            'expose_host_port' => true,
            'health_path' => $template['health_path'],
            'health_check_grace_seconds' => 60,
            'cpu_limit' => $data['cpu_limit'] ?? $template['cpu_limit'],
            'memory_limit_mb' => $data['memory_limit_mb'] ?? $template['memory_limit_mb'],
            'storage_limit_mb' => 5120,
            'status' => 'created',
            'desired_state' => 'running',
            'node_id' => $node->id,
        ]);

        foreach ($template['env'] as $envItem) {
            $val = $envItem['value'] ?? '';
            if (($envItem['generate'] ?? null) === 'hex32') {
                $val = bin2hex(random_bytes(16));
            } elseif (($envItem['generate'] ?? null) === 'hex24') {
                $val = bin2hex(random_bytes(12));
            }
            $project->environmentVariables()->create([
                'key' => $envItem['key'],
                'value' => $val,
                'is_secret' => (bool) ($envItem['is_secret'] ?? false),
                'build_time' => false,
            ]);
        }

        if (! empty($data['domain'])) {
            try {
                $this->domains->create([
                    'project_id' => $project->id,
                    'domain' => strtolower(trim($data['domain'])),
                    'type' => 'project',
                    'target_port' => $template['port'],
                ]);
            } catch (\Throwable) {
                // Non-fatal: user can attach domain later.
            }
        }

        $deployment = $this->deployments->queue($project, 'app-catalog', ['catalog_app' => $appId]);
        ActivityLogger::log('project.catalog_deployed', "Deployed {$template['name']} from App Catalog", $project);

        return response()->json([
            'message' => "{$template['name']} created and deployment queued.",
            'data' => [
                'project' => $project->load(['node', 'domains']),
                'deployment_id' => $deployment->id,
            ],
        ], 201);
    }
}
