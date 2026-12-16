<?php

namespace Tests\Feature;

use App\Models\Node;
use App\Models\Project;
use App\Models\RuntimeTemplate;
use App\Models\User;
use App\Services\DeploymentService;
use App\Services\RuntimeService;
use Database\Seeders\RuntimeTemplateSeeder;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;

class BotRuntimeTest extends TestCase
{
    use RefreshDatabase;

    private string $tmp;

    protected function setUp(): void
    {
        parent::setUp();
        $this->seed(RuntimeTemplateSeeder::class);
        $this->tmp = sys_get_temp_dir().DIRECTORY_SEPARATOR.'cp-bot-'.bin2hex(random_bytes(5));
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

    private function workspace(string $name, array $files): string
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

    public function test_bot_presets_are_builtin_process_only_language_templates(): void
    {
        $expected = [
            'telegram_bot_node' => ['base' => 'node', 'port' => 3000],
            'discord_bot_node' => ['base' => 'node', 'port' => 3000],
            'telegram_bot_python' => ['base' => 'python', 'port' => 8000],
            'discord_bot_python' => ['base' => 'python', 'port' => 8000],
        ];

        foreach ($expected as $slug => $info) {
            $template = RuntimeTemplate::where('slug', $slug)->firstOrFail();
            $this->assertTrue($template->is_builtin);
            $this->assertSame('bot', $template->category);
            $this->assertSame('', $template->health_path);
            $this->assertSame($info['port'], $template->default_port);
            $this->assertSame($info['base'], $template->config['base_runtime'] ?? null);
            $this->assertTrue($template->config['process_only'] ?? false);
            $this->assertSame($info['base'], RuntimeService::baseRuntime($slug));
            $this->assertTrue(RuntimeService::isBotRuntime($slug));
            $this->assertContains($slug, RuntimeService::availableRuntimes());
        }

        $this->assertFalse(RuntimeService::isBotRuntime('node'));
        $this->assertFalse(RuntimeService::isBotRuntime('python'));
        $this->assertSame('node', RuntimeService::baseRuntime('node'));
    }

    public function test_node_discord_bot_renders_node_dockerfile_and_resolves_bot_entrypoint(): void
    {
        $workspace = $this->workspace('discord-node', [
            'package.json' => json_encode([
                'name' => 'discord-bot',
                'main' => 'bot.js',
                'dependencies' => ['discord.js' => '^14.0.0'],
            ]),
            'package-lock.json' => '{}',
            'bot.js' => "const { Client } = require('discord.js');\n",
        ]);

        $service = app(RuntimeService::class);
        $detected = $service->detect($workspace);
        $this->assertSame('node', $detected['runtime']);
        $this->assertTrue($detected['is_worker']);
        $this->assertSame('node bot.js', $detected['start_command']);

        $project = new Project([
            'name' => 'Discord Bot', 'slug' => 'discord-bot', 'runtime' => 'discord_bot_node',
            'runtime_version' => '24', 'port' => 3000, 'build_config' => [],
        ]);
        $rendered = $service->render($project, 'discord_bot_node', $workspace, $detected);
        $this->assertStringContainsString('FROM node:24-alpine AS build', $rendered['dockerfile']);
        $this->assertStringContainsString('npm ci', $rendered['dockerfile']);
        $this->assertStringNotContainsString('{{', $rendered['dockerfile']);
        $this->assertSame('node bot.js', $service->resolveStartCommand($project, 'discord_bot_node', $detected));
    }

    public function test_python_telegram_bot_renders_python_dockerfile_and_resolves_bot_entrypoint(): void
    {
        $workspace = $this->workspace('telegram-python', [
            'requirements.txt' => "aiogram==3.13.0\n",
            'bot.py' => "import asyncio\nfrom aiogram import Bot, Dispatcher\n",
        ]);

        $service = app(RuntimeService::class);
        $detected = $service->detect($workspace);
        $this->assertSame('python', $detected['runtime']);
        $this->assertTrue($detected['is_worker']);
        $this->assertSame('python bot.py', $detected['start_command']);

        $project = new Project([
            'name' => 'Telegram Bot', 'slug' => 'telegram-bot', 'runtime' => 'telegram_bot_python',
            'runtime_version' => '3.13', 'port' => 8000, 'build_config' => [],
        ]);
        $rendered = $service->render($project, 'telegram_bot_python', $workspace, $detected);
        $this->assertStringContainsString('FROM python:3.13-slim', $rendered['dockerfile']);
        $this->assertStringContainsString('COPY requirements.txt ./', $rendered['dockerfile']);
        $this->assertStringContainsString('pip install --no-cache-dir -r requirements.txt', $rendered['dockerfile']);
        $this->assertStringNotContainsString('gunicorn', $rendered['dockerfile']);
        $this->assertStringNotContainsString('{{', $rendered['dockerfile']);
        $this->assertSame('python bot.py', $service->resolveStartCommand($project, 'telegram_bot_python', $detected));
    }

    public function test_bot_presets_fall_back_to_template_start_command_without_detection(): void
    {
        $service = app(RuntimeService::class);
        $nodeProject = new Project(['name' => 'Node Bot', 'slug' => 'node-bot-fallback', 'runtime' => 'telegram_bot_node', 'port' => 3000, 'build_config' => []]);
        $pythonProject = new Project(['name' => 'Py Bot', 'slug' => 'py-bot-fallback', 'runtime' => 'discord_bot_python', 'port' => 8000, 'build_config' => []]);

        $this->assertSame('node bot.js', $service->resolveStartCommand($nodeProject, 'telegram_bot_node', []));
        $this->assertSame('python bot.py', $service->resolveStartCommand($pythonProject, 'discord_bot_python', []));
    }

    public function test_bot_template_health_path_is_used_when_project_omits_it(): void
    {
        Sanctum::actingAs(User::factory()->create(['email' => 'admin@example.com', 'is_admin' => true]));
        $node = Node::create([
            'name' => 'bot-node',
            'agent_url' => 'http://127.0.0.1:9090',
            'agent_token' => str_repeat('b', 48),
            'status' => 'online',
            'roles' => ['web', 'general'],
            'labels' => [],
            'last_heartbeat_at' => now(),
        ]);

        $response = $this->postJson('/api/projects', [
            'name' => 'My Telegram Bot',
            'type' => 'application',
            'runtime' => 'telegram_bot_python',
            'runtime_version' => '3.13',
            'deployment_method' => 'zip',
            'port' => 8000,
            'cpu_limit' => 0.5,
            'memory_limit_mb' => 256,
            'storage_limit_mb' => 512,
            'node_id' => $node->id,
            'environment_variables' => [
                ['key' => 'BOT_TOKEN', 'value' => '123456:test-token', 'is_secret' => true, 'build_time' => false],
            ],
        ]);

        $response->assertCreated()
            ->assertJsonPath('data.runtime', 'telegram_bot_python')
            ->assertJsonPath('data.health_path', null);

        $project = Project::where('slug', 'my-telegram-bot')->firstOrFail();
        $this->assertNull($project->health_path);
        $this->assertSame('telegram_bot_python', $project->runtime);
    }

    public function test_bot_runtime_environment_includes_language_defaults_and_token(): void
    {
        $node = Node::create([
            'name' => 'env-node',
            'agent_url' => 'http://127.0.0.1:9090',
            'agent_token' => str_repeat('c', 48),
            'status' => 'online',
            'roles' => ['web', 'general'],
            'labels' => [],
            'last_heartbeat_at' => now(),
        ]);

        $pyProject = Project::create([
            'name' => 'Py Telegram Bot', 'slug' => 'py-telegram-bot', 'type' => 'application',
            'runtime' => 'telegram_bot_python', 'deployment_method' => 'zip', 'port' => 8000,
            'cpu_limit' => 1, 'memory_limit_mb' => 512, 'storage_limit_mb' => 1024,
            'status' => 'draft', 'desired_state' => 'stopped', 'node_id' => $node->id,
        ]);
        $pyProject->environmentVariables()->create(['key' => 'BOT_TOKEN', 'value' => '123:abc', 'is_secret' => true]);
        $pyProject->load(['environmentVariables', 'domains', 'node']);

        $pyEnv = app(DeploymentService::class)->buildEnv($pyProject, 'telegram_bot_python');
        $this->assertSame('1', $pyEnv['PYTHONUNBUFFERED']);
        $this->assertSame('123:abc', $pyEnv['BOT_TOKEN']);

        $nodeProject = Project::create([
            'name' => 'Node Discord Bot', 'slug' => 'node-discord-bot', 'type' => 'application',
            'runtime' => 'discord_bot_node', 'deployment_method' => 'zip', 'port' => 3000,
            'cpu_limit' => 1, 'memory_limit_mb' => 512, 'storage_limit_mb' => 1024,
            'status' => 'draft', 'desired_state' => 'stopped', 'node_id' => $node->id,
        ]);
        $nodeProject->environmentVariables()->create(['key' => 'DISCORD_TOKEN', 'value' => 'discord-secret', 'is_secret' => true]);
        $nodeProject->load(['environmentVariables', 'domains', 'node']);

        $nodeEnv = app(DeploymentService::class)->buildEnv($nodeProject, 'discord_bot_node');
        $this->assertSame('production', $nodeEnv['NODE_ENV']);
        $this->assertSame('discord-secret', $nodeEnv['DISCORD_TOKEN']);
    }

    public function test_failure_hints_recognize_telegram_and_discord_token_errors(): void
    {
        $reflection = new \ReflectionMethod(app(DeploymentService::class), 'failureHint');
        $reflection->setAccessible(true);

        $telegram = $reflection->invoke(app(DeploymentService::class), "telegram.error.InvalidToken: Invalid token");
        $this->assertStringContainsString('Telegram rejected the bot token', (string) $telegram);

        $discord = $reflection->invoke(app(DeploymentService::class), "discord.errors.LoginFailure: Improper token has been passed.");
        $this->assertStringContainsString('Discord rejected the bot token', (string) $discord);

        $this->assertNull($reflection->invoke(app(DeploymentService::class), 'Bot started successfully'));
    }

    public function test_migration_adds_missing_bot_templates_without_touching_existing_rows(): void
    {
        $slugs = array_keys(RuntimeService::BOT_RUNTIMES);
        DB::table('runtime_templates')->whereIn('slug', $slugs)->delete();

        $migration = require database_path('migrations/2026_12_15_000010_add_bot_runtime_templates.php');
        $migration->up();

        foreach ($slugs as $slug) {
            $template = RuntimeTemplate::where('slug', $slug)->first();
            $this->assertNotNull($template, "Migration did not restore {$slug}");
            $this->assertTrue($template->is_builtin);
            $this->assertSame('bot', $template->category);
        }
    }
}
