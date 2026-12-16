<?php

namespace Tests\Feature;

use App\Jobs\ProvisionGameServerJob;
use App\Models\GameServer;
use App\Models\GameTemplate;
use App\Models\Node;
use App\Models\User;
use App\Services\GameServerService;
use Database\Seeders\GameTemplateSeeder;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Http\Client\Request;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Queue;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;

class GameServerPortConflictTest extends TestCase
{
    use RefreshDatabase;

    private function node(): Node
    {
        return Node::create([
            'name' => 'mc-node',
            'hostname' => 'mc-node',
            'agent_url' => 'http://127.0.0.1:9090',
            'agent_token' => str_repeat('m', 48),
            'status' => 'online',
            'roles' => ['game', 'general'],
            'labels' => ['public_ip' => '203.0.113.40'],
            'last_heartbeat_at' => now(),
        ]);
    }

    private function legacyContainer(int $primary = 25565, int $rcon = 25575): array
    {
        return [
            'id' => 'legacy-id',
            'name' => 'legacy-mc',
            'names' => ['legacy-mc'],
            'image' => 'itzg/minecraft-server:java21',
            'state' => 'running',
            'ports' => [
                ['container' => $primary, 'host' => $primary, 'protocol' => 'tcp'],
                ['container' => $rcon, 'host' => $rcon, 'protocol' => 'tcp'],
            ],
        ];
    }

    public function test_creation_skips_ports_already_published_by_containers_on_the_node(): void
    {
        Queue::fake();
        $this->seed(GameTemplateSeeder::class);
        Sanctum::actingAs(User::factory()->create(['is_admin' => true]));
        $node = $this->node();
        $template = GameTemplate::where('slug', 'minecraft-java')->firstOrFail();

        Http::fake(function (Request $request) {
            if ($request->method() === 'GET' && str_contains($request->url(), '/v1/containers')) {
                return Http::response(['data' => [$this->legacyContainer()]]);
            }

            return Http::response(['data' => []]);
        });

        $response = $this->postJson('/api/game-servers', [
            'name' => 'New World',
            'node_id' => $node->id,
            'game_template_id' => $template->id,
            'port' => 25565,
        ])->assertStatus(202);

        $hostPort = $response->json('data.host_port');
        $rconPort = $response->json('data.additional_ports.0.host_port');
        $sftpPort = $response->json('data.sftp_port');

        $this->assertNotSame(25565, $hostPort);
        $this->assertNotSame(25565, $rconPort);
        $this->assertNotSame(25575, $rconPort);
        $this->assertNotContains($sftpPort, [25565, 25575]);
        $this->assertCount(3, array_unique([$hostPort, $rconPort, $sftpPort]));
        Queue::assertPushed(ProvisionGameServerJob::class);

        $conflict = $this->postJson('/api/game-servers', [
            'name' => 'Explicit conflict',
            'node_id' => $node->id,
            'game_template_id' => $template->id,
            'port' => 25565,
            'host_port' => 25565,
        ])->assertStatus(422)->assertJsonValidationErrors('host_port');
        $this->assertStringContainsString('legacy-mc', (string) $conflict->json('errors.host_port.0'));
    }

    public function test_provision_moves_ports_away_from_running_containers_before_starting(): void
    {
        $this->seed(GameTemplateSeeder::class);
        $node = $this->node();
        $template = GameTemplate::where('slug', 'minecraft-java')->firstOrFail();
        $server = $this->makeServer($node, $template);

        $runs = [];
        Http::fake(function (Request $request) use (&$runs) {
            $url = $request->url();
            if ($request->method() === 'GET' && str_contains($url, '/v1/containers?')) {
                return Http::response(['data' => [$this->legacyContainer()]]);
            }
            if ($request->method() === 'DELETE') {
                return Http::response(['data' => ['removed' => true]]);
            }
            if ($request->method() === 'POST' && str_ends_with($url, '/v1/containers/run')) {
                $runs[] = $request->data();

                return Http::response(['data' => ['name' => 'cp-game-test', 'state' => 'running', 'running' => true]], 201);
            }
            if (str_ends_with($url, '/status')) {
                return Http::response(['data' => $this->runningStatus()]);
            }

            return Http::response(['data' => []]);
        });

        app(GameServerService::class)->provision($server);

        $server->refresh();
        $this->assertSame('running', $server->status);
        $this->assertNotSame(25565, $server->host_port);
        $this->assertNotSame(25575, $server->additional_ports[0]['host_port']);
        $this->assertCount(1, $runs);

        $published = array_column($runs[0]['ports'], 'host');
        $this->assertContains($server->host_port, $published);
        $this->assertContains($server->additional_ports[0]['host_port'], $published);
        $this->assertNotContains(25565, $published);
        $this->assertNotContains(25575, $published);
    }

