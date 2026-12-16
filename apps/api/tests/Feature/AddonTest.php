<?php

namespace Tests\Feature;

use App\Exceptions\OperationException;
use App\Models\Node;
use App\Models\Project;
use App\Models\User;
use App\Services\AddonService;
use App\Services\RuntimeService;
use Database\Seeders\RuntimeTemplateSeeder;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;

class AddonTest extends TestCase
{
    use RefreshDatabase;

    private string $tmp;

    protected function setUp(): void
    {
        parent::setUp();
        $this->seed(RuntimeTemplateSeeder::class);
        $this->tmp = sys_get_temp_dir().DIRECTORY_SEPARATOR.'cp-addons-'.bin2hex(random_bytes(5));
        mkdir($this->tmp, 0775, true);
    }

    protected function tearDown(): void
    {
        $this->deleteTree($this->tmp);
        parent::tearDown();
    }

    private function deleteTree(string $dir): void
    {
        if (! is_dir($dir)) {
            return;
        }
        foreach (scandir($dir) ?: [] as $entry) {
            if ($entry === '.' || $entry === '..') {
                continue;
            }
            $path = $dir.DIRECTORY_SEPARATOR.$entry;
            is_dir($path) ? $this->deleteTree($path) : @unlink($path);
        }
        @rmdir($dir);
    }

    private function workspace(string $name, array $files = []): string
    {
        $dir = $this->tmp.DIRECTORY_SEPARATOR.$name;
        mkdir($dir, 0775, true);
        foreach ($files as $relative => $contents) {
            $path = $dir.DIRECTORY_SEPARATOR.str_replace('/', DIRECTORY_SEPARATOR, $relative);
            if (! is_dir(dirname($path))) {
                mkdir(dirname($path), 0775, true);
            }
            file_put_contents($path, $contents);
        }

        return $dir;
    }

    private function admin(): User
    {
        return User::factory()->create(['email' => 'admin@example.com', 'is_admin' => true]);
    }

    private function node(): Node
    {
        return Node::create([
            'name' => 'addon-node',
            'agent_url' => 'http://127.0.0.1:9090',
            'agent_token' => str_repeat('d', 48),
            'status' => 'online',
            'roles' => ['web', 'general'],
            'labels' => [],
            'last_heartbeat_at' => now(),
        ]);
    }

    public function test_catalog_exposes_expected_addons_and_requires_authentication(): void
    {
        $this->getJson('/api/addons')->assertUnauthorized();

        Sanctum::actingAs($this->admin());
        $response = $this->getJson('/api/addons')->assertOk();
        $addons = collect($response->json('data'))->keyBy('id');

        $this->assertSame(['ffmpeg', 'aria2', 'imagemagick', 'chromium', 'firefox'], $addons->keys()->all());
        foreach ($addons as $addon) {
            $this->assertNotEmpty($addon['name']);
            $this->assertNotEmpty($addon['description']);
            $this->assertIsArray($addon['binaries']);
            $this->assertArrayNotHasKey('packages', $addon);
        }
        $this->assertSame(1024, $addons['chromium']['recommended_memory_mb']);
        $this->assertContains('CHROME_BIN', $addons['chromium']['env_variables']);
        $this->assertContains('PUPPETEER_EXECUTABLE_PATH', $addons['chromium']['env_variables']);
        $this->assertContains('FIREFOX_BIN', $addons['firefox']['env_variables']);
    }

