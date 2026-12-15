<?php

namespace Tests\Feature;

use App\Models\Domain;
use App\Models\Project;
use App\Models\User;
use App\Services\DomainService;
use App\Services\RuntimeService;
use App\Services\SourceManager;
use App\Services\TraefikService;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;

class DomainRoutingTest extends TestCase
{
    use RefreshDatabase;

    private function project(): Project
    {
        return Project::create([
            'name' => 'Routing Test', 'slug' => 'routing-test', 'type' => 'application', 'runtime' => 'node',
            'deployment_method' => 'zip', 'port' => 3000, 'health_path' => '/health', 'status' => 'running',
        ]);
    }

    public function test_public_domain_generates_https_router_with_traefik_labels(): void
    {
        $project = $this->project();
        $domain = Domain::create([
            'project_id' => $project->id, 'host' => 'app.example.com', 'type' => 'custom', 'target_port' => 3000,
            'ssl_enabled' => true, 'redirect_https' => true, 'status' => 'active', 'dns_mode' => 'manual',
        ]);
        $labels = app(TraefikService::class)->labelsForProject($project, collect([$domain]));
        $router = app(TraefikService::class)->routerName($domain);

        $this->assertSame('true', $labels['traefik.enable']);
        $this->assertSame('Host(`app.example.com`)', $labels["traefik.http.routers.{$router}.rule"]);
        $this->assertSame('websecure', $labels["traefik.http.routers.{$router}.entrypoints"]);
        $this->assertSame('letsencrypt', $labels["traefik.http.routers.{$router}.tls.certresolver"]);
        $this->assertSame('3000', $labels["traefik.http.services.{$router}-svc.loadbalancer.server.port"]);
        $this->assertSame('/health', $labels["traefik.http.services.{$router}-svc.loadbalancer.healthcheck.path"]);
        // Dedicated HTTP router redirects to HTTPS.
        $this->assertSame('web', $labels["traefik.http.routers.{$router}-http.entrypoints"]);
        $this->assertSame("{$router}-https", $labels["traefik.http.routers.{$router}-http.middlewares"]);
        $this->assertSame('https', $labels["traefik.http.middlewares.{$router}-https.redirectscheme.scheme"]);
    }

    public function test_internal_development_domain_never_requests_public_certificate(): void
    {
        $project = $this->project();
        $domain = Domain::create([
            'project_id' => $project->id, 'host' => 'app.localhost', 'type' => 'subdomain', 'target_port' => 3000,
            'ssl_enabled' => true, 'redirect_https' => true, 'status' => 'active', 'dns_mode' => 'manual',
        ]);
        $service = app(TraefikService::class);
        $this->assertTrue($service->isInternalHost('app.localhost'));
        $this->assertTrue($service->isInternalHost('api.dev.internal'));
        $this->assertFalse($service->isInternalHost('app.example.com'));
        $labels = $service->labelsForProject($project, collect([$domain]));
        $router = $service->routerName($domain);
        $this->assertSame('web', $labels["traefik.http.routers.{$router}.entrypoints"]);
        $this->assertSame('false', $labels["traefik.http.routers.{$router}.tls"]);
        $this->assertArrayNotHasKey("traefik.http.routers.{$router}.tls.certresolver", $labels);
    }

    public function test_wildcard_domain_uses_cloudflare_dns_challenge_resolver(): void
    {
        $project = $this->project();
        $domain = Domain::create([
            'project_id' => $project->id, 'host' => '*.example.com', 'type' => 'wildcard', 'target_port' => 3000,
            'ssl_enabled' => true, 'redirect_https' => true, 'status' => 'active', 'dns_mode' => 'manual',
        ]);
        $service = app(TraefikService::class);
        $labels = $service->labelsForProject($project, collect([$domain]));
        $router = $service->routerName($domain);
        $this->assertSame('cloudflare', $labels["traefik.http.routers.{$router}.tls.certresolver"]);
        $this->assertSame('*.example.com', $labels["traefik.http.routers.{$router}.tls.domains[0].sans"]);
    }

