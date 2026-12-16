<?php

namespace Tests\Feature;

use App\Models\Node;
use App\Models\Project;
use App\Models\ProjectDeployment;
use App\Models\TerminalSession;
use App\Models\User;
use App\Services\TerminalService;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Http;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;

class ProjectTerminalTest extends TestCase
{
    use RefreshDatabase;

    private function stoppedProject(string $status = 'stopped'): array
    {
        $user = User::factory()->create(['email' => 'admin@example.com', 'is_admin' => true]);
        Sanctum::actingAs($user);
        $node = Node::create([
            'name' => 'terminal-node',
            'agent_url' => 'http://127.0.0.1:9090',
            'agent_token' => str_repeat('t', 48),
            'status' => 'online',
            'roles' => ['web', 'general'],
            'labels' => [],
            'last_heartbeat_at' => now(),
        ]);
        $project = Project::findOrFail($this->postJson('/api/projects', [
            'name' => 'Stopped Project', 'type' => 'application', 'runtime' => 'static',
            'deployment_method' => 'zip', 'port' => 8080, 'health_path' => '/', 'node_id' => $node->id,
        ])->assertCreated()->json('data.id'));
        $deployment = ProjectDeployment::create([
            'project_id' => $project->id, 'number' => 1, 'status' => 'success',
            'container_name' => 'cp-stopped-project-1', 'image_tag' => 'cp/stopped:1',
        ]);
        $project->update([
            'active_deployment_id' => $deployment->id,
            'status' => $status,
            'desired_state' => $status === 'running' ? 'running' : 'stopped',
        ]);

        return [$project->fresh(), $user, $node];
    }

    public function test_shell_ticket_is_available_while_project_is_stopped_and_console_requires_running(): void
    {
        [$project] = $this->stoppedProject();

        $shell = $this->postJson('/api/terminal/tickets', ['project_id' => $project->id, 'mode' => 'shell'])
            ->assertCreated();
        $session = TerminalSession::where('id', $shell->json('data.session_id'))->firstOrFail();
        $this->assertTrue($session->metadata['restore_stopped'] ?? false);
        $this->assertSame('cp-stopped-project-1', $session->container_name);

        $this->postJson('/api/terminal/tickets', ['project_id' => $project->id, 'mode' => 'console'])
            ->assertStatus(422);

        $project->update(['status' => 'running', 'desired_state' => 'running']);
        $this->postJson('/api/terminal/tickets', ['project_id' => $project->id, 'mode' => 'console'])
            ->assertCreated();
    }

    public function test_consuming_a_stopped_project_ticket_starts_the_container_and_ending_stops_it_again(): void
    {
        [$project, $user] = $this->stoppedProject();
        $ticket = $this->postJson('/api/terminal/tickets', ['project_id' => $project->id, 'mode' => 'shell'])->json('data.ticket');

        $calls = [];
        $running = false;
        Http::fake(function ($request) use (&$calls, &$running) {
            $calls[] = $request->method().' '.parse_url($request->url(), PHP_URL_PATH);
            $path = parse_url($request->url(), PHP_URL_PATH);
            if (str_ends_with($path, '/status')) {
                return Http::response(['data' => ['running' => $running, 'state' => $running ? 'running' : 'exited']]);
            }
            if (str_ends_with($path, '/start')) {
                $running = true;
                return Http::response(['data' => ['running' => true, 'state' => 'running']]);
            }
            if (str_ends_with($path, '/stop')) {
                $running = false;
                return Http::response(['data' => ['running' => false, 'state' => 'exited']]);
            }

            return Http::response(['data' => []]);
        });

        $service = app(TerminalService::class);
        $session = $service->consume($ticket);
        $this->assertNotNull($session);
        $this->assertTrue($running);
        $this->assertContains('POST /v1/containers/cp-stopped-project-1/start', $calls);

        $service->end($session, 'client_closed');
        $this->assertFalse($running);
        $this->assertContains('POST /v1/containers/cp-stopped-project-1/stop', $calls);
        $this->assertSame('stopped', $project->fresh()->status);
    }
}
