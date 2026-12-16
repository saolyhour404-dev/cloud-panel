<?php

namespace Tests\Feature;

use App\Models\DeploymentJob;
use App\Models\Domain;
use App\Models\Node;
use App\Models\Project;
use App\Models\ProjectDeployment;
use App\Models\User;
use App\Services\DeploymentService;
use App\Services\DomainService;
use App\Services\SettingsService;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Queue;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;

class AutoDomainAndDirectPortTest extends TestCase
{
    use RefreshDatabase;

    private function admin(): User
    {
        return User::factory()->create(['email' => 'admin@example.com', 'is_admin' => true]);
    }

    private function node(array $overrides = []): Node
    {
        return Node::create(array_merge([
            'name' => 'edge-node',
            'agent_url' => 'http://127.0.0.1:9090',
            'agent_token' => str_repeat('a', 48),
            'status' => 'online',
            'roles' => ['web', 'general'],
            'labels' => ['public_ip' => '203.0.113.42'],
            'hostname' => 'edge-node',
            'last_heartbeat_at' => now(),
        ], $overrides));
    }

    private function projectPayload(array $overrides = []): array
    {
        return array_merge([
            'name' => 'Shop Frontend',
            'type' => 'application',
            'runtime' => 'static',
            'deployment_method' => 'zip',
            'port' => 8080,
            'health_path' => '/',
            'cpu_limit' => 0.5,
            'memory_limit_mb' => 256,
            'storage_limit_mb' => 512,
        ], $overrides);
    }

    public function test_project_can_close_direct_host_port_and_omits_it_from_container_spec(): void
    {
        Sanctum::actingAs($this->admin());
        $node = $this->node();

        $created = $this->postJson('/api/projects', $this->projectPayload([
            'node_id' => $node->id,
            'expose_host_port' => false,
        ]))->assertCreated();

        $created->assertJsonPath('data.expose_host_port', false)
            ->assertJsonPath('data.host_port', null)
            ->assertJsonPath('data.direct_url', null);

        $project = Project::with(['environmentVariables', 'domains', 'node'])->findOrFail($created->json('data.id'));
        $deployment = ProjectDeployment::create([
            'project_id' => $project->id,
            'number' => 1,
            'status' => 'queued',
        ]);

        $service = app(DeploymentService::class);
        $method = new \ReflectionMethod($service, 'containerSpec');
        $method->setAccessible(true);
        $spec = $method->invoke($service, $project, $node, $deployment, 'static', 'nginx:1.27-alpine', null, [], null);

        $this->assertNull($spec['ports'][0]['host']);
        $this->assertSame(8080, $spec['ports'][0]['container']);
    }

    public function test_toggling_expose_host_port_on_running_project_queues_routing_sync_and_reclaims_port(): void
    {
        Queue::fake();
        Sanctum::actingAs($this->admin());
        $node = $this->node();

        $created = $this->postJson('/api/projects', $this->projectPayload([
            'node_id' => $node->id,
            'host_port' => 18123,
        ]))->assertCreated();
        $project = Project::findOrFail($created->json('data.id'));
        $deployment = ProjectDeployment::create([
            'project_id' => $project->id,
            'number' => 1,
            'status' => 'success',
            'image_tag' => 'cp/shop-frontend:1',
            'container_name' => 'cp-shop-frontend-1',
        ]);
        $project->update([
            'status' => 'running',
            'desired_state' => 'running',
            'active_deployment_id' => $deployment->id,
        ]);

        // Closing direct port hides direct_url and queues a sync_routing job.
        $closed = $this->patchJson("/api/projects/{$project->id}", ['expose_host_port' => false])->assertOk();
        $closed->assertJsonPath('data.expose_host_port', false)
            ->assertJsonPath('data.direct_url', null);

        $this->assertTrue(
            DeploymentJob::where('project_id', $project->id)->where('type', 'sync_routing')->exists()
        );

        // Because port 18123 is closed on the first project, another project can now claim it.
        $second = $this->postJson('/api/projects', $this->projectPayload([
            'name' => 'Second App',
            'node_id' => $node->id,
            'host_port' => 18123,
        ]))->assertCreated();
        $second->assertJsonPath('data.host_port', 18123);

        // Re-enabling direct port on the first project automatically allocates a different free port.
        $reopened = $this->patchJson("/api/projects/{$project->id}", ['expose_host_port' => true])->assertOk();
        $reopened->assertJsonPath('data.expose_host_port', true);
        $this->assertNotNull($reopened->json('data.host_port'));
        $this->assertNotSame(18123, $reopened->json('data.host_port'));
        $this->assertStringContainsString('http://203.0.113.42:', (string) $reopened->json('data.direct_url'));
    }

