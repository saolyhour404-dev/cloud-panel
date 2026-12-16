<?php

namespace Tests\Feature;

use App\Jobs\DeployProjectJob;
use App\Models\Node;
use App\Models\Project;
use App\Models\User;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Queue;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;

class ProjectApiTest extends TestCase
{
    use RefreshDatabase;

    private function admin(): User
    {
        return User::factory()->create(['email' => 'admin@example.com', 'is_admin' => true]);
    }

    private function node(array $overrides = []): Node
    {
        return Node::create(array_merge([
            'name' => 'test-node',
            'agent_url' => 'http://127.0.0.1:9090',
            'agent_token' => str_repeat('a', 48),
            'status' => 'online',
            'roles' => ['web', 'game', 'database', 'general'],
            'labels' => [],
            'last_heartbeat_at' => now(),
        ], $overrides));
    }

    private function validProject(array $overrides = []): array
    {
        return array_merge([
            'name' => 'My Static Site',
            'description' => 'A test project',
            'type' => 'static',
            'runtime' => 'static',
            'deployment_method' => 'zip',
            'port' => 8080,
            'health_path' => '/',
            'cpu_limit' => 0.5,
            'memory_limit_mb' => 128,
            'storage_limit_mb' => 256,
        ], $overrides);
    }

    public function test_admin_can_create_project_and_secrets_are_encrypted_and_masked(): void
    {
        Sanctum::actingAs($this->admin());
        $response = $this->postJson('/api/projects', $this->validProject([
            'environment_variables' => [
                ['key' => 'API_KEY', 'value' => 'super-secret-value', 'is_secret' => true, 'build_time' => false],
                ['key' => 'APP_ENV', 'value' => 'production', 'is_secret' => false, 'build_time' => false],
            ],
        ]));
        $response->assertCreated()->assertJsonPath('data.name', 'My Static Site')->assertJsonPath('data.slug', 'my-static-site');
        $project = Project::firstOrFail();
        $this->assertNotEmpty($project->webhook_secret);
        $raw = DB::table('environment_variables')->where('project_id', $project->id)->where('key', 'API_KEY')->value('value');
        $this->assertNotSame('super-secret-value', $raw);
        $this->assertStringNotContainsString('super-secret-value', $raw);
        $this->assertSame('super-secret-value', $project->environmentVariables()->where('key', 'API_KEY')->first()->value);

        $json = $response->getContent();
        $this->assertStringNotContainsString('super-secret-value', $json);
        $this->assertStringNotContainsString($project->webhook_secret, $json);
        $this->assertStringNotContainsString(str_repeat('a', 48), $json);
    }

    public function test_project_validation_rejects_bad_inputs(): void
    {
        Sanctum::actingAs($this->admin());
        $this->postJson('/api/projects', $this->validProject(['name' => 'x']))->assertStatus(422)->assertJsonValidationErrors('name');
        $this->postJson('/api/projects', $this->validProject(['port' => 70000]))->assertStatus(422)->assertJsonValidationErrors('port');
        $this->postJson('/api/projects', $this->validProject(['cpu_limit' => 500]))->assertStatus(422)->assertJsonValidationErrors('cpu_limit');
        $this->postJson('/api/projects', $this->validProject(['runtime' => 'not-a-runtime']))->assertStatus(422)->assertJsonValidationErrors('runtime');
        // SSRF guard: private/loopback git URLs are rejected at creation time.
        $this->postJson('/api/projects', $this->validProject(['deployment_method' => 'git', 'repo_url' => 'http://127.0.0.1/evil.git']))
            ->assertStatus(422)->assertJsonValidationErrors('repo_url');
        $this->postJson('/api/projects', $this->validProject(['deployment_method' => 'git', 'repo_url' => 'http://169.254.169.254/latest/meta-data']))
            ->assertStatus(422)->assertJsonValidationErrors('repo_url');
    }

