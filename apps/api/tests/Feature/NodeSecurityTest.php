<?php

namespace Tests\Feature;

use App\Models\Node;
use App\Models\User;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Http\Client\Request;
use Illuminate\Support\Facades\Http;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;

class NodeSecurityTest extends TestCase
{
    use RefreshDatabase;

    private function node(): Node
    {
        return Node::create([
            'name' => 'security-node',
            'agent_url' => 'http://127.0.0.1:9090',
            'agent_token' => str_repeat('d', 48),
            'status' => 'online',
            'roles' => ['web', 'general'],
            'labels' => [],
            'last_heartbeat_at' => now(),
        ]);
    }

    public function test_firewall_status_and_rules_are_proxied_to_agent(): void
    {
        Sanctum::actingAs(User::factory()->create(['is_admin' => true]));
        $node = $this->node();
        $calls = [];

        Http::fake(function (Request $request) use (&$calls) {
            $calls[] = [$request->method(), $request->url(), $request->data()];
            if (str_ends_with($request->url(), '/v1/firewall/status')) {
                return Http::response(['data' => [
                    'managed' => true,
                    'backend' => 'ufw',
                    'active' => true,
                    'rules' => [['id' => '1', 'to' => '22/tcp', 'action' => 'ALLOW', 'direction' => 'IN', 'from' => 'Anywhere', 'raw' => '[ 1] 22/tcp ALLOW IN Anywhere']],
                    'raw' => 'Status: active',
                ]]);
            }
            if ($request->method() === 'POST' && str_ends_with($request->url(), '/v1/firewall/rules')) {
                return Http::response(['data' => ['managed' => true, 'backend' => 'ufw', 'action' => $request->data()['action'] ?? 'allow']]);
            }
            if ($request->method() === 'DELETE' && str_contains($request->url(), '/v1/firewall/rules/')) {
                return Http::response(['data' => ['managed' => true, 'backend' => 'ufw', 'action' => 'delete', 'rule' => '1']]);
            }

            return Http::response(['data' => []]);
        });

        $this->getJson("/api/nodes/{$node->id}/firewall")->assertOk()->assertJsonPath('data.backend', 'ufw');
        $this->postJson("/api/nodes/{$node->id}/firewall/rules", ['action' => 'deny', 'port' => 8080, 'protocol' => 'tcp', 'from' => '203.0.113.0/24'])
            ->assertOk()->assertJsonPath('data.action', 'deny');
        $this->postJson("/api/nodes/{$node->id}/firewall/rules/delete", ['rule' => '1'])->assertOk();
        $this->postJson("/api/nodes/{$node->id}/firewall/rules", ['action' => 'allow', 'port' => 70000])->assertStatus(422);
        $this->postJson("/api/nodes/{$node->id}/firewall/rules", ['action' => 'allow', 'port' => 80, 'from' => 'not-an-ip'])->assertStatus(422);
        $this->postJson("/api/nodes/{$node->id}/firewall/rules/delete", ['rule' => '../../etc'])->assertStatus(422);
    }

    public function test_fail2ban_status_unban_and_action_endpoints(): void
    {
        Sanctum::actingAs(User::factory()->create(['is_admin' => true]));
        $node = $this->node();

        Http::fake(function (Request $request) {
            if (str_ends_with($request->url(), '/v1/fail2ban/status')) {
                return Http::response(['data' => [
                    'installed' => true,
                    'running' => true,
                    'jails' => [['name' => 'sshd', 'currently_banned' => 1, 'total_banned' => 3, 'banned_ips' => ['198.51.100.7']]],
                ]]);
            }
            if (str_ends_with($request->url(), '/v1/fail2ban/unban')) {
                return Http::response(['data' => ['unbanned' => true, 'jail' => $request->data()['jail'], 'ip' => $request->data()['ip']]]);
            }

            return Http::response(['data' => ['action' => $request->data()['action'] ?? 'restart', 'success' => true]]);
        });

        $this->getJson("/api/nodes/{$node->id}/fail2ban")->assertOk()->assertJsonPath('data.jails.0.name', 'sshd');
        $this->postJson("/api/nodes/{$node->id}/fail2ban/unban", ['jail' => 'sshd', 'ip' => '198.51.100.7'])
            ->assertOk()->assertJsonPath('data.unbanned', true);
        $this->postJson("/api/nodes/{$node->id}/fail2ban/unban", ['jail' => 'sshd', 'ip' => 'not-an-ip'])->assertStatus(422);
        $this->postJson("/api/nodes/{$node->id}/fail2ban/action", ['action' => 'restart'])->assertOk();
        $this->postJson("/api/nodes/{$node->id}/fail2ban/action", ['action' => 'destroy'])->assertStatus(422);
    }

    public function test_prune_forwards_volume_flag_and_reports_it(): void
    {
        Sanctum::actingAs(User::factory()->create(['is_admin' => true]));
        $node = $this->node();
        $sent = null;

        Http::fake(function (Request $request) use (&$sent) {
            $sent = $request->data();

            return Http::response(['data' => [
                'reclaimed_bytes' => 10 * 1048576,
                'images_deleted' => 2,
                'containers_deleted' => 1,
                'builder_reclaimed_bytes' => 4 * 1048576,
                'volumes_deleted' => 3,
            ]]);
        });

        $this->postJson("/api/nodes/{$node->id}/prune", ['all' => false, 'volumes' => true])
            ->assertOk()
            ->assertJsonPath('data.volumes_deleted', 3);

        $this->assertTrue($sent['volumes']);
        $this->assertFalse($sent['all']);
    }
}