    public function test_redirect_only_domain_uses_redirect_middleware(): void
    {
        $project = $this->project();
        $domain = Domain::create([
            'project_id' => $project->id, 'host' => 'old.example.com', 'type' => 'alias', 'target_port' => 3000,
            'ssl_enabled' => true, 'redirect_to' => 'https://new.example.com', 'status' => 'active',
        ]);
        $service = app(TraefikService::class);
        $labels = $service->labelsForProject($project, collect([$domain]));
        $router = $service->routerName($domain);
        $this->assertSame("{$router}-redirect", $labels["traefik.http.routers.{$router}.middlewares"]);
        $this->assertSame('https://new.example.com${1}', $labels["traefik.http.middlewares.{$router}-redirect.redirectregex.replacement"]);
    }

    public function test_routing_record_pointing_at_server_is_enough_to_verify_manual_domain(): void
    {
        $service = app(DomainService::class);
        $this->assertTrue($service->routingMatchesTarget([
            'expected' => '203.0.113.10', 'observed' => ['203.0.113.10'], 'routing_ok' => true, 'wildcard' => false,
        ]));
        $this->assertFalse($service->routingMatchesTarget([
            'expected' => '203.0.113.10', 'observed' => [], 'routing_ok' => false, 'wildcard' => false,
        ]));
        $this->assertFalse($service->routingMatchesTarget([
            'expected' => '203.0.113.10', 'observed' => ['203.0.113.10'], 'routing_ok' => true, 'wildcard' => true,
        ]));
        $this->assertFalse($service->routingMatchesTarget([
            'expected' => null, 'observed' => [], 'routing_ok' => true, 'wildcard' => false,
        ]));
    }

    public function test_vhost_options_generate_path_prefix_header_and_port_labels(): void
    {
        $project = $this->project();
        $domain = Domain::create([
            'project_id' => $project->id, 'host' => 'app.example.com', 'type' => 'custom', 'target_port' => 8080,
            'ssl_enabled' => true, 'redirect_https' => true, 'path_prefix' => '/api', 'status' => 'active', 'dns_mode' => 'manual',
            'custom_headers' => ['X-Frame-Options' => 'DENY', 'X-Content-Type-Options' => 'nosniff'],
        ]);
        $service = app(TraefikService::class);
        $labels = $service->labelsForProject($project, collect([$domain]));
        $router = $service->routerName($domain);
        $this->assertSame('Host(`app.example.com`) && PathPrefix(`/api`)', $labels["traefik.http.routers.{$router}.rule"]);
        $this->assertSame('8080', $labels["traefik.http.services.{$router}-svc.loadbalancer.server.port"]);
        $this->assertSame("{$router}-https,{$router}-headers", $labels["traefik.http.routers.{$router}.middlewares"]);
        $this->assertSame('DENY', $labels["traefik.http.middlewares.{$router}-headers.headers.customresponseheaders.X-Frame-Options"]);
    }

    public function test_domain_vhost_can_be_edited_and_https_toggled(): void
    {
        Sanctum::actingAs(User::factory()->create(['is_admin' => true]));
        $project = $this->project();
        $domain = Domain::create([
            'project_id' => $project->id, 'host' => 'vhost.localhost', 'type' => 'subdomain', 'target_port' => 3000,
            'ssl_enabled' => true, 'redirect_https' => true, 'status' => 'active', 'dns_mode' => 'manual',
            'verified_at' => now(), 'verification_token' => 'abc123', 'dns_target' => '203.0.113.10',
        ]);
        app(DomainService::class)->refreshCertificate($domain);
        $this->assertNotNull($domain->certificate()->first());

        $response = $this->patchJson("/api/domains/{$domain->id}", [
            'target_port' => 8080,
            'path_prefix' => '/app',
            'redirect_https' => false,
            'ssl_enabled' => false,
            'redirect_to' => 'https://elsewhere.example.com',
            'health_path' => '/healthz',
            'custom_headers' => ['X-Custom' => 'yes'],
        ]);
        $response->assertOk();
        $domain->refresh();
        $this->assertSame(8080, $domain->target_port);
        $this->assertSame('/app', $domain->path_prefix);
        $this->assertFalse($domain->redirect_https);
        $this->assertFalse($domain->ssl_enabled);
        $this->assertSame('https://elsewhere.example.com', $domain->redirect_to);
        $this->assertSame('/healthz', $domain->health_path);
        $this->assertSame(['X-Custom' => 'yes'], $domain->custom_headers);
        $this->assertNull($domain->certificate()->first());
    }

