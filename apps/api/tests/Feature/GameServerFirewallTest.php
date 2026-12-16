<?php

namespace Tests\Feature;

use App\Models\GameServer;
use App\Models\GameTemplate;
use App\Models\Node;
use App\Services\GameServerService;
use Database\Seeders\GameTemplateSeeder;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Http\Client\Request;
use Illuminate\Support\Facades\Http;
use Tests\TestCase;

class GameServerFirewallTest extends TestCase
{
    use RefreshDatabase;

    private function node(): Node
    {
        return Node::create([
            'name' => 'fw-node',
            'hostname' => 'fw-node',
            'agent_url' => 'http://127.0.0.1:9090',
            'agent_token' => str_repeat('f', 48),
            'status' => 'online',
            'roles' => ['game', 'general'],
            'labels' => ['public_ip' => '203.0.113.50'],
            'last_heartbeat_at' => now(),
        ]);
    }

    private function fakeAgent(array $options = []): object
    {
        $state = new \stdClass();
        $state->containers = $options['containers'] ?? [];
        $state->conflictOnce = (bool) ($options['conflict_once'] ?? false);
        $state->firewallFails = (bool) ($options['firewall_fails'] ?? false);
        $state->runs = [];
        $state->firewall = [];

        Http::fake(function (Request $request) use ($state) {
            $url = $request->url();
            if ($request->method() === 'GET' && str_contains($url, '/v1/containers?')) {
                return Http::response(['data' => $state->containers]);
            }
            if ($request->method() === 'DELETE') {
                return Http::response(['data' => ['removed' => true]]);
            }
            if ($request->method() === 'POST' && str_ends_with($url, '/v1/containers/run')) {
                $payload = $request->data();
                $state->runs[] = $payload;
                if ($state->conflictOnce && str_starts_with((string) ($payload['name'] ?? ''), 'cp-game-')) {
                    $state->conflictOnce = false;

                    return Http::response([
                        'message' => 'Failed to start container '.$payload['name'].': Bind for 0.0.0.0:25565 failed: port is already allocated',
                        'code' => 'port_conflict',
                    ], 409);
                }

                return Http::response(['data' => ['name' => $payload['name'] ?? '', 'state' => 'running', 'running' => true]], 201);
            }
            if ($request->method() === 'POST' && (str_ends_with($url, '/v1/firewall/allow') || str_ends_with($url, '/v1/firewall/revoke'))) {
                $action = str_ends_with($url, '/v1/firewall/allow') ? 'allow' : 'revoke';
                $payload = $request->data();
                $state->firewall[] = [$action, $payload['ports'] ?? []];
                if ($action === 'allow' && $state->firewallFails) {
                    return Http::response(['message' => 'Failed to open firewall port(s) via ufw', 'code' => 'docker_error'], 500);
                }

                return Http::response(['data' => ['managed' => true, 'backend' => 'ufw', 'action' => $action]]);
            }
            if (str_ends_with($url, '/status')) {
                return Http::response(['data' => [
                    'name' => 'cp-game-test', 'state' => 'running', 'running' => true, 'status' => 'running',
                    'health' => null, 'restartCount' => 0, 'exitCode' => 0,
                    'startedAt' => now()->subSeconds(10)->toIso8601String(),
                ]]);
            }

            return Http::response(['data' => []]);
        });

        return $state;
    }

    public function test_provision_opens_primary_additional_and_sftp_ports_in_the_host_firewall(): void
    {
        $this->seed(GameTemplateSeeder::class);
        $node = $this->node();
        $template = GameTemplate::where('slug', 'minecraft-java')->firstOrFail();
        $server = $this->makeServer($node, $template, [
            'sftp_username' => 'mcuser',
            'sftp_password' => 'secret-password',
            'sftp_port' => 2022,
            'sftp_container_name' => 'cp-sftp-test',
        ]);
        $state = $this->fakeAgent();

        app(GameServerService::class)->provision($server);

        $this->assertSame('running', $server->fresh()->status);
        $this->assertSame([[
            'allow',
            [
                ['port' => 25565, 'protocol' => 'tcp'],
                ['port' => 25575, 'protocol' => 'tcp'],
                ['port' => 2022, 'protocol' => 'tcp'],
            ],
        ]], $state->firewall);
    }

