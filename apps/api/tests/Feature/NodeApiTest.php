<?php

namespace Tests\Feature;

use App\Models\Node;
use App\Models\User;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;

class NodeApiTest extends TestCase
{
    use RefreshDatabase;

    public function test_node_show_returns_agents_and_optional_provider_relation(): void
    {
        Sanctum::actingAs(User::factory()->create(['is_admin' => true]));

        $node = Node::create([
            'name' => 'detail-node',
            'agent_url' => 'http://127.0.0.1:9090',
            'agent_token' => str_repeat('b', 48),
            'status' => 'online',
            'roles' => ['web', 'general'],
            'labels' => [],
            'last_heartbeat_at' => now(),
        ]);

        $response = $this->getJson("/api/nodes/{$node->id}");

        $response->assertOk()
            ->assertJsonPath('data.id', $node->id)
            ->assertJsonPath('data.name', 'detail-node');

        $this->assertArrayHasKey('agents', $response->json('data'));
        $this->assertArrayHasKey('infrastructure_provider', $response->json('data'));
        $this->assertArrayHasKey('projects_count', $response->json('data'));
    }
}