    public function test_runtime_bound_to_another_deployment_method_is_normalized_on_create(): void
    {
        Sanctum::actingAs($this->admin());
        $response = $this->postJson('/api/projects', $this->validProject([
            'deployment_method' => 'zip',
            'runtime' => 'image',
        ]));
        $response->assertCreated()->assertJsonPath('data.runtime', 'auto');

        $dockerfile = $this->postJson('/api/projects', $this->validProject([
            'name' => 'Git With Stale Runtime',
            'deployment_method' => 'git',
            'repo_url' => 'https://example.com/app.git',
            'runtime' => 'docker_compose',
        ]));
        $dockerfile->assertCreated()->assertJsonPath('data.runtime', 'auto');
    }

    public function test_deploy_queues_an_async_job_on_healthy_node(): void
    {
        Queue::fake();
        Sanctum::actingAs($this->admin());
        $node = $this->node();
        $project = Project::findOrFail($this->postJson('/api/projects', $this->validProject())->json('data.id'));
        $response = $this->postJson("/api/projects/{$project->id}/deploy");
        $response->assertStatus(202)->assertJsonPath('data.status', 'queued');
        Queue::assertPushed(DeployProjectJob::class);
        $this->assertSame($node->id, $project->fresh()->node_id);
        $this->assertSame('deploying', $project->fresh()->status);
        $this->assertDatabaseHas('deployment_jobs', ['project_id' => $project->id, 'type' => 'deploy', 'status' => 'queued']);

        // A second concurrent deployment is rejected.
        $this->postJson("/api/projects/{$project->id}/deploy")->assertStatus(409);
    }

    public function test_deploy_never_targets_maintenance_or_offline_nodes(): void
    {
        Queue::fake();
        Sanctum::actingAs($this->admin());
        $node = $this->node(['maintenance_mode' => true]);
        $project = Project::findOrFail($this->postJson('/api/projects', $this->validProject())->json('data.id'));
        $this->postJson("/api/projects/{$project->id}/deploy")->assertStatus(422);
        Queue::assertNotPushed(DeployProjectJob::class);
        $node->update(['maintenance_mode' => false, 'status' => 'offline']);
        $this->postJson("/api/projects/{$project->id}/deploy")->assertStatus(422);
        Queue::assertNotPushed(DeployProjectJob::class);
    }

    public function test_environment_variable_crud_and_secret_masking(): void
    {
        Sanctum::actingAs($this->admin());
        $project = Project::findOrFail($this->postJson('/api/projects', $this->validProject())->json('data.id'));
        $created = $this->postJson("/api/projects/{$project->id}/environment", ['key' => 'MAIL_PASSWORD', 'value' => 'plain-secret', 'is_secret' => true, 'build_time' => false]);
        $created->assertCreated()->assertJsonPath('data.value', '••••••••••••');
        $id = $created->json('data.id');
        $this->postJson("/api/projects/{$project->id}/environment", ['key' => 'MAIL_PASSWORD', 'value' => 'x'])->assertStatus(422);
        // Updating without a new value keeps the stored secret.
        $this->patchJson("/api/projects/{$project->id}/environment/{$id}", ['is_secret' => true])->assertOk();
        $this->assertSame('plain-secret', $project->environmentVariables()->first()->value);
        $this->patchJson("/api/projects/{$project->id}/environment/{$id}", ['value' => 'new-secret'])->assertOk();
        $this->assertSame('new-secret', $project->environmentVariables()->first()->value);
        $this->deleteJson("/api/projects/{$project->id}/environment/{$id}")->assertOk();
        $this->assertDatabaseCount('environment_variables', 0);
    }

    public function test_project_can_be_updated_and_deleted_as_draft(): void
    {
        Sanctum::actingAs($this->admin());
        $project = Project::findOrFail($this->postJson('/api/projects', $this->validProject())->json('data.id'));
        $this->patchJson("/api/projects/{$project->id}", ['name' => 'Renamed Site', 'memory_limit_mb' => 256, 'build_config' => ['no_cache' => true]])
            ->assertOk()->assertJsonPath('data.name', 'Renamed Site')->assertJsonPath('data.memory_limit_mb', 256);
        $this->deleteJson("/api/projects/{$project->id}")->assertOk();
        $this->assertDatabaseCount('projects', 0);
    }
}