    public function test_certificate_host_matching_supports_wildcards(): void
    {
        $service = app(DomainService::class);
        $this->assertTrue($service->hostMatchesCertificate('app.example.com', '*.example.com'));
        $this->assertFalse($service->hostMatchesCertificate('deep.app.example.com', '*.example.com'));
        $this->assertTrue($service->hostMatchesCertificate('example.com', 'example.com'));
        $this->assertFalse($service->hostMatchesCertificate('evil-example.com', '*.example.com'));
    }

    public function test_pending_domain_verification_fails_when_dns_records_are_missing(): void
    {
        Sanctum::actingAs(User::factory()->create(['is_admin' => true]));
        $project = $this->project();
        $domain = Domain::create([
            'project_id' => $project->id, 'host' => 'unverified.example.org', 'type' => 'custom', 'target_port' => 3000,
            'ssl_enabled' => true, 'status' => 'pending', 'dns_mode' => 'manual', 'verification_token' => 'token123', 'dns_target' => '203.0.113.10',
        ]);
        $this->postJson("/api/domains/{$domain->id}/verify")->assertStatus(422);
        $domain->refresh();
        $this->assertNull($domain->verified_at);
        $this->assertNotSame('active', $domain->status);
        $this->assertDatabaseHas('alerts', ['type' => 'domain_verification_failed', 'status' => 'open']);
    }

    public function test_source_manager_rejects_zip_path_traversal(): void
    {
        $tmp = sys_get_temp_dir().DIRECTORY_SEPARATOR.'cp-test-'.bin2hex(random_bytes(4));
        mkdir($tmp, 0775, true);
        $zipPath = $tmp.DIRECTORY_SEPARATOR.'evil.zip';
        $zip = new \ZipArchive();
        $zip->open($zipPath, \ZipArchive::CREATE | \ZipArchive::OVERWRITE);
        $zip->addFromString('../escaped.txt', 'evil');
        $zip->close();
        $destination = $tmp.DIRECTORY_SEPARATOR.'out';
        mkdir($destination, 0775, true);
        try {
            app(SourceManager::class)->extractZip($zipPath, $destination);
            $this->fail('Expected path traversal archive to be rejected.');
        } catch (\App\Exceptions\OperationException $e) {
            $this->assertStringContainsString('unsafe path', $e->getMessage());
        }
        $this->assertFileDoesNotExist($tmp.DIRECTORY_SEPARATOR.'escaped.txt');
        $this->assertFileDoesNotExist($destination.DIRECTORY_SEPARATOR.'..'.DIRECTORY_SEPARATOR.'escaped.txt');
        @unlink($zipPath);
        @rmdir($destination);
        @rmdir($tmp);
    }

    public function test_runtime_detection_identifies_frameworks(): void
    {
        $service = app(RuntimeService::class);
        $tmp = sys_get_temp_dir().DIRECTORY_SEPARATOR.'cp-detect-'.bin2hex(random_bytes(4));
        mkdir($tmp.'/.', 0775, true);
        file_put_contents($tmp.'/index.html', '<html></html>');
        $this->assertSame('static', $service->detect($tmp)['runtime']);
        file_put_contents($tmp.'/package.json', json_encode(['dependencies' => ['next' => '15.0.0'], 'scripts' => ['build' => 'next build', 'start' => 'next start']]));
        $detected = $service->detect($tmp);
        $this->assertSame('next', $detected['runtime']);
        $this->assertSame('npm', $detected['package_manager']);
        array_map('unlink', glob($tmp.'/*') ?: []);
        @rmdir($tmp);
    }
}
