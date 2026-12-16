<?php

namespace Tests\Feature;

use App\Models\Node;
use App\Models\Project;
use App\Models\ProjectDeployment;
use App\Models\User;
use App\Services\DeploymentService;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;

class ProjectPortTest extends TestCase
{
    use RefreshDatabase;

    private function admin(): User
    {
        return User::factory()->create(['email' => 'admin@example.com', 'is_admin' => true]);
    }

    private function node(array $overrides = []): Node
    {
        return Node::create(array_merge([
            'name' => 'port-node',
            'agent_url' => 'http://127.0.0.1:9090',
            'agent_token' => str_repeat('p', 48),
            'status' => 'online',
            'roles' => ['web', 'game', 'database', 'general'],
            'labels' => ['public_ip' => '203.0.113.25'],
            'hostname' => 'port-node',
            'last_heartbeat_at' => now(),
        ], $overrides));
    }

    private function payload(array $overrides = []): array
    {
        return array_merge([
            'name' => 'Direct App',
            'type' => 'application',
            'runtime' => 'static',
            'deployment_method' => 'zip',
            'port' => 8080,
            'health_path' => '/',
            'cpu_limit' => 0.5,
            'memory_limit_mb' => 128,
            'storage_limit_mb' => 256,
        ], $overrides);
    }

    public function test_project_gets_a_random_public_port_and_direct_url_by_default(): void
    {
        Sanctum::actingAs($this->admin());
        $node = $this->node();

        $first = $this->postJson('/api/projects', $this->payload(['node_id' => $node->id]))->assertCreated();
        $port = $first->json('data.host_port');
        $this->assertIsInt($port);
        $this->assertGreaterThanOrEqual(10000, $port);
        $this->assertLessThanOrEqual(19999, $port);
        $first->assertJsonPath('data.public_host', '203.0.113.25')
            ->assertJsonPath('data.direct_url', "http://203.0.113.25:{$port}");

        $second = $this->postJson('/api/projects', $this->payload(['name' => 'Other App', 'node_id' => $node->id]))->assertCreated();
        $this->assertNotSame($port, $second->json('data.host_port'));
    }

    public function test_project_public_port_can_be_customized_and_conflicts_are_rejected(): void
    {
        Sanctum::actingAs($this->admin());
        $node = $this->node();
        $project = Project::findOrFail($this->postJson('/api/projects', $this->payload(['node_id' => $node->id]))->json('data.id'));

        $updated = $this->patchJson("/api/projects/{$project->id}", ['host_port' => 18081])
            ->assertOk()
            ->assertJsonPath('data.host_port', 18081)
            ->assertJsonPath('data.direct_url', 'http://203.0.113.25:18081');

        $this->postJson('/api/projects', $this->payload(['name' => 'Conflict App', 'node_id' => $node->id, 'host_port' => 18081]))
            ->assertStatus(422)
            ->assertJsonValidationErrors('host_port');

        // Clearing the field assigns a fresh random port.
        $cleared = $this->patchJson("/api/projects/{$project->id}", ['host_port' => null])->assertOk();
        $this->assertNotSame(18081, $cleared->json('data.host_port'));
        $this->assertGreaterThanOrEqual(10000, $cleared->json('data.host_port'));
        $this->assertLessThanOrEqual(19999, $cleared->json('data.host_port'));
    }

    public function test_container_spec_publishes_the_project_host_port(): void
    {
        Sanctum::actingAs($this->admin());
        $node = $this->node();
        $project = Project::findOrFail($this->postJson('/api/projects', $this->payload(['node_id' => $node->id, 'host_port' => 18082]))->json('data.id'));
        $project->load(['environmentVariables', 'domains', 'node']);
        $deployment = ProjectDeployment::create([
            'project_id' => $project->id,
            'number' => 1,
            'status' => 'queued',
        ]);

        $service = app(DeploymentService::class);
        $method = new \ReflectionMethod($service, 'containerSpec');
        $method->setAccessible(true);
        $spec = $method->invoke($service, $project, $node, $deployment, 'static', 'nginx:1.27-alpine', null, [], null);

        $this->assertSame(18082, $spec['ports'][0]['host']);
        $this->assertSame(8080, $spec['ports'][0]['container']);
        $this->assertSame('tcp', $spec['ports'][0]['protocol']);
    }
}
