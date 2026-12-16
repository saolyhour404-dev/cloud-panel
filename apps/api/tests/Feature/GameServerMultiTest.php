<?php

namespace Tests\Feature;

use App\Jobs\ProvisionGameServerJob;
use App\Models\GameTemplate;
use App\Models\Node;
use App\Models\User;
use Database\Seeders\GameTemplateSeeder;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Queue;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;

class GameServerMultiTest extends TestCase
{
    use RefreshDatabase;

    public function test_multiple_minecraft_servers_can_be_created_on_the_same_node_with_unique_public_ports(): void
    {
        Queue::fake();
        Http::fake(['*/v1/containers*' => Http::response(['data' => []])]);
        $this->seed(GameTemplateSeeder::class);
        Sanctum::actingAs(User::factory()->create(['is_admin' => true]));
        $node = Node::create([
            'name' => 'mc-node',
            'agent_url' => 'http://127.0.0.1:9090',
            'agent_token' => str_repeat('m', 48),
            'status' => 'online',
            'roles' => ['game', 'general'],
            'labels' => ['public_ip' => '203.0.113.40'],
            'last_heartbeat_at' => now(),
        ]);
        $template = GameTemplate::where('slug', 'minecraft-java')->firstOrFail();

        $first = $this->postJson('/api/game-servers', [
            'name' => 'Survival One', 'node_id' => $node->id, 'game_template_id' => $template->id,
            'port' => 25565,
        ])->assertStatus(202);
        $second = $this->postJson('/api/game-servers', [
            'name' => 'Survival Two', 'node_id' => $node->id, 'game_template_id' => $template->id,
            'port' => 25565,
        ])->assertStatus(202);
        $third = $this->postJson('/api/game-servers', [
            'name' => 'Creative', 'node_id' => $node->id, 'game_template_id' => $template->id,
            'port' => 25565,
        ])->assertStatus(202);

        $servers = [$first->json('data'), $second->json('data'), $third->json('data')];
        $hostPorts = array_column($servers, 'host_port');
        $this->assertCount(3, array_unique($hostPorts));
        $this->assertSame(25565, $hostPorts[0]);
        foreach ($servers as $server) {
            $this->assertSame(25565, $server['port']);
            $this->assertNotEmpty($server['additional_ports']);
            $this->assertArrayHasKey('host_port', $server['additional_ports'][0]);
        }

        $rconPorts = array_map(fn ($server) => $server['additional_ports'][0]['host_port'], $servers);
        $this->assertCount(3, array_unique($rconPorts));
        $sftpPorts = array_column($servers, 'sftp_port');
        $this->assertCount(3, array_unique($sftpPorts));
        $this->assertCount(9, array_unique(array_merge($hostPorts, $rconPorts, $sftpPorts)));
        Queue::assertPushed(ProvisionGameServerJob::class, 3);
    }
}
