<?php

namespace Tests\Feature;

use App\Models\Domain;
use App\Models\Node;
use App\Models\Project;
use App\Models\SslCertificate;
use App\Models\User;
use App\Services\DomainService;
use App\Services\RuntimeService;
use App\Services\SourceManager;
use App\Services\TraefikService;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Http;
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
        // Dedicated HTTP router redirects to HTTPS and points at the same service.
        $this->assertSame('web', $labels["traefik.http.routers.{$router}-http.entrypoints"]);
        $this->assertSame("{$router}-svc", $labels["traefik.http.routers.{$router}-http.service"]);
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

    public function test_sync_certificates_marks_domain_active_when_traefik_has_matching_certificate(): void
    {
        $node = Node::create([
            'name' => 'cert-node', 'agent_url' => 'http://127.0.0.1:9090', 'agent_token' => str_repeat('c', 48),
            'status' => 'online', 'roles' => ['web'], 'labels' => [], 'last_heartbeat_at' => now(),
        ]);
        Http::fake([
            '*/v1/traefik/certificates' => Http::response(['data' => ['certificates' => [[
                'resolver' => 'letsencrypt',
                'main' => 'shop.demo-panel.com',
                'domains' => ['shop.demo-panel.com', 'www.demo-panel.com'],
                'issuer' => "CN=R11, O=Let's Encrypt",
                'valid_from' => now()->subDay()->toIso8601String(),
                'valid_to' => now()->addDays(60)->toIso8601String(),
            ]]]]),
        ]);

        $project = $this->project();
        $project->update(['node_id' => $node->id]);
        $domain = Domain::create([
            'project_id' => $project->id, 'host' => 'shop.demo-panel.com', 'type' => 'custom', 'target_port' => 3000,
            'ssl_enabled' => true, 'redirect_https' => true, 'status' => 'active', 'dns_mode' => 'manual',
            'verified_at' => now(), 'verification_token' => 'tok',
        ]);

        $summary = app(DomainService::class)->syncCertificates();

        $this->assertSame(1, $summary['active']);
        $cert = $domain->certificate()->firstOrFail();
        $this->assertSame('active', $cert->status);
        $this->assertSame("Let's Encrypt", $cert->issuer);
        $this->assertNull($cert->error_message);
    }

    public function test_acme_defaults_never_use_reserved_example_email_addresses(): void
    {
        $compose = (string) file_get_contents(base_path('../../docker-compose.yml'));
        $this->assertStringContainsString('--certificatesresolvers.letsencrypt.acme.email=${ACME_EMAIL:-}', $compose);
        $this->assertStringContainsString('--certificatesresolvers.cloudflare.acme.email=${ACME_EMAIL:-}', $compose);
        $this->assertStringNotContainsString('acme.email=${ACME_EMAIL:-admin@example.com}', $compose);

        $agentInstaller = (string) file_get_contents(base_path('../../infrastructure/cloud-init/install-agent.sh'));
        $this->assertStringNotContainsString('acme.email=${ACME_EMAIL:-admin@example.com}', $agentInstaller);

        $envExample = (string) file_get_contents(base_path('../../.env.example'));
        $this->assertMatchesRegularExpression('/^ACME_EMAIL=\s*$/m', $envExample);
    }

    public function test_sync_certificates_does_not_downgrade_active_certificate_when_traefik_lookup_fails(): void
    {
        $node = Node::create([
            'name' => 'cert-node', 'agent_url' => 'http://127.0.0.1:9090', 'agent_token' => str_repeat('c', 48),
            'status' => 'online', 'roles' => ['web'], 'labels' => [], 'last_heartbeat_at' => now(),
        ]);
        Http::fake([
            '*/v1/traefik/certificates' => Http::response(['data' => [
                'certificates' => [],
                'warning' => 'Traefik container cp-traefik was not found',
            ]]),
        ]);

        $project = $this->project();
        $project->update(['node_id' => $node->id]);
        $domain = Domain::create([
            'project_id' => $project->id, 'host' => 'shop.demo-panel.com', 'type' => 'custom', 'target_port' => 3000,
            'ssl_enabled' => true, 'redirect_https' => true, 'status' => 'active', 'dns_mode' => 'manual',
            'verified_at' => now(), 'verification_token' => 'tok',
        ]);
        SslCertificate::create([
            'domain_id' => $domain->id, 'project_id' => $project->id, 'primary_domain' => $domain->host,
            'domains' => [$domain->host], 'issuer' => "Let's Encrypt", 'status' => 'active',
            'issued_at' => now()->subDays(10), 'expires_at' => now()->addDays(60), 'renewal_status' => 'idle',
        ]);

        $summary = app(DomainService::class)->syncCertificates();

        $this->assertSame(1, $summary['active']);
        $this->assertSame(0, $summary['pending']);
        $cert = $domain->certificate()->firstOrFail();
        $this->assertSame('active', $cert->status);
        $this->assertStringContainsString('Traefik container cp-traefik was not found', (string) $cert->error_message);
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

    public function test_domain_can_be_paused_and_resumed_without_deletion(): void
    {
        Sanctum::actingAs(User::factory()->create(['is_admin' => true]));
        $project = $this->project();
        $domain = Domain::create([
            'project_id' => $project->id, 'host' => 'pause.localhost', 'type' => 'subdomain', 'target_port' => 3000,
            'ssl_enabled' => false, 'status' => 'active', 'dns_mode' => 'manual', 'verified_at' => now(),
        ]);

        $this->postJson("/api/domains/{$domain->id}/toggle", ['enabled' => false])
            ->assertOk()
            ->assertJsonPath('data.status', 'disabled');

        $this->postJson("/api/domains/{$domain->id}/toggle", ['enabled' => true])
            ->assertOk()
            ->assertJsonPath('data.status', 'active');
    }

    public function test_internal_domain_ssl_issue_reports_internal_status(): void
    {
        Sanctum::actingAs(User::factory()->create(['is_admin' => true]));
        $project = $this->project();
        $domain = Domain::create([
            'project_id' => $project->id, 'host' => 'dev.localhost', 'type' => 'subdomain', 'target_port' => 3000,
            'ssl_enabled' => true, 'status' => 'active', 'dns_mode' => 'manual', 'verified_at' => now(),
        ]);

        $this->postJson("/api/domains/{$domain->id}/ssl/issue")
            ->assertOk()
            ->assertJsonPath('data.certificate.status', 'internal');
    }

    public function test_basic_auth_requires_credentials_and_encrypts_users_at_rest(): void
    {
        Sanctum::actingAs(User::factory()->create(['is_admin' => true]));
        $project = $this->project();
        $domain = Domain::create([
            'project_id' => $project->id, 'host' => 'secure.example.com', 'type' => 'custom', 'target_port' => 3000,
            'ssl_enabled' => true, 'status' => 'active', 'dns_mode' => 'manual', 'verified_at' => now(),
        ]);

        $this->patchJson("/api/domains/{$domain->id}", ['basic_auth_enabled' => true])
            ->assertStatus(422)
            ->assertJsonValidationErrors('basic_auth_password');
        $domain->refresh();
        $this->assertFalse($domain->basic_auth_enabled);

        $this->patchJson("/api/domains/{$domain->id}", ['basic_auth_username' => 'admin'])
            ->assertStatus(422)
            ->assertJsonValidationErrors('basic_auth_password');

        $this->patchJson("/api/domains/{$domain->id}", [
            'basic_auth_enabled' => true,
            'basic_auth_username' => 'admin',
            'basic_auth_password' => 'Sup3rSecret!',
        ])->assertOk()->assertJsonPath('data.basic_auth_enabled', true);

        $domain->refresh();
        $this->assertTrue($domain->basic_auth_enabled);
        $this->assertStringStartsWith('admin:$2y$', (string) $domain->basic_auth_users);
        $this->assertStringNotContainsString('Sup3rSecret!', (string) $domain->basic_auth_users);
        $this->assertArrayNotHasKey('basic_auth_users', $domain->toArray());

        $raw = (string) DB::table('domains')->where('id', $domain->id)->value('basic_auth_users');
        $this->assertStringNotContainsString('admin:', $raw);
        $this->assertStringNotContainsString('Sup3rSecret!', $raw);
    }

    public function test_custom_ssl_validates_certificate_hostname_and_encrypts_private_key(): void
    {
        if (! function_exists('openssl_pkey_new')) {
            $this->markTestSkipped('OpenSSL PHP extension is required for certificate generation.');
        }
        Sanctum::actingAs(User::factory()->create(['is_admin' => true]));
        $project = $this->project();
        $domain = Domain::create([
            'project_id' => $project->id, 'host' => 'secure.example.com', 'type' => 'custom', 'target_port' => 3000,
            'ssl_enabled' => false, 'status' => 'active', 'dns_mode' => 'manual', 'verified_at' => now(),
        ]);

        $certFor = function (string $commonName): array {
            $key = openssl_pkey_new(['private_key_bits' => 2048, 'private_key_type' => OPENSSL_KEYTYPE_RSA]);
            if ($key === false) {
                return ['', ''];
            }
            $csr = openssl_csr_new(['commonName' => $commonName], $key, ['digest_alg' => 'sha256']);
            $cert = $csr !== false ? openssl_csr_sign($csr, null, $key, 30, ['digest_alg' => 'sha256']) : false;
            if ($cert === false) {
                return ['', ''];
            }
            openssl_x509_export($cert, $certPem);
            openssl_pkey_export($key, $keyPem);

            return [(string) $certPem, (string) $keyPem];
        };

        [$wrongCert, $wrongKey] = $certFor('other.example.com');
        if ($wrongCert === '') {
            $this->markTestSkipped('Unable to generate test certificates with OpenSSL.');
        }
        $this->postJson("/api/domains/{$domain->id}/custom-ssl", [
            'certificate' => $wrongCert,
            'private_key' => $wrongKey,
        ])->assertStatus(422)->assertJsonValidationErrors('certificate');
        $this->assertFalse($domain->fresh()->has_custom_ssl);

        [$matchingCert, $matchingKey] = $certFor('secure.example.com');
        $this->postJson("/api/domains/{$domain->id}/custom-ssl", [
            'certificate' => $matchingCert,
            'private_key' => $matchingKey,
        ])->assertOk()->assertJsonPath('data.has_custom_ssl', true);

        $domain->refresh();
        $this->assertTrue($domain->has_custom_ssl);
        $rawCert = (string) DB::table('domains')->where('id', $domain->id)->value('custom_ssl_cert');
        $rawKey = (string) DB::table('domains')->where('id', $domain->id)->value('custom_ssl_key');
        $this->assertStringNotContainsString('BEGIN CERTIFICATE', $rawCert);
        $this->assertStringNotContainsString('BEGIN PRIVATE KEY', $rawKey);
        $this->assertArrayNotHasKey('custom_ssl_key', $domain->toArray());
    }

    public function test_live_ssl_probe_refuses_loopback_private_hosts(): void
    {
        $project = $this->project();
        $domain = Domain::create([
            'project_id' => $project->id, 'host' => '127.0.0.1', 'type' => 'custom', 'target_port' => 3000,
            'ssl_enabled' => true, 'status' => 'active', 'dns_mode' => 'manual', 'verified_at' => now(),
        ]);

        $result = app(DomainService::class)->verifyLiveSsl($domain);

        $this->assertFalse($result['reachable']);
        $this->assertFalse($result['valid']);
        $this->assertStringContainsString('Refusing to probe', (string) $result['error']);
    }

    public function test_domain_aliases_and_proxy_routes_generate_traefik_labels_and_dynamic_yaml(): void
    {
        Sanctum::actingAs(User::factory()->create(['is_admin' => true]));
        $node = Node::create([
            'name' => 'web-node', 'agent_url' => 'http://127.0.0.1:9090', 'agent_token' => str_repeat('d', 48),
            'status' => 'online', 'roles' => ['web'], 'labels' => [], 'last_heartbeat_at' => now(),
        ]);
        Http::fake([
            '*/v1/traefik/dynamic/*' => Http::response(['data' => ['key' => 'cp-domain-test', 'removed' => false]]),
        ]);

        $project = $this->project();
        $project->update(['node_id' => $node->id]);
        $domain = Domain::create([
            'project_id' => $project->id,
            'host' => 'ksnrscanner.com',
            'type' => 'custom',
            'target_port' => 8080,
            'ssl_enabled' => true,
            'redirect_https' => true,
            'status' => 'active',
            'dns_mode' => 'manual',
            'verified_at' => now(),
        ]);

        $this->patchJson("/api/domains/{$domain->id}", [
            'aliases' => ['www.ksnrscanner.com'],
            'proxy_routes' => [[
                'path' => '/api/',
                'target' => 'http://167.254.241.39:50295',
                'read_timeout' => 120,
                'strip_prefix' => false,
                'pass_host_header' => true,
            ]],
            'custom_headers' => ['Access-Control-Allow-Origin' => '*'],
        ])->assertOk()
            ->assertJsonPath('data.aliases.0', 'www.ksnrscanner.com')
            ->assertJsonPath('data.proxy_routes.0.path', '/api/')
            ->assertJsonPath('data.proxy_routes.0.target', 'http://167.254.241.39:50295')
            ->assertJsonPath('data.proxy_routes.0.read_timeout', 120);

        $domain->refresh();
        $traefik = app(TraefikService::class);
        $labels = $traefik->labelsForProject($project, collect([$domain]));
        $router = $traefik->routerName($domain);
        $this->assertSame('(Host(`ksnrscanner.com`) || Host(`www.ksnrscanner.com`))', $labels["traefik.http.routers.{$router}.rule"]);

        $yaml = (string) $traefik->dynamicConfigForDomain($domain);
        $this->assertStringContainsString('(Host(`ksnrscanner.com`) || Host(`www.ksnrscanner.com`)) && PathPrefix(`/api/`)', $yaml);
        $this->assertStringContainsString('http://167.254.241.39:50295', $yaml);
        $this->assertStringContainsString('responseHeaderTimeout: 120s', $yaml);
        $this->assertStringContainsString('certResolver: letsencrypt', $yaml);

        Http::assertSent(fn ($req) => $req->method() === 'PUT' && str_contains($req->url(), '/v1/traefik/dynamic/cp-domain-'.$domain->id));
    }

    public function test_custom_ssl_import_syncs_to_traefik_and_switches_back_to_letsencrypt(): void
    {
        if (! function_exists('openssl_pkey_new')) {
            $this->markTestSkipped('OpenSSL PHP extension is required.');
        }
        Sanctum::actingAs(User::factory()->create(['is_admin' => true]));
        $node = Node::create([
            'name' => 'ssl-node', 'agent_url' => 'http://127.0.0.1:9090', 'agent_token' => str_repeat('s', 48),
            'status' => 'online', 'roles' => ['web'], 'labels' => [], 'last_heartbeat_at' => now(),
        ]);
        Http::fake([
            '*/v1/traefik/dynamic/*' => Http::response(['data' => ['key' => 'cp-domain-ssl', 'removed' => false]]),
            '*/v1/traefik/certificates' => Http::response(['data' => ['certificates' => []]]),
        ]);

        $project = $this->project();
        $project->update(['node_id' => $node->id]);
        $domain = Domain::create([
            'project_id' => $project->id,
            'host' => 'ksnrscanner.com',
            'type' => 'custom',
            'target_port' => 8080,
            'ssl_enabled' => true,
            'redirect_https' => true,
            'status' => 'active',
            'dns_mode' => 'manual',
            'verified_at' => now(),
        ]);

        $tmpCnf = tempnam(sys_get_temp_dir(), 'cp-openssl-');
        file_put_contents($tmpCnf, "[req]\ndistinguished_name=dn\n[dn]\n");
        $sslOpts = ['config' => $tmpCnf, 'digest_alg' => 'sha256', 'private_key_bits' => 2048, 'private_key_type' => OPENSSL_KEYTYPE_RSA];
        try {
            $key = openssl_pkey_new($sslOpts);
            $csr = $key !== false ? openssl_csr_new(['commonName' => 'ksnrscanner.com'], $key, $sslOpts) : false;
            $cert = $csr !== false ? openssl_csr_sign($csr, null, $key, 30, $sslOpts) : false;
            if ($cert === false) {
                $this->markTestSkipped('Unable to generate test certificates with OpenSSL.');
            }
            openssl_x509_export($cert, $certPem);
            openssl_pkey_export($key, $keyPem, null, $sslOpts);
        } finally {
            @unlink($tmpCnf);
        }

        $this->postJson("/api/domains/{$domain->id}/custom-ssl", [
            'certificate' => (string) $certPem,
            'private_key' => (string) $keyPem,
        ])->assertOk()->assertJsonPath('data.has_custom_ssl', true);

        $domain->refresh();
        $yaml = (string) app(TraefikService::class)->dynamicConfigForDomain($domain);
        $this->assertStringContainsString('/etc/traefik/dynamic/certs/cp-domain-'.$domain->id.'.crt', $yaml);
        $this->assertStringContainsString('/etc/traefik/dynamic/certs/cp-domain-'.$domain->id.'.key', $yaml);

        Http::assertSent(fn ($req) => $req->method() === 'PUT'
            && str_contains($req->url(), '/v1/traefik/dynamic/cp-domain-'.$domain->id)
            && str_contains((string) ($req['cert_pem'] ?? ''), 'BEGIN CERTIFICATE'));

        // Switch back to Let's Encrypt in one click.
        $this->postJson("/api/domains/{$domain->id}/ssl/issue", ['use_letsencrypt' => true])
            ->assertOk()
            ->assertJsonPath('data.domain.has_custom_ssl', false);

        $this->assertFalse($domain->fresh()->has_custom_ssl);
        Http::assertSent(fn ($req) => $req->method() === 'DELETE'
            && str_contains($req->url(), '/v1/traefik/dynamic/cp-domain-'.$domain->id));
    }

    public function test_runtime_service_adapts_cloudpanel_nginx_server_block_and_locations(): void
    {
        $this->seed(\Database\Seeders\RuntimeTemplateSeeder::class);
        $tmp = sys_get_temp_dir().DIRECTORY_SEPARATOR.'cp-nginx-vhost-'.bin2hex(random_bytes(5));
        mkdir($tmp, 0775, true);
        file_put_contents($tmp.'/index.html', '<h1>SPA</h1>');

        try {
            $project = Project::create([
                'name' => 'Scanner UI',
                'slug' => 'scanner-ui',
                'type' => 'static',
                'runtime' => 'static',
                'deployment_method' => 'zip',
                'port' => 8080,
                'status' => 'draft',
                'build_config' => [
                    'custom_nginx_config' => <<<'NGINX'
server {
  listen 80;
  listen [::]:80;
  listen 443 ssl http2;
  listen [::]:443 ssl http2;
  {{ssl_certificate_key}}
  {{ssl_certificate}}
  server_name ksnrscanner.com www.ksnrscanner.com;
  {{root}}

  if ($scheme != "https") {
    rewrite ^ https://$host$request_uri permanent;
  }

  index index.html;

  location ^~ /api/ {
    proxy_pass http://167.254.241.39:50295;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_read_timeout 120s;
  }

  location / {
    try_files $uri $uri/ /index.html;
  }
}
NGINX,
                ],
            ]);

            app(RuntimeService::class)->render($project, 'static', $tmp, []);
            $conf = (string) file_get_contents($tmp.'/.cloud-panel/nginx-static.conf');

            $this->assertStringContainsString('listen 8080;', $conf);
            $this->assertStringContainsString('listen [::]:8080;', $conf);
            $this->assertStringNotContainsString('443 ssl', $conf);
            $this->assertStringNotContainsString('{{ssl_certificate}}', $conf);
            $this->assertStringNotContainsString('$scheme != "https"', $conf);
            $this->assertStringContainsString('root /usr/share/nginx/html;', $conf);
            $this->assertStringContainsString('proxy_pass http://167.254.241.39:50295;', $conf);
            $this->assertStringContainsString('try_files $uri $uri/ /index.html;', $conf);
        } finally {
            \Illuminate\Support\Facades\File::deleteDirectory($tmp);
        }
    }

    public function test_sync_certificates_preserves_issuing_status_and_does_not_downgrade_on_parse_error(): void
    {
        $node = Node::create([
            'name' => 'cert-node', 'agent_url' => 'http://127.0.0.1:9090', 'agent_token' => str_repeat('d', 48),
            'status' => 'online', 'roles' => ['web'], 'labels' => [], 'last_heartbeat_at' => now(),
        ]);
        Http::fake([
            '*/v1/traefik/certificates' => Http::response(['data' => [
                'certificates' => [[
                    'resolver' => 'letsencrypt',
                    'main' => 'active.demo-panel.com',
                    'domains' => ['active.demo-panel.com'],
                    'error' => 'asn1 parse error',
                ]],
            ]]),
        ]);

        $project = $this->project();
        $project->update(['node_id' => $node->id]);

        $activeDomain = Domain::create([
            'project_id' => $project->id, 'host' => 'active.demo-panel.com', 'type' => 'custom', 'target_port' => 3000,
            'ssl_enabled' => true, 'redirect_https' => true, 'status' => 'active', 'dns_mode' => 'manual',
            'verified_at' => now(), 'verification_token' => 'tok1',
        ]);
        SslCertificate::create([
            'domain_id' => $activeDomain->id, 'project_id' => $project->id, 'primary_domain' => $activeDomain->host,
            'domains' => [$activeDomain->host], 'issuer' => "Let's Encrypt", 'status' => 'active',
            'issued_at' => now()->subDays(5), 'expires_at' => now()->addDays(60), 'renewal_status' => 'idle',
        ]);

        $issuingDomain = Domain::create([
            'project_id' => $project->id, 'host' => 'new.demo-panel.com', 'type' => 'custom', 'target_port' => 3000,
            'ssl_enabled' => true, 'redirect_https' => true, 'status' => 'active', 'dns_mode' => 'manual',
            'verified_at' => now(), 'verification_token' => 'tok2',
        ]);
        SslCertificate::create([
            'domain_id' => $issuingDomain->id, 'project_id' => $project->id, 'primary_domain' => $issuingDomain->host,
            'domains' => [$issuingDomain->host], 'status' => 'issuing', 'renewal_status' => 'renewing',
        ]);

        $summary = app(DomainService::class)->syncCertificates();

        $this->assertNotEmpty($summary['errors']);
        $this->assertSame('active', $activeDomain->certificate()->firstOrFail()->status);
        $this->assertSame('issuing', $issuingDomain->certificate()->firstOrFail()->status);
    }
}