    public function test_provision_opens_udp_ports_for_udp_only_templates(): void
    {
        $this->seed(GameTemplateSeeder::class);
        $node = $this->node();
        $template = GameTemplate::where('slug', 'minecraft-bedrock')->firstOrFail();
        $server = $this->makeServer($node, $template, [
            'image' => 'itzg/minecraft-bedrock-server:latest',
            'port' => 19132,
            'host_port' => 19132,
            'additional_ports' => [],
        ]);
        $state = $this->fakeAgent();

        app(GameServerService::class)->provision($server);

        $this->assertSame([[
            'allow',
            [['port' => 19132, 'protocol' => 'udp']],
        ]], $state->firewall);
    }

    public function test_reassigned_ports_are_opened_and_stale_ports_are_revoked(): void
    {
        $this->seed(GameTemplateSeeder::class);
        $node = $this->node();
        $template = GameTemplate::where('slug', 'minecraft-java')->firstOrFail();
        $server = $this->makeServer($node, $template);
        $state = $this->fakeAgent(['conflict_once' => true]);

        app(GameServerService::class)->provision($server);

        $server->refresh();
        $this->assertNotSame(25565, $server->host_port);
        $this->assertCount(2, $state->firewall);
        $this->assertSame(['revoke', [['port' => 25565, 'protocol' => 'tcp']]], $state->firewall[0]);
        $this->assertSame('allow', $state->firewall[1][0]);
        $this->assertSame([
            ['port' => $server->host_port, 'protocol' => 'tcp'],
            ['port' => 25575, 'protocol' => 'tcp'],
        ], $state->firewall[1][1]);
    }

    public function test_ports_still_used_by_another_container_are_not_revoked(): void
    {
        $this->seed(GameTemplateSeeder::class);
        $node = $this->node();
        $template = GameTemplate::where('slug', 'minecraft-java')->firstOrFail();
        $server = $this->makeServer($node, $template);
        $legacy = [[
            'id' => 'legacy-id', 'name' => 'legacy-mc', 'names' => ['legacy-mc'],
            'image' => 'itzg/minecraft-server:java21', 'state' => 'running',
            'ports' => [
                ['container' => 25565, 'host' => 25565, 'protocol' => 'tcp'],
                ['container' => 25575, 'host' => 25575, 'protocol' => 'tcp'],
            ],
        ]];
        $state = $this->fakeAgent(['containers' => $legacy]);

        app(GameServerService::class)->provision($server);

        $server->refresh();
        $this->assertNotSame(25565, $server->host_port);
        $this->assertCount(1, $state->firewall);
        $this->assertSame('allow', $state->firewall[0][0]);
        $hosts = array_column($state->firewall[0][1], 'port');
        $this->assertNotContains(25565, $hosts);
        $this->assertNotContains(25575, $hosts);
    }

    public function test_destroying_a_server_revokes_its_firewall_ports(): void
    {
        $this->seed(GameTemplateSeeder::class);
        $node = $this->node();
        $template = GameTemplate::where('slug', 'minecraft-java')->firstOrFail();
        $server = $this->makeServer($node, $template);
        $state = $this->fakeAgent();

        app(GameServerService::class)->destroy($server, false);

        $this->assertSame([[
            'revoke',
            [
                ['port' => 25565, 'protocol' => 'tcp'],
                ['port' => 25575, 'protocol' => 'tcp'],
            ],
        ]], $state->firewall);
        $this->assertDatabaseMissing('game_servers', ['id' => $server->id]);
    }

    public function test_firewall_failure_does_not_fail_provisioning(): void
    {
        $this->seed(GameTemplateSeeder::class);
        $node = $this->node();
        $template = GameTemplate::where('slug', 'minecraft-java')->firstOrFail();
        $server = $this->makeServer($node, $template);
        $state = $this->fakeAgent(['firewall_fails' => true]);

        app(GameServerService::class)->provision($server);

        $server->refresh();
        $this->assertSame('running', $server->status);
        $this->assertNull($server->last_error);
        $this->assertSame('allow', $state->firewall[0][0]);
    }

    private function makeServer(Node $node, GameTemplate $template, array $overrides = []): GameServer
    {
        return GameServer::create(array_merge([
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
        ], $overrides));
    }
}
