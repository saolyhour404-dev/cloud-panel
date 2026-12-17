<?php

namespace Tests\Feature;

use App\Models\Backup;
use App\Models\Domain;
use App\Models\Node;
use App\Models\Project;
use App\Models\ProjectDeployment;
use App\Models\User;
use App\Services\BackupService;
use App\Services\RuntimeService;
use App\Services\SettingsService;
use App\Services\TraefikService;
use Database\Seeders\RuntimeTemplateSeeder;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Http;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;

class ProFeaturesTest extends TestCase
{
    use RefreshDatabase;

    private function admin(): User
    {
        $user = User::factory()->create(['is_admin' => true]);
        Sanctum::actingAs($user);

        return $user;
    }

    private function project(): Project
    {
        return Project::create([
            'name' => 'Pro App',
            'slug' => 'pro-app',
            'type' => 'application',
            'runtime' => 'laravel',
            'deployment_method' => 'zip',
            'port' => 8080,
            'health_path' => '/up',
            'status' => 'running',
        ]);
    }

    public function test_bulk_env_import_and_export_with_auto_secret_detection(): void
    {
        $this->admin();
        $project = $this->project();

        $dotEnv = <<<'ENV'
# Comment line
APP_ENV=production
APP_URL="https://app.example.com"
export API_SECRET=supersecretvalue123
DB_PASSWORD='my#password'
EMPTY_VAL=
ENV;

        $this->postJson("/api/projects/{$project->id}/environment/import", [
            'content' => $dotEnv,
            'overwrite' => true,
            'auto_secret' => true,
        ])
            ->assertOk()
            ->assertJsonPath('data.created', 5)
            ->assertJsonPath('data.updated', 0);

        $this->assertDatabaseHas('environment_variables', [
            'project_id' => $project->id,
            'key' => 'API_SECRET',
            'is_secret' => true,
        ]);
        $this->assertDatabaseHas('environment_variables', [
            'project_id' => $project->id,
            'key' => 'APP_ENV',
            'is_secret' => false,
        ]);

        // Export masks secrets by default.
        $export = $this->getJson("/api/projects/{$project->id}/environment/export")
            ->assertOk()
            ->json('data.content');
        $this->assertStringContainsString('APP_ENV=production', $export);
        $this->assertStringContainsString('API_SECRET=••••••••••••', $export);
        $this->assertStringNotContainsString('supersecretvalue123', $export);

        // Explicit secret export returns the real values but is audited.
        $withSecrets = $this->getJson("/api/projects/{$project->id}/environment/export?include_secrets=1")
            ->assertOk()
            ->json('data.content');
        $this->assertStringContainsString('supersecretvalue123', $withSecrets);
        $this->assertDatabaseHas('activity_logs', ['action' => 'project.env_exported_with_secrets', 'subject_id' => $project->id]);
    }

    public function test_configuration_backup_export_strips_notification_secrets(): void
    {
        $this->admin();
        $settings = app(SettingsService::class);
        $settings->setMany([
            'panel_name' => 'Secret Test Panel',
            'alert_webhook_url' => 'https://hooks.example.com/services/secret-webhook-path',
            'alert_webhook_secret' => 'webhook-signing-secret',
            'telegram_bot_token' => '123456:ABC-telegram-secret-token',
            'telegram_chat_id' => '-1001234567890',
            'discord_webhook_url' => 'https://discord.com/api/webhooks/123456/discord-secret-token',
            'notify_on_alerts' => true,
        ]);

        $this->assertStringNotContainsString('ABC-telegram-secret-token', (string) DB::table('settings')->where('key', 'telegram_bot_token')->value('value'));
        $this->assertStringNotContainsString('discord-secret-token', (string) DB::table('settings')->where('key', 'discord_webhook_url')->value('value'));

        $backup = Backup::create(['name' => 'config export test', 'type' => 'configuration', 'status' => 'running', 'disk' => 'backups']);
        $tmp = tempnam(sys_get_temp_dir(), 'cp-cfg-');
        $method = new \ReflectionMethod(BackupService::class, 'backupConfiguration');
        $method->setAccessible(true);
        try {
            $method->invoke(app(BackupService::class), $backup, $tmp);
            $json = (string) file_get_contents($tmp);
            $this->assertStringContainsString('Secret Test Panel', $json);
            $this->assertStringContainsString('notify_on_alerts', $json);
            foreach ([
                'webhook-signing-secret',
                'secret-webhook-path',
                'ABC-telegram-secret-token',
                'discord-secret-token',
                '1234567890',
            ] as $secret) {
                $this->assertStringNotContainsString($secret, $json);
            }
        } finally {
            @unlink($tmp);
        }
    }