    public function test_auto_domain_prefers_default_domain_and_falls_back_to_sslip_for_public_ipv4(): void
    {
        Sanctum::actingAs($this->admin());
        $node = $this->node();
        $settings = app(SettingsService::class);
        $domains = app(DomainService::class);

        $project = Project::create([
            'name' => 'My Blog',
            'slug' => 'my-blog',
            'type' => 'application',
            'runtime' => 'node',
            'deployment_method' => 'zip',
            'port' => 3000,
            'health_path' => '/',
            'node_id' => $node->id,
            'status' => 'running',
            'auto_domain' => true,
        ]);

        // Priority 1: configured default_domain
        $settings->set('default_domain', 'apps.example.com');
        $preview = $domains->previewAutoHost($project, $node);
        $this->assertSame('my-blog.apps.example.com', $preview['host']);
        $this->assertSame('default_domain', $preview['source']);

        $provisioned = $domains->provisionAutoDomain($project, $node, false, 'https', false);
        $this->assertNotNull($provisioned);
        $this->assertSame('my-blog.apps.example.com', $provisioned->host);
        $this->assertTrue($provisioned->ssl_enabled);
        $this->assertTrue($provisioned->redirect_https);
        $this->assertNotNull($provisioned->verified_at);
        $this->assertSame('active', $provisioned->status);
        $this->assertSame('pending', $provisioned->certificate?->status);

        // Subsequent non-forced call does not create duplicate domains.
        $this->assertNull($domains->provisionAutoDomain($project->fresh(), $node, false, 'https', false));

        // Priority 2: sslip.io fallback when default_domain is cleared
        $provisioned->delete();
        $settings->set('default_domain', null);
        $settings->set('auto_domain_sslip_fallback', true);

        $sslipPreview = $domains->previewAutoHost($project->fresh(), $node);
        $this->assertSame('my-blog.203-0-113-42.sslip.io', $sslipPreview['host']);
        $this->assertSame('sslip', $sslipPreview['source']);

        // Private/loopback IP never generates a broken sslip.io domain.
        $privateNode = $this->node(['name' => 'private-node', 'labels' => ['public_ip' => '192.168.1.10']]);
        $this->assertNull($domains->previewAutoHost($project->fresh(), $privateNode));

        // Disabling sslip.io fallback returns null when default_domain is unset.
        $settings->set('auto_domain_sslip_fallback', false);
        $this->assertNull($domains->previewAutoHost($project->fresh(), $node));
    }

    public function test_auto_domain_endpoint_supports_https_and_http_origin_modes(): void
    {
        Queue::fake();
        Sanctum::actingAs($this->admin());
        $node = $this->node();
        app(SettingsService::class)->set('default_domain', 'apps.example.com');

        $project = Project::create([
            'name' => 'Cloudflare App',
            'slug' => 'cf-app',
            'type' => 'application',
            'runtime' => 'node',
            'deployment_method' => 'zip',
            'port' => 3000,
            'health_path' => '/',
            'node_id' => $node->id,
            'status' => 'running',
            'desired_state' => 'running',
            'auto_domain' => true,
        ]);

        // HTTPS auto domain
        $https = $this->postJson("/api/projects/{$project->id}/auto-domain", ['protocol' => 'https'])
            ->assertCreated()
            ->assertJsonPath('data.host', 'cf-app.apps.example.com')
            ->assertJsonPath('data.ssl_enabled', true)
            ->assertJsonPath('data.redirect_https', true)
            ->assertJsonPath('data.status', 'active');

        // Second call in HTTP mode gets a unique hostname with SSL and HTTPS redirect disabled (no Cloudflare loop)
        $http = $this->postJson("/api/projects/{$project->id}/auto-domain", ['protocol' => 'http'])
            ->assertCreated()
            ->assertJsonPath('data.ssl_enabled', false)
            ->assertJsonPath('data.redirect_https', false)
            ->assertJsonPath('data.status', 'active');

        $this->assertNotSame($https->json('data.host'), $http->json('data.host'));
        $this->assertStringEndsWith('.apps.example.com', (string) $http->json('data.host'));
    }

    public function test_http_only_domain_forces_redirect_https_off_to_prevent_cloudflare_loops(): void
    {
        Sanctum::actingAs($this->admin());
        $node = $this->node();
        $project = Project::create([
            'name' => 'Proxy App',
            'slug' => 'proxy-app',
            'type' => 'application',
            'runtime' => 'static',
            'deployment_method' => 'zip',
            'port' => 8080,
            'health_path' => '/',
            'node_id' => $node->id,
            'status' => 'running',
        ]);

        $res = $this->postJson('/api/domains', [
            'project_id' => $project->id,
            'host' => 'proxy.example.com',
            'dns_mode' => 'manual',
            'ssl_enabled' => false,
            'redirect_https' => true,
        ])->assertCreated();

        $res->assertJsonPath('data.ssl_enabled', false)
            ->assertJsonPath('data.redirect_https', false);

        $domain = Domain::findOrFail($res->json('data.id'));
        $this->assertFalse($domain->ssl_enabled);
        $this->assertFalse($domain->redirect_https);
    }

    public function test_settings_endpoint_persists_auto_domain_toggles(): void
    {
        Sanctum::actingAs($this->admin());

        $this->putJson('/api/settings', [
            'default_domain' => 'apps.mycloud.io',
            'auto_domain_enabled' => false,
            'auto_domain_sslip_fallback' => false,
        ])->assertOk()
            ->assertJsonPath('data.settings.default_domain', 'apps.mycloud.io')
            ->assertJsonPath('data.settings.auto_domain_enabled', false)
            ->assertJsonPath('data.settings.auto_domain_sslip_fallback', false);
    }
}
