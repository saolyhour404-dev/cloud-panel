<?php

namespace Tests\Feature;

use App\Models\Node;
use App\Models\Project;
use App\Models\User;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Http;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;

class ProjectSftpTest extends TestCase
{
    use RefreshDatabase;

    private function fakeAgent(): void
    {
        Http::fake(function ($request) {
            if ($request->method() === 'DELETE') {
                return Http::response(['data' => ['removed' => true]]);
            }
            if (str_ends_with($request->url(), '/v1/containers/run')) {
                return Http::response(['data' => ['name' => 'cp-sftp-proj-test', 'state' => 'running', 'running' => true]], 201);
            }

            return Http::response(['data' => []]);
        });
    }

    private function setupProject(): array
    {
        $admin = User::factory()->create(['email' => 'admin@example.com', 'is_admin' => true]);
        Sanctum::actingAs($admin);
        $node = Node::create([
            'name' => 'sftp-node',
            'agent_url' => 'http://127.0.0.1:9090',
            'agent_token' => str_repeat('c', 48),
            'status' => 'online',
            'roles' => ['web', 'game', 'database', 'general'],
            'labels' => ['public_ip' => '203.0.113.10'],
            'last_heartbeat_at' => now(),
        ]);
        $project = Project::findOrFail($this->postJson('/api/projects', [
            'name' => 'SFTP Project',
            'type' => 'application',
            'runtime' => 'static',
            'deployment_method' => 'zip',
            'port' => 8080,
            'health_path' => '/',
            'node_id' => $node->id,
        ])->assertCreated()->json('data.id'));

        return [$project, $node];
    }

    public function test_project_sftp_can_be_enabled_revealed_rotated_and_disabled(): void
    {
        $this->fakeAgent();
        [$project] = $this->setupProject();

        $enable = $this->postJson("/api/projects/{$project->id}/sftp");
        $enable->assertOk()
            ->assertJsonPath('data.sftp_enabled', true)
            ->assertJsonStructure(['data' => ['sftp_username', 'sftp_port']]);
        $this->assertStringNotContainsString((string) $project->fresh()->sftp_password, $enable->getContent());

        $project->refresh();
        $this->assertNotNull($project->sftp_username);
        $this->assertNotNull($project->sftp_password);
        $this->assertGreaterThanOrEqual(20000, $project->sftp_port);
        $this->assertLessThanOrEqual(29999, $project->sftp_port);
        $raw = DB::table('projects')->where('id', $project->id)->value('sftp_password');
        $this->assertNotSame($project->sftp_password, $raw);
        $this->assertStringNotContainsString((string) $project->sftp_password, (string) $raw);

        $reveal = $this->postJson("/api/projects/{$project->id}/sftp/reveal");
        $reveal->assertOk()
            ->assertJsonPath('data.host', '203.0.113.10')
            ->assertJsonPath('data.port', $project->sftp_port)
            ->assertJsonPath('data.username', $project->sftp_username)
            ->assertJsonPath('data.password', $project->sftp_password)
            ->assertJsonPath('data.path', '/');

        $oldPassword = $project->sftp_password;
        $rotate = $this->postJson("/api/projects/{$project->id}/sftp/rotate");
        $rotate->assertOk()->assertJsonPath('data.sftp_enabled', true);
        $this->assertNotSame($oldPassword, $project->fresh()->sftp_password);

        $revealAfterRotate = $this->postJson("/api/projects/{$project->id}/sftp/reveal");
        $revealAfterRotate->assertOk()->assertJsonPath('data.password', $project->fresh()->sftp_password);

        Http::assertSent(fn ($request) => $request->method() === 'DELETE' && str_contains($request->url(), '/v1/containers/'));
        Http::assertSent(fn ($request) => $request->method() === 'POST' && str_ends_with($request->url(), '/v1/containers/run'));

        $this->deleteJson("/api/projects/{$project->id}/sftp")
            ->assertOk()
            ->assertJsonPath('data.sftp_enabled', false)
            ->assertJsonPath('data.sftp_username', null)
            ->assertJsonPath('data.sftp_port', null);
        $this->assertNull($project->fresh()->sftp_password);
    }

    public function test_revealing_sftp_before_enabling_returns_a_validation_error(): void
    {
        $this->fakeAgent();
        [$project] = $this->setupProject();

        $this->postJson("/api/projects/{$project->id}/sftp/reveal")
            ->assertStatus(422)
            ->assertJsonValidationErrors('sftp');
    }
}
