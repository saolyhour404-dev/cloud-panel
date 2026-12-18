<?php

namespace Tests\Feature;

use App\Jobs\DeployProjectJob;
use App\Models\Node;
use App\Models\Project;
use App\Models\User;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Queue;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;

class WebhookAutoDeployTest extends TestCase
{
    use RefreshDatabase;

    private function node(): Node
    {
        return Node::create([
            'name' => 'webhook-node',
            'agent_url' => 'http://127.0.0.1:9090',
            'agent_token' => str_repeat('c', 48),
            'status' => 'online',
            'roles' => ['web', 'general'],
            'labels' => [],
            'last_heartbeat_at' => now(),
        ]);
    }

    private function project(array $overrides = []): Project
    {
        return Project::create(array_merge([
            'name' => 'Webhook App',
            'slug' => 'webhook-app',
            'type' => 'application',
            'runtime' => 'node',
            'deployment_method' => 'gitlab',
            'repo_url' => 'https://gitlab.com/example/app.git',
            'repo_branch' => 'main',
            'port' => 3000,
            'host_port' => 18081,
            'health_path' => '/',
            'status' => 'running',
            'desired_state' => 'running',
            'node_id' => $this->node()->id,
            'auto_deploy' => true,
            'webhook_secret' => 'webhook-secret-value-1234567890',
            'expose_host_port' => false,
        ], $overrides));
    }

    public function test_gitlab_push_webhook_queues_deployment_for_matching_branch(): void
    {
        Queue::fake();
        $project = $this->project();
        $body = json_encode(['ref' => 'refs/heads/main', 'checkout_sha' => 'abc123', 'user_name' => 'alice']);

        $this->call('POST', "/api/webhooks/gitlab/{$project->id}", [], [], [], [
            'CONTENT_TYPE' => 'application/json',
            'HTTP_X_GITLAB_TOKEN' => 'webhook-secret-value-1234567890',
            'HTTP_X_GITLAB_EVENT' => 'Push Hook',
        ], $body)
            ->assertStatus(202)
            ->assertJsonPath('message', 'Deployment queued.');

        Queue::assertPushed(DeployProjectJob::class);
        $this->assertDatabaseHas('project_deployments', ['project_id' => $project->id, 'triggered_by' => 'gitlab-webhook']);
    }

    public function test_gitlab_webhook_rejects_bad_token_and_ignores_other_branches(): void
    {
        Queue::fake();
        $project = $this->project();
        $body = json_encode(['ref' => 'refs/heads/main']);

        $this->call('POST', "/api/webhooks/gitlab/{$project->id}", [], [], [], [
            'CONTENT_TYPE' => 'application/json',
            'HTTP_X_GITLAB_TOKEN' => 'wrong-token',
            'HTTP_X_GITLAB_EVENT' => 'Push Hook',
        ], $body)->assertUnauthorized();

        $this->call('POST', "/api/webhooks/gitlab/{$project->id}", [], [], [], [
            'CONTENT_TYPE' => 'application/json',
            'HTTP_X_GITLAB_TOKEN' => 'webhook-secret-value-1234567890',
            'HTTP_X_GITLAB_EVENT' => 'Push Hook',
        ], json_encode(['ref' => 'refs/heads/develop']))->assertStatus(202)
            ->assertJsonPath('message', 'Push to [develop] ignored; tracking [main].');

        Queue::assertNothingPushed();
    }

    public function test_generic_signed_webhook_queues_deployment(): void
    {
        Queue::fake();
        $project = $this->project(['deployment_method' => 'zip', 'repo_branch' => 'main']);
        $body = json_encode(['branch' => 'main', 'commit_sha' => 'deadbeef', 'note' => 'from CI']);
        $signature = 'sha256='.hash_hmac('sha256', $body, 'webhook-secret-value-1234567890');

        $this->call('POST', "/api/webhooks/generic/{$project->id}", [], [], [], [
            'CONTENT_TYPE' => 'application/json',
            'HTTP_X_CLOUD_PANEL_SIGNATURE' => $signature,
        ], $body)->assertStatus(202)->assertJsonPath('message', 'Deployment queued.');

        Queue::assertPushed(DeployProjectJob::class);
        $this->assertDatabaseHas('project_deployments', ['project_id' => $project->id, 'triggered_by' => 'generic-webhook']);

        Queue::fake();
        $this->call('POST', "/api/webhooks/generic/{$project->id}", [], [], [], [
            'CONTENT_TYPE' => 'application/json',
            'HTTP_X_CLOUD_PANEL_SIGNATURE' => 'sha256=deadbeef',
        ], $body)->assertUnauthorized();
        Queue::assertNothingPushed();
    }

    public function test_deploy_hook_info_exposes_gitlab_and_generic_urls_to_admin(): void
    {
        Sanctum::actingAs(User::factory()->create(['is_admin' => true]));
        $project = $this->project();

        $this->getJson("/api/projects/{$project->id}/deploy-hook")
            ->assertOk()
            ->assertJsonPath('data.deployment_method', 'gitlab')
            ->assertJsonPath('data.webhook_secret', 'webhook-secret-value-1234567890')
            ->assertJsonStructure(['data' => ['github_url', 'gitlab_url', 'generic_url', 'url', 'enabled']]);
    }
}
