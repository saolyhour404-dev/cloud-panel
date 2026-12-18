<?php

namespace Tests\Feature;

use App\Models\GameServer;
use App\Models\GameTemplate;
use App\Models\Node;
use App\Models\User;
use App\Services\GameServerService;
use Database\Seeders\GameTemplateSeeder;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\Http;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;

class GameServerStatusTest extends TestCase
{
    use RefreshDatabase;

    private function node(): Node
    {
        return Node::create([
            'name' => 'game-node',
            'hostname' => 'game-node',
            'agent_url' => 'http://127.0.0.1:9090',
            'agent_token' => str_repeat('g', 48),
            'status' => 'online',
            'roles' => ['game', 'general'],
            'labels' => ['public_ip' => '203.0.113.30'],
            'last_heartbeat_at' => now(),
        ]);
    }

    private function fakeAgent(): void
    {
        Http::fake(function ($request) {
            $url = $request->url();
            if (str_contains($url, '/health')) {
                return Http::response(['data' => ['status' => 'ok', 'version' => '1.0.0']]);
            }
            if (str_contains($url, '/metrics')) {
                return Http::response(['data' => [
                    'cpu_percent' => 5, 'memory_used_mb' => 100, 'memory_total_mb' => 1024,
                    'disk_used_gb' => 1, 'disk_total_gb' => 10, 'network_rx_bytes' => 0, 'network_tx_bytes' => 0,
                    'load_average' => [0, 0, 0], 'uptime_seconds' => 100, 'hostname' => 'game-node',
                    'containers_running' => 1, 'containers_total' => 1, 'docker_connected' => true,
                ]]);
            }
            if (str_contains($url, '/status')) {
                return Http::response(['data' => [
                    'name' => 'cp-game-test', 'state' => 'running', 'running' => true, 'status' => 'running',
                    'health' => null, 'restartCount' => 0, 'exitCode' => 0,
                    'startedAt' => now()->subMinute()->toIso8601String(),
                ]]);
            }
            if (str_contains($url, '/stats')) {
                return Http::response(['data' => ['cpu_percent' => 1.5, 'memory_usage_mb' => 250]]);
            }
            if (str_contains($url, '/exec')) {
                return Http::response(['data' => ['stdout' => 'There are 0 of a max of 20 players online', 'stderr' => '', 'exit_code' => 0]]);
            }
            if (str_contains($url, '/v1/containers')) {
                return Http::response(['data' => []]);
            }

            return Http::response(['data' => []]);
        });
    }

    public function test_scheduler_refreshes_servers_that_were_marked_starting(): void
    {
        $this->seed(GameTemplateSeeder::class);
        $this->fakeAgent();
        $node = $this->node();
        $template = GameTemplate::where('slug', 'minecraft-java')->firstOrFail();

        $server = GameServer::create([
            'name' => 'Minecraft Java server',
            'node_id' => $node->id,
            'game_template_id' => $template->id,
            'container_name' => 'cp-game-test',
            'volume_name' => 'cp-game-test-data',
            'image' => 'itzg/minecraft-server:java25',
            'version' => 'LATEST',
            'status' => 'starting',
            'install_status' => 'installed',
            'port' => 25565,
            'host_port' => 25565,
            'variables' => ['EULA' => 'TRUE', 'ENABLE_RCON' => 'FALSE'],
        ]);

        Artisan::call('cloud:poll');

        $server->refresh();
        $this->assertSame('running', $server->status);
        $this->assertNull($server->last_error);
    }

    public function test_refresh_status_turns_starting_into_running_when_container_is_up(): void
    {
        $this->seed(GameTemplateSeeder::class);
        $this->fakeAgent();
        $node = $this->node();
        $template = GameTemplate::where('slug', 'minecraft-java')->firstOrFail();

        $server = GameServer::create([
            'name' => 'MC', 'node_id' => $node->id, 'game_template_id' => $template->id,
            'container_name' => 'cp-game-test', 'image' => 'itzg/minecraft-server:java25', 'version' => 'LATEST',
            'status' => 'starting', 'install_status' => 'installed', 'port' => 25565, 'host_port' => 25565,
            'variables' => ['ENABLE_RCON' => 'FALSE'],
        ]);

        app(GameServerService::class)->refreshStatus($server);
        $this->assertSame('running', $server->fresh()->status);
    }

    public function test_user_can_reinstall_a_starting_server(): void
    {
        $this->seed(GameTemplateSeeder::class);
        Sanctum::actingAs(User::factory()->create(['is_admin' => true]));
        $node = $this->node();
        $template = GameTemplate::where('slug', 'minecraft-java')->firstOrFail();
        $server = GameServer::create([
            'name' => 'Stuck MC', 'node_id' => $node->id, 'game_template_id' => $template->id,
            'container_name' => 'cp-game-test', 'image' => 'itzg/minecraft-server:java21', 'version' => 'LATEST',
            'status' => 'starting', 'install_status' => 'installed', 'port' => 25565, 'host_port' => 25565,
        ]);

        \Illuminate\Support\Facades\Queue::fake();
        $this->postJson("/api/game-servers/{$server->id}/reinstall", ['wipe' => false])
            ->assertStatus(202)
            ->assertJsonPath('data.status', 'installing');
        \Illuminate\Support\Facades\Queue::assertPushed(\App\Jobs\ProvisionGameServerJob::class);
    }

    public function test_refresh_status_preserves_install_failure_error_when_container_is_missing(): void
    {
        $this->seed(GameTemplateSeeder::class);
        Http::fake([
            '*/status*' => Http::response(['message' => 'Container not found'], 404),
        ]);
        $node = $this->node();
        $template = GameTemplate::where('slug', 'minecraft-java')->firstOrFail();

        $server = GameServer::create([
            'name' => 'Failed MC', 'node_id' => $node->id, 'game_template_id' => $template->id,
            'container_name' => 'cp-game-failed', 'image' => 'itzg/minecraft-server:java25', 'version' => 'LATEST',
            'status' => 'error', 'install_status' => 'failed',
            'last_error' => 'Game server container exited during install (exit code 1): EULA not accepted',
            'port' => 25565, 'host_port' => 25565,
        ]);

        app(GameServerService::class)->refreshStatus($server);

        $server->refresh();
        $this->assertSame('error', $server->status);
        $this->assertSame('Game server container exited during install (exit code 1): EULA not accepted', $server->last_error);
    }

    public function test_refresh_status_marks_installed_server_container_missing_on_404(): void
    {
        $this->seed(GameTemplateSeeder::class);
        Http::fake([
            '*/status*' => Http::response(['message' => 'Container not found'], 404),
        ]);
        $node = $this->node();
        $template = GameTemplate::where('slug', 'minecraft-java')->firstOrFail();

        $server = GameServer::create([
            'name' => 'Missing MC', 'node_id' => $node->id, 'game_template_id' => $template->id,
            'container_name' => 'cp-game-missing', 'image' => 'itzg/minecraft-server:java25', 'version' => 'LATEST',
            'status' => 'running', 'install_status' => 'installed',
            'port' => 25565, 'host_port' => 25565,
        ]);

        app(GameServerService::class)->refreshStatus($server);

        $server->refresh();
        $this->assertSame('error', $server->status);
        $this->assertSame('Container missing; run reinstall.', $server->last_error);
    }
}