    public function test_project_addons_are_validated_normalized_and_persisted(): void
    {
        Sanctum::actingAs($this->admin());
        $node = $this->node();
        $base = [
            'name' => 'Headless Bot',
            'type' => 'application',
            'deployment_method' => 'zip',
            'port' => 3000,
            'node_id' => $node->id,
        ];

        // Unknown add-ons and unsupported project types are rejected.
        $this->postJson('/api/projects', $base + ['runtime' => 'discord_bot_node', 'addons' => ['not-real']])
            ->assertStatus(422)->assertJsonValidationErrors('addons.0');
        $this->postJson('/api/projects', $base + ['runtime' => 'discord_bot_node', 'addons' => ['ffmpeg', 'ffmpeg']])
            ->assertStatus(422);
        $this->postJson('/api/projects', $base + ['runtime' => 'static', 'addons' => ['ffmpeg']])
            ->assertStatus(422)->assertJsonValidationErrors('addons');
        $this->postJson('/api/projects', $base + ['runtime' => 'react', 'addons' => ['ffmpeg']])
            ->assertStatus(422)->assertJsonValidationErrors('addons');
        $this->postJson('/api/projects', array_merge($base, ['deployment_method' => 'image', 'runtime' => 'image', 'image' => 'nginx:alpine', 'addons' => ['ffmpeg']]))
            ->assertStatus(422)->assertJsonValidationErrors('addons');
        $this->postJson('/api/projects', array_merge($base, ['deployment_method' => 'dockerfile', 'repo_url' => 'https://example.com/app.git', 'runtime' => 'auto', 'addons' => ['aria2']]))
            ->assertStatus(422)->assertJsonValidationErrors('addons');

        $created = $this->postJson('/api/projects', $base + [
            'runtime' => 'discord_bot_node',
            'runtime_version' => '24',
            'addons' => ['chromium', 'ffmpeg'],
        ])->assertCreated();
        // Stored in catalog order for reproducible Docker layer caching.
        $this->assertSame(['ffmpeg', 'chromium'], $created->json('data.addons'));

        $project = Project::where('slug', 'headless-bot')->firstOrFail();
        $this->assertSame(['ffmpeg', 'chromium'], $project->addons);
        $this->assertSame(['ffmpeg', 'chromium'], $project->addonIds());

        // Updating replaces the selection; empty clears it.
        $this->patchJson("/api/projects/{$project->id}", ['addons' => ['firefox', 'aria2']])
            ->assertOk()->assertJsonPath('data.addons', ['aria2', 'firefox']);
        $this->assertSame(['aria2', 'firefox'], $project->fresh()->addons);

        // Removing add-ons is required before switching to an unsupported runtime.
        $this->patchJson("/api/projects/{$project->id}", ['runtime' => 'static'])
            ->assertStatus(422)->assertJsonValidationErrors('addons');
        $this->patchJson("/api/projects/{$project->id}", ['runtime' => 'static', 'addons' => []])
            ->assertOk()->assertJsonPath('data.runtime', 'static')->assertJsonPath('data.addons', []);
    }

    public function test_projects_without_addons_serialize_an_empty_array(): void
    {
        Sanctum::actingAs($this->admin());
        $response = $this->postJson('/api/projects', [
            'name' => 'Plain Node App',
            'type' => 'application',
            'runtime' => 'node',
            'deployment_method' => 'zip',
            'port' => 3000,
        ])->assertCreated();

        $response->assertJsonPath('data.addons', []);
    }

