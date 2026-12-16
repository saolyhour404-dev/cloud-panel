<?php

namespace Tests\Feature;

use App\Models\Node;
use App\Models\User;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Http;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;

class NodeOneCommandInstallTest extends TestCase
{
    use RefreshDatabase;

    private function admin(): User
    {
        return User::factory()->create(['email' => 'admin@example.com', 'is_admin' => true]);
    }

    public function test_install_script_endpoint_serves_unix_lf_shell_script(): void
    {
        $res = $this->get('/api/nodes/install.sh');

        $res->assertOk();
        $this->assertStringContainsString('text/x-shellscript', (string) $res->headers->get('Content-Type'));
        $body = (string) $res->getContent();
        $this->assertStringStartsWith("#!/usr/bin/env bash\n", $body);
        $this->assertStringNotContainsString("\r\n", $body);
        $this->assertStringContainsString('openssl rand -hex 32', $body);
        $this->assertStringContainsString('/api/nodes/register', $body);
    }

    public function test_join_token_requires_auth_and_builds_one_line_join_command_and_script(): void
    {
        $this->postJson('/api/nodes/join-token')->assertUnauthorized();

        Sanctum::actingAs($this->admin());
        $res = $this->postJson('/api/nodes/join-token', [
            'name' => 'vps-sg-02',
            'location' => 'Singapore, SG',
            'roles' => ['web', 'game'],
            'panel_url' => 'https://203.0.113.5:38443',
            'tailscale' => true,
        ])->assertCreated();

        $command = (string) $res->json('data.command');
        $joinUrl = (string) $res->json('data.join_url');
        $joinToken = (string) $res->json('data.join_token');

        $this->assertGreaterThanOrEqual(64, strlen($joinToken));
        $this->assertTrue((bool) $res->json('data.insecure_tls'));
        $this->assertSame("https://203.0.113.5:38443/join/{$joinToken}", $joinUrl);
        $this->assertSame("curl -fsSLk '{$joinUrl}' | sudo bash", $command);

        // Personalized /join/{token} script pre-injects all env variables without requiring CLI flags.
        $scriptRes = $this->get("/api/nodes/join/{$joinToken}");
        $scriptRes->assertOk();
        $script = (string) $scriptRes->getContent();
        $this->assertStringStartsWith("#!/usr/bin/env bash\n", $script);
        $this->assertStringNotContainsString("\r\n", $script);
        $this->assertStringContainsString("export CP_PANEL_URL='https://203.0.113.5:38443'", $script);
        $this->assertStringContainsString("export CP_JOIN_TOKEN='{$joinToken}'", $script);
        $this->assertStringContainsString("export CP_NODE_NAME='vps-sg-02'", $script);
        $this->assertStringContainsString("export CP_NODE_ROLES='web,game'", $script);
        $this->assertStringContainsString('export CP_INSTALL_TAILSCALE=1', $script);
        $this->assertStringContainsString('export CP_INSECURE_TLS=1', $script);

        // Unknown token returns 404 shell script error.
        $this->get('/api/nodes/join/'.str_repeat('0', 64))->assertNotFound();
    }

    public function test_agent_bundle_requires_valid_join_token_and_serves_gzip_tarball(): void
    {
        $this->get('/api/nodes/agent-bundle.tar.gz')->assertUnauthorized();
        $this->get('/api/nodes/agent-bundle.tar.gz', ['X-Join-Token' => str_repeat('f', 64)])->assertUnauthorized();

        Sanctum::actingAs($this->admin());
        $joinToken = (string) $this->postJson('/api/nodes/join-token')->assertCreated()->json('data.join_token');

        // Unauthenticated remote VPS request using only X-Join-Token succeeds.
        $this->app['auth']->forgetGuards();
        $bundle = $this->withHeaders(['X-Join-Token' => $joinToken])->get('/api/nodes/agent-bundle.tar.gz');
        $bundle->assertOk();
        $this->assertStringContainsString('application/gzip', (string) $bundle->headers->get('Content-Type'));
        $file = $bundle->getFile();
        $this->assertGreaterThan(500, $file->getSize());
    }

    public function test_node_auto_registers_once_with_random_agent_token_and_rejects_replay(): void
    {
        Sanctum::actingAs($this->admin());
        $join = $this->postJson('/api/nodes/join-token', [
            'location' => 'Tokyo, JP',
            'roles' => ['web', 'database'],
        ])->assertCreated();
        $joinToken = (string) $join->json('data.join_token');

        Http::fake([
            'http://100.64.0.9:9090/health' => Http::response(['data' => ['status' => 'ok', 'version' => '1.0.0']]),
            'http://100.64.0.9:9090/metrics' => Http::response(['data' => [
                'cpu_percent' => 12.5,
                'memory_used_mb' => 512,
                'memory_total_mb' => 4096,
                'disk_used_gb' => 10,
                'disk_total_gb' => 80,
                'cpu_cores' => 2,
                'hostname' => 'tokyo-vps',
                'agent_version' => '1.0.0',
            ]]),
            'http://100.64.0.9:9090/v1/containers*' => Http::response(['data' => []]),
        ]);

        $randomAgentToken = bin2hex(random_bytes(32));
        $register = $this->postJson('/api/nodes/register', [
            'join_token' => $joinToken,
            'name' => 'tokyo-vps',
            'hostname' => 'tokyo-vps',
            'agent_url' => 'http://100.64.0.9:9090',
            'agent_token' => $randomAgentToken,
            'public_ip' => '198.51.100.22',
        ])->assertCreated();

        $register->assertJsonPath('data.name', 'tokyo-vps')
            ->assertJsonPath('data.agent_url', 'http://100.64.0.9:9090')
            ->assertJsonPath('data.public_ip', '198.51.100.22')
            ->assertJsonPath('data.roles', ['web', 'database'])
            ->assertJsonPath('data.reachable', true)
            ->assertJsonPath('data.status', 'online');

        $node = Node::where('name', 'tokyo-vps')->firstOrFail();
        $this->assertSame($randomAgentToken, $node->agent_token);
        $this->assertSame('Tokyo, JP', $node->location);
        $this->assertSame('198.51.100.22', $node->labels['public_ip'] ?? null);

        // Single-use join token cannot be replayed.
        $this->postJson('/api/nodes/register', [
            'join_token' => $joinToken,
            'name' => 'replay-vps',
            'agent_url' => 'http://100.64.0.10:9090',
            'agent_token' => bin2hex(random_bytes(32)),
        ])->assertUnauthorized();
    }

    public function test_auto_register_suffixes_duplicate_hostname_cleanly(): void
    {
        Sanctum::actingAs($this->admin());
        Node::create([
            'name' => 'ubuntu',
            'agent_url' => 'http://100.64.0.1:9090',
            'agent_token' => str_repeat('x', 48),
            'status' => 'online',
            'roles' => ['general'],
            'labels' => [],
        ]);

        $joinToken = (string) $this->postJson('/api/nodes/join-token')->assertCreated()->json('data.join_token');

        Http::fake(['*' => Http::response([], 503)]);

        $res = $this->postJson('/api/nodes/register', [
            'join_token' => $joinToken,
            'name' => 'ubuntu',
            'agent_url' => 'http://100.64.0.2:9090',
            'agent_token' => bin2hex(random_bytes(32)),
            'public_ip' => '198.51.100.33',
        ])->assertCreated();

        $res->assertJsonPath('data.name', 'ubuntu-2')
            ->assertJsonPath('data.reachable', false);
    }
}