    public function test_active_deployment_can_be_cancelled_cleanly(): void
    {
        $this->admin();
        $project = $this->project();
        $project->update(['status' => 'deploying']);

        $deployment = ProjectDeployment::create([
            'project_id' => $project->id,
            'number' => 1,
            'status' => 'building',
            'step' => 'Building image',
            'progress' => 30,
        ]);

        $this->postJson("/api/projects/{$project->id}/deployments/{$deployment->id}/cancel")
            ->assertOk()
            ->assertJsonPath('data.status', 'cancelled');

        $deployment->refresh();
        $project->refresh();
        $this->assertSame('cancelled', $deployment->status);
        $this->assertNotSame('deploying', $project->status);
        $this->assertStringContainsString('cancelled', strtolower((string) $deployment->build_logs));
    }

    public function test_laravel_render_injects_vite_node_assets_stage_when_package_json_has_build(): void
    {
        $this->seed(RuntimeTemplateSeeder::class);
        $tmp = sys_get_temp_dir().DIRECTORY_SEPARATOR.'cp-laravel-vite-'.bin2hex(random_bytes(5));
        mkdir($tmp, 0775, true);
        file_put_contents($tmp.'/composer.json', '{"require":{"laravel/framework":"^12.0"}}');
        file_put_contents($tmp.'/artisan', '#!/usr/bin/env php');
        file_put_contents($tmp.'/package.json', json_encode([
            'devDependencies' => ['vite' => '^6.0.0'],
            'scripts' => ['build' => 'vite build'],
        ]));

        try {
            $project = $this->project();
            $rendered = app(RuntimeService::class)->render($project, 'laravel', $tmp, []);
            $dockerfile = $rendered['dockerfile'];
            $this->assertStringContainsString('FROM node:22-alpine AS assets', $dockerfile);
            $this->assertStringContainsString('COPY --from=assets /assets/public/build ./public/build', $dockerfile);

            $vendorPos = strpos($dockerfile, 'FROM composer:2 AS vendor');
            $assetsPos = strpos($dockerfile, 'FROM node:22-alpine AS assets');
            $phpPos = strpos($dockerfile, 'FROM php:');
            $this->assertNotFalse($vendorPos);
            $this->assertNotFalse($assetsPos);
            $this->assertNotFalse($phpPos);
            $this->assertLessThan($assetsPos, $vendorPos, 'Composer vendor stage must precede the Node assets stage');
            $this->assertLessThan($phpPos, $assetsPos, 'Node assets stage must precede the PHP runtime stage');

            $assetsSection = substr($dockerfile, $assetsPos, $phpPos - $assetsPos);
            $this->assertStringContainsString('COPY --from=vendor /app/vendor ./vendor', $assetsSection);
            $this->assertStringNotContainsString('COPY --from=assets', $assetsSection);
            $this->assertLessThan(
                strpos($assetsSection, 'npm run build'),
                strpos($assetsSection, 'COPY --from=vendor /app/vendor ./vendor'),
                'vendor/ must be copied into the assets stage before running Vite/Tailwind build'
            );
            $this->assertSame(1, substr_count($dockerfile, 'COPY --from=assets /assets/public/build ./public/build'));

            $startScript = (string) file_get_contents($tmp.'/.cloud-panel/start-app.sh');
            $this->assertStringContainsString('RUN_OPTIMIZE', $startScript);
            $this->assertStringContainsString('RUN_STORAGE_LINK', $startScript);
            $this->assertStringContainsString('RUN_DB_SHOW', $startScript);
            $this->assertStringContainsString('php artisan db:show', $startScript);
            $this->assertStringContainsString('php artisan migrate --force', $startScript);
            $this->assertStringContainsString('filament:assets', $startScript);
            $this->assertStringContainsString('rm -f bootstrap/cache/*.php public/hot', $startScript);
            $this->assertStringContainsString('php artisan package:discover', $startScript);
        } finally {
            \Illuminate\Support\Facades\File::deleteDirectory($tmp);
        }
    }