    public function test_node_bot_dockerfile_installs_browsers_and_media_addons_on_alpine(): void
    {
        $workspace = $this->workspace('whatsapp-bot', [
            'package.json' => json_encode([
                'name' => 'wa-bot',
                'main' => 'bot.js',
                'dependencies' => ['whatsapp-web.js' => '^1.26.0'],
            ]),
            'package-lock.json' => '{}',
            'bot.js' => "console.log('bot');\n",
        ]);
        $service = app(RuntimeService::class);
        $detected = $service->detect($workspace);

        $project = new Project([
            'name' => 'WhatsApp Bot', 'slug' => 'whatsapp-bot', 'runtime' => 'node',
            'runtime_version' => '24', 'port' => 3000, 'build_config' => [],
            'addons' => ['chromium', 'ffmpeg', 'aria2', 'imagemagick', 'firefox'],
        ]);
        $rendered = $service->render($project, 'node', $workspace, $detected);
        $dockerfile = $rendered['dockerfile'];

        $this->assertSame(['ffmpeg', 'aria2', 'imagemagick', 'chromium', 'firefox'], $rendered['addons']);
        $this->assertStringNotContainsString('{{', $dockerfile);
        $this->assertStringContainsString('FROM node:24-alpine AS build', $dockerfile);
        $this->assertStringContainsString('FROM node:24-alpine AS runtime', $dockerfile);

        // Add-ons belong to the final runtime stage, not the build stage.
        $runtimeStage = substr($dockerfile, strpos($dockerfile, 'FROM node:24-alpine AS runtime'));
        $this->assertStringContainsString('RUN apk add --no-cache ffmpeg aria2 imagemagick chromium nss freetype harfbuzz ca-certificates font-dejavu firefox', $runtimeStage);
        $this->assertStringContainsString("'exec /usr/bin/chromium-browser --no-sandbox --disable-dev-shm-usage \"\$@\"'", $runtimeStage);
        $this->assertStringContainsString('/usr/local/bin/cloud-panel-chrome', $runtimeStage);
        $this->assertStringContainsString('/usr/local/bin/cloud-panel-chrome /usr/local/bin/chromium \\', $runtimeStage);
        $this->assertStringContainsString('/usr/local/bin/cloud-panel-chrome /usr/local/bin/google-chrome', $runtimeStage);
        $this->assertStringContainsString('ln -sf /usr/bin/firefox /usr/local/bin/cloud-panel-firefox', $runtimeStage);
        $this->assertStringContainsString('/usr/local/bin/cloud-panel-firefox /usr/local/bin/firefox-esr', $runtimeStage);
        $this->assertStringContainsString('ENV CHROME_BIN=/usr/local/bin/cloud-panel-chrome \\', $runtimeStage);
        $this->assertStringContainsString('PUPPETEER_EXECUTABLE_PATH=/usr/local/bin/cloud-panel-chrome', $runtimeStage);
        $this->assertStringContainsString('PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true', $runtimeStage);
        $this->assertStringContainsString('FIREFOX_BIN=/usr/local/bin/cloud-panel-firefox', $runtimeStage);
        $this->assertStringContainsString('MOZ_HEADLESS=1', $runtimeStage);

        $buildStage = substr($dockerfile, 0, strpos($dockerfile, 'FROM node:24-alpine AS runtime'));
        $this->assertStringNotContainsString('cloud-panel-chrome', $buildStage);
        $this->assertStringNotContainsString('ffmpeg', $buildStage);
    }

    public function test_python_web_app_dockerfile_installs_addons_on_debian_slim(): void
    {
        $workspace = $this->workspace('fastapi-browser', [
            'requirements.txt' => "fastapi==0.115.0\nuvicorn==0.30.0\n",
            'main.py' => "from fastapi import FastAPI\napp = FastAPI()\n@app.get('/')\ndef root():\n    return {'ok': True}\n",
        ]);
        $service = app(RuntimeService::class);
        $detected = $service->detect($workspace);

        $project = new Project([
            'name' => 'Browser API', 'slug' => 'browser-api', 'runtime' => 'fastapi',
            'runtime_version' => '3.13', 'port' => 8000, 'build_config' => [],
            'addons' => ['ffmpeg', 'chromium'],
        ]);
        $rendered = $service->render($project, 'fastapi', $workspace, $detected);
        $dockerfile = $rendered['dockerfile'];

        $this->assertStringContainsString('FROM python:3.13-slim', $dockerfile);
        $this->assertStringContainsString("RUN apt-get update \\\n    && apt-get install -y --no-install-recommends ffmpeg chromium fonts-liberation ca-certificates \\\n    && rm -rf /var/lib/apt/lists/*", $dockerfile);
        $this->assertStringContainsString("'exec /usr/bin/chromium --no-sandbox --disable-dev-shm-usage \"\$@\"'", $dockerfile);
        $this->assertStringContainsString('CHROME_BIN=/usr/local/bin/cloud-panel-chrome', $dockerfile);
        $this->assertStringNotContainsString('cloud-panel-firefox', $dockerfile);
        $this->assertStringNotContainsString('apk add --no-cache ffmpeg', $dockerfile);
    }

