<?php

namespace Tests\Feature;

use App\Exceptions\OperationException;
use App\Models\Node;
use App\Models\Project;
use App\Models\ProjectDeployment;
use App\Services\Agent\AgentClient;
use App\Services\DeploymentService;
use Database\Seeders\RuntimeTemplateSeeder;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Http;
use Tests\TestCase;

class WorkerDeploymentTest extends TestCase
{
    use RefreshDatabase;

    protected function setUp(): void
    {
        parent::setUp();
        $this->seed(RuntimeTemplateSeeder::class);
    }

    private function node(): Node
    {
        return Node::firstOrCreate(['name' => 'worker-node'], [
            'agent_url' => 'http://agent.test',
            'agent_token' => str_repeat('w', 48),
            'status' => 'online',
            'roles' => ['web', 'general'],
            'labels' => [],
            'hostname' => 'worker-node',
            'last_heartbeat_at' => now(),
        ]);
    }

    private function project(array $overrides = []): Project
    {
        return Project::create(array_merge([
            'name' => 'Telegram Bot',
            'slug' => 'telegram-bot',
            'type' => 'application',
            'runtime' => 'python',
            'deployment_method' => 'zip',
            'port' => 8000,
            'host_port' => 18090,
            'health_path' => '/',
            'health_check_grace_seconds' => 30,
            'cpu_limit' => 1,
            'memory_limit_mb' => 512,
            'storage_limit_mb' => 1024,
            'status' => 'deploying',
            'desired_state' => 'running',
            'node_id' => $this->node()->id,
        ], $overrides));
    }

    private function invoke(string $method, array $arguments): mixed
    {
        $reflection = new \ReflectionMethod(app(DeploymentService::class), $method);
        $reflection->setAccessible(true);

        return $reflection->invokeArgs(app(DeploymentService::class), $arguments);
    }

    public function test_detected_worker_with_default_health_path_uses_process_check(): void
    {
        $this->assertSame(['', true, true], $this->invoke('resolveHealthCheck', ['/', ['is_worker' => true]]));
        $this->assertSame(['/', false, false], $this->invoke('resolveHealthCheck', ['/', ['is_worker' => false]]));
        $this->assertSame(['/healthz', false, true], $this->invoke('resolveHealthCheck', ['/healthz', ['is_worker' => true]]));
        $this->assertSame(['', true, false], $this->invoke('resolveHealthCheck', ['', []]));
    }

    public function test_worker_container_spec_omits_docker_http_healthcheck(): void
    {
        $node = $this->node();
        $project = $this->project(['node_id' => $node->id]);
        $project->load(['environmentVariables', 'domains', 'node']);
        $deployment = ProjectDeployment::create(['project_id' => $project->id, 'number' => 1, 'status' => 'queued']);

        $workerSpec = $this->invoke('containerSpec', [$project, $node, $deployment, 'python', 'cp/telegram-bot:1', 'python bot.py', ['is_worker' => true], null, true]);
        $this->assertNull($workerSpec['healthcheck']);

        $webSpec = $this->invoke('containerSpec', [$project, $node, $deployment, 'python', 'cp/telegram-bot:1', 'python bot.py', ['is_worker' => false], null, false]);
        $this->assertNotNull($webSpec['healthcheck']);
        $this->assertStringContainsString('http://127.0.0.1:8000/', $webSpec['healthcheck']['test'][1]);
    }

    public function test_worker_process_health_passes_when_container_stays_running(): void
    {
        $node = $this->node();
        $deployment = ProjectDeployment::create(['project_id' => $this->project(['node_id' => $node->id])->id, 'number' => 1, 'status' => 'healthcheck']);
        Http::fake([
            'http://agent.test/v1/containers/cp-worker/status' => Http::response(['data' => [
                'state' => 'running', 'running' => true, 'health' => null, 'restartCount' => 0, 'exitCode' => 0,
            ]]),
        ]);
        $lines = [];
        $this->invoke('waitForHealthy', [
            AgentClient::for($node), 'cp-worker', '', 10,
            function (string $line) use (&$lines): void { $lines[] = $line; },
            $deployment,
        ]);

        $this->assertStringContainsString('process health check passed', implode("\n", $lines));
    }

    public function test_crash_looping_worker_fails_with_logs_and_telegram_token_hint(): void
    {
        $node = $this->node();
        $deployment = ProjectDeployment::create(['project_id' => $this->project(['node_id' => $node->id])->id, 'number' => 1, 'status' => 'healthcheck']);
        Http::fake([
            'http://agent.test/v1/containers/cp-worker/status' => Http::response(['data' => [
                'state' => 'restarting', 'running' => false, 'health' => null, 'restartCount' => 1, 'exitCode' => 1,
            ]]),
            'http://agent.test/v1/containers/cp-worker/logs*' => Http::response(['data' => [
                'logs' => "Opening SQLite database...\nTraceback (most recent call last):\n  File \"/app/bot.py\", line 3185, in main\naiogram.exceptions.TelegramUnauthorizedError: Telegram server says - Unauthorized\n",
            ]]),
        ]);
        $lines = [];
        try {
            $this->invoke('waitForHealthy', [
                AgentClient::for($node), 'cp-worker', '', 10,
                function (string $line) use (&$lines): void { $lines[] = $line; },
                $deployment,
            ]);
            $this->fail('Expected the crash-looping worker to fail the deployment.');
        } catch (OperationException $e) {
            $this->assertStringContainsString('restarting instead of staying up', $e->getMessage());
            $this->assertStringContainsString('Telegram rejected the bot token', $e->getMessage());
        }

        $log = implode("\n", $lines);
        $this->assertStringContainsString('TelegramUnauthorizedError', $log);
        $this->assertStringContainsString('BOT_TOKEN', $log);
    }

    public function test_bot_project_keeps_environment_variables_for_runtime_injection(): void
    {
        $project = $this->project(['node_id' => $this->node()->id, 'runtime' => 'python']);
        $project->environmentVariables()->create(['key' => 'BOT_TOKEN', 'value' => '123456:valid-format-token', 'is_secret' => true]);
        $project->load(['environmentVariables', 'domains', 'node']);

        $env = app(DeploymentService::class)->buildEnv($project, 'python');
        $this->assertSame('123456:valid-format-token', $env['BOT_TOKEN']);
    }
}