    public function test_domain_security_middlewares_and_www_redirect(): void
    {
        $this->admin();
        $project = $this->project();
        $domain = Domain::create([
            'project_id' => $project->id,
            'host' => 'secure.example.com',
            'type' => 'custom',
            'target_port' => 8080,
            'ssl_enabled' => true,
            'redirect_https' => true,
            'basic_auth_enabled' => true,
            'basic_auth_users' => 'admin:$2y$10$abcdef1234567890',
            'rate_limit_avg' => 50,
            'rate_limit_burst' => 100,
            'ip_allowlist' => ['1.2.3.4/32', '10.0.0.0/8'],
            'compression_enabled' => true,
            'status' => 'active',
            'dns_mode' => 'manual',
            'verified_at' => now(),
        ]);

        $traefik = app(TraefikService::class);
        $labels = $traefik->labelsForProject($project, collect([$domain]));
        $router = $traefik->routerName($domain);

        $this->assertStringContainsString("{$router}-auth", $labels["traefik.http.routers.{$router}.middlewares"]);
        $this->assertStringContainsString("{$router}-ratelimit", $labels["traefik.http.routers.{$router}.middlewares"]);
        $this->assertStringContainsString("{$router}-ipallow", $labels["traefik.http.routers.{$router}.middlewares"]);
        $this->assertStringContainsString("{$router}-compress", $labels["traefik.http.routers.{$router}.middlewares"]);
        $this->assertSame('50', $labels["traefik.http.middlewares.{$router}-ratelimit.ratelimit.average"]);
        $this->assertSame('100', $labels["traefik.http.middlewares.{$router}-ratelimit.ratelimit.burst"]);
        $this->assertSame('1.2.3.4/32,10.0.0.0/8', $labels["traefik.http.middlewares.{$router}-ipallow.ipallowlist.sourcerange"]);
        $this->assertSame('true', $labels["traefik.http.middlewares.{$router}-compress.compress"]);

        // One-click www redirect
        $this->postJson("/api/domains/{$domain->id}/www-redirect")
            ->assertCreated()
            ->assertJsonPath('data.host', 'www.secure.example.com')
            ->assertJsonPath('data.redirect_to', 'https://secure.example.com');
    }

    public function test_node_prune_and_telegram_discord_notifications(): void
    {
        $this->admin();
        $node = Node::create([
            'name' => 'prune-node',
            'agent_url' => 'http://127.0.0.1:9090',
            'agent_token' => str_repeat('p', 48),
            'status' => 'online',
            'roles' => ['web'],
            'labels' => [],
            'last_heartbeat_at' => now(),
        ]);

        Http::fake([
            '*/v1/system/prune' => Http::response(['data' => [
                'reclaimed_bytes' => 52428800,
                'images_deleted' => 3,
                'containers_deleted' => 2,
                'builder_reclaimed_bytes' => 10485760,
            ]]),
            'https://api.telegram.org/*' => Http::response(['ok' => true, 'result' => ['message_id' => 1]]),
            'https://discord.com/api/webhooks/*' => Http::response('', 204),
        ]);

        $this->postJson("/api/nodes/{$node->id}/prune", ['all' => false])
            ->assertOk()
            ->assertJsonPath('data.images_deleted', 3);

        $this->putJson('/api/settings', [
            'telegram_bot_token' => '123456:ABC-test-token',
            'telegram_chat_id' => '-1001234567890',
            'discord_webhook_url' => 'https://discord.com/api/webhooks/123456/abcdef',
            'notify_on_deploy_success' => true,
        ])
            ->assertOk()
            ->assertJsonPath('data.settings.telegram_bot_token_set', true)
            ->assertJsonPath('data.settings.discord_webhook_set', true)
            ->assertJsonMissingPath('data.settings.telegram_bot_token')
            ->assertJsonMissingPath('data.settings.discord_webhook_url');

        $this->postJson('/api/settings/test-notification', ['channel' => 'telegram'])->assertOk();
        $this->postJson('/api/settings/test-notification', ['channel' => 'discord'])->assertOk();
    }
}