    public function test_laravel_and_go_runtimes_also_receive_addons_in_their_runtime_stage(): void
    {
        $service = app(RuntimeService::class);

        foreach ([['laravel', '8.5', 'FROM php:8.5-fpm-alpine'], ['go', '1.27', 'FROM alpine:3.20 AS runtime'], ['node', '24', 'FROM node:24-alpine AS runtime']] as [$runtime, $version, $finalFrom]) {
            $workspace = $this->workspace("addon-{$runtime}");
            $project = new Project([
                'name' => "Addon {$runtime}", 'slug' => "addon-{$runtime}", 'runtime' => $runtime,
                'runtime_version' => $version, 'port' => 8080, 'build_config' => [],
                'addons' => ['aria2', 'imagemagick'],
            ]);
            $rendered = $service->render($project, $runtime, $workspace, []);
            $dockerfile = $rendered['dockerfile'];
            $stage = substr($dockerfile, strpos($dockerfile, $finalFrom));

            $this->assertStringContainsString($finalFrom, $dockerfile);
            $this->assertStringContainsString('RUN apk add --no-cache aria2 imagemagick', $stage, "{$runtime} add-ons missing from runtime stage");
            $this->assertStringNotContainsString('cloud-panel-chrome', $dockerfile);
            $this->assertStringNotContainsString('cloud-panel-firefox', $dockerfile);
        }
    }

    public function test_addons_are_rejected_for_static_and_custom_runtimes_during_render(): void
    {
        $service = app(RuntimeService::class);

        foreach (['static', 'react', 'vue'] as $runtime) {
            $workspace = $this->workspace("unsupported-{$runtime}");
            $project = new Project([
                'name' => 'Unsupported', 'slug' => "unsupported-{$runtime}", 'runtime' => $runtime,
                'runtime_version' => null, 'port' => 8080, 'build_config' => [], 'addons' => ['ffmpeg'],
            ]);
            try {
                $service->render($project, $runtime, $workspace, []);
                $this->fail("Expected add-ons to be rejected for {$runtime}");
            } catch (OperationException $e) {
                $this->assertStringContainsString('Add-ons are not available', $e->getMessage());
            }
        }
    }

    public function test_custom_runtime_template_with_supported_base_runtime_receives_addons(): void
    {
        \App\Models\RuntimeTemplate::create([
            'slug' => 'custom-node',
            'name' => 'Custom Node',
            'category' => 'application',
            'description' => 'Custom Node runtime',
            'dockerfile' => "FROM node:24-alpine\nWORKDIR /app\nCOPY . .\nEXPOSE {{PORT}}\nCMD [\"node\",\"server.js\"]",
            'build_command' => null,
            'start_command' => 'node server.js',
            'default_port' => 3000,
            'health_path' => '/',
            'version_options' => ['24'],
            'default_version' => '24',
            'is_builtin' => false,
            'config' => ['base_runtime' => 'node'],
        ]);
        $workspace = $this->workspace('custom-node-app');
        $project = new Project([
            'name' => 'Custom Node', 'slug' => 'custom-node-app', 'runtime' => 'custom-node',
            'runtime_version' => '24', 'port' => 3000, 'build_config' => [], 'addons' => ['ffmpeg'],
        ]);

        $rendered = app(RuntimeService::class)->render($project, 'custom-node', $workspace, []);
        $this->assertStringContainsString("FROM node:24-alpine\n# Cloud Panel add-ons: FFmpeg\nRUN apk add --no-cache ffmpeg", $rendered['dockerfile']);

        $unknown = \App\Models\RuntimeTemplate::create([
            'slug' => 'scratch-app',
            'name' => 'Scratch App',
            'category' => 'custom',
            'dockerfile' => "FROM scratch\nCOPY app /app",
            'default_port' => 8080,
            'version_options' => [],
            'is_builtin' => false,
            'config' => ['base_runtime' => 'node'],
        ]);
        $scratchProject = new Project([
            'name' => 'Scratch', 'slug' => 'scratch-app', 'runtime' => $unknown->slug,
            'port' => 8080, 'build_config' => [], 'addons' => ['ffmpeg'],
        ]);
        $this->expectException(OperationException::class);
        $this->expectExceptionMessage('custom base image [scratch]');
        app(RuntimeService::class)->render($scratchProject, 'scratch-app', $workspace, []);
    }

    public function test_addon_service_normalizes_unknown_and_duplicate_ids(): void
    {
        $this->assertSame(['ffmpeg', 'chromium'], AddonService::normalize(['chromium', 'bogus', 'ffmpeg', 'chromium', 42]));
        $this->assertSame(['FFmpeg', 'Firefox (headless)'], AddonService::labels(['firefox', 'ffmpeg']));
    }
}