    public function test_provision_retries_with_a_new_port_when_docker_reports_port_is_already_allocated(): void
    {
        $this->seed(GameTemplateSeeder::class);
        $node = $this->node();
        $template = GameTemplate::where('slug', 'minecraft-java')->firstOrFail();
        $server = $this->makeServer($node, $template);

        $runs = [];
        Http::fake(function (Request $request) use (&$runs) {
            $url = $request->url();
            if ($request->method() === 'GET' && str_contains($url, '/v1/containers?')) {
                // The conflicting listener is invisible to the container list (for example a host process).
                return Http::response(['data' => []]);
            }
            if ($request->method() === 'DELETE') {
                return Http::response(['data' => ['removed' => true]]);
            }
            if ($request->method() === 'POST' && str_ends_with($url, '/v1/containers/run')) {
                $runs[] = $request->data();
                if (count($runs) === 1) {
                    return Http::response([
                        'message' => 'Failed to start container cp-game-test: Bind for 0.0.0.0:25565 failed: port is already allocated',
                        'code' => 'port_conflict',
                    ], 409);
                }

                return Http::response(['data' => ['name' => 'cp-game-test', 'state' => 'running', 'running' => true]], 201);
            }
            if (str_ends_with($url, '/status')) {
                return Http::response(['data' => $this->runningStatus()]);
            }

            return Http::response(['data' => []]);
        });

        app(GameServerService::class)->provision($server);

        $server->refresh();
        $this->assertSame('running', $server->status);
        $this->assertCount(2, $runs);
        $firstPorts = array_column($runs[0]['ports'], 'host');
        $secondPorts = array_column($runs[1]['ports'], 'host');
        $this->assertContains(25565, $firstPorts);
        $this->assertNotContains(25565, $secondPorts);
        $this->assertSame($secondPorts[0], $server->host_port);
        $this->assertNotSame(25565, $server->host_port);
    }

    public function test_provision_keeps_default_ports_when_they_are_free(): void
    {
        $this->seed(GameTemplateSeeder::class);
        $node = $this->node();
        $template = GameTemplate::where('slug', 'minecraft-java')->firstOrFail();
        $server = $this->makeServer($node, $template);

        $runs = [];
        Http::fake(function (Request $request) use (&$runs) {
            $url = $request->url();
            if ($request->method() === 'GET' && str_contains($url, '/v1/containers?')) {
                return Http::response(['data' => []]);
            }
            if ($request->method() === 'DELETE') {
                return Http::response(['data' => ['removed' => true]]);
            }
            if ($request->method() === 'POST' && str_ends_with($url, '/v1/containers/run')) {
                $runs[] = $request->data();

                return Http::response(['data' => ['name' => 'cp-game-test', 'state' => 'running', 'running' => true]], 201);
            }
            if (str_ends_with($url, '/status')) {
                return Http::response(['data' => $this->runningStatus()]);
            }

            return Http::response(['data' => []]);
        });

        app(GameServerService::class)->provision($server);

        $server->refresh();
        $this->assertSame(25565, $server->host_port);
        $this->assertSame(25575, $server->additional_ports[0]['host_port']);
        $this->assertCount(1, $runs);
        $this->assertContains(25565, array_column($runs[0]['ports'], 'host'));
    }

    private function makeServer(Node $node, GameTemplate $template): GameServer
    {
        return GameServer::create([
            'name' => 'Minecraft Java server',
            'node_id' => $node->id,
            'game_template_id' => $template->id,
            'container_name' => 'cp-game-test',
            'volume_name' => 'cp-game-test-data',
            'image' => 'itzg/minecraft-server:java25',
            'version' => 'LATEST',
            'status' => 'installing',
            'install_status' => 'pending',
            'cpu_limit' => 2,
            'memory_limit_mb' => 2048,
            'disk_limit_mb' => 10240,
            'port' => 25565,
            'host_port' => 25565,
            'additional_ports' => [['port' => 25575, 'protocol' => 'tcp', 'purpose' => 'RCON', 'host_port' => 25575]],
            'working_dir' => '/data',
            'variables' => ['EULA' => 'TRUE'],
        ]);
    }

    private function runningStatus(): array
    {
        return [
            'name' => 'cp-game-test',
            'state' => 'running',
            'running' => true,
            'status' => 'running',
            'health' => null,
            'restartCount' => 0,
            'exitCode' => 0,
            'startedAt' => now()->subSeconds(10)->toIso8601String(),
        ];
    }
}
