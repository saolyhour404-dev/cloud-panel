<?php

namespace Tests\Feature;

use App\Exceptions\OperationException;
use App\Models\Alert;
use App\Models\Domain;
use App\Models\Project;
use App\Models\User;
use App\Services\CloudflareService;
use App\Services\ProjectLifecycleService;
use App\Services\Security\SsrfGuard;
use App\Services\TotpService;
use App\Services\TraefikService;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;

class SecurityHardeningTest extends TestCase
{
    use RefreshDatabase;

    public function test_scoped_api_token_abilities_are_enforced(): void
    {
        $user = User::factory()->create(['email' => 'scoped@example.com', 'is_admin' => true]);
        $project = Project::create([
            'name' => 'Scoped Project',
            'slug' => 'scoped-project',
            'type' => 'application',
            'runtime' => 'node',
            'deployment_method' => 'zip',
            'port' => 3000,
            'health_path' => '/',
            'status' => 'draft',
        ]);

        // 1. Read-only token: GET works, mutating & sensitive endpoints return 403.
        $readToken = $user->createToken('reader', ['read'])->plainTextToken;
        $this->withToken($readToken)->getJson('/api/projects')->assertOk();
        $this->withToken($readToken)->postJson('/api/projects', ['name' => 'Nope', 'deployment_method' => 'zip'])->assertForbidden();
        $this->withToken($readToken)->postJson("/api/projects/{$project->id}/deploy")->assertForbidden();
        $this->withToken($readToken)->getJson("/api/projects/{$project->id}/environment/export")->assertForbidden();
        $this->withToken($readToken)->getJson('/api/tokens')->assertForbidden();

        // 2. Deploy token: GET & deploy routes pass ability check (422 no node, not 403), manage routes return 403.
        $this->app['auth']->forgetGuards();
        $deployToken = $user->createToken('deployer', ['deploy'])->plainTextToken;
        $this->withToken($deployToken)->getJson('/api/projects')->assertOk();
        $deployStatus = $this->withToken($deployToken)->postJson("/api/projects/{$project->id}/deploy")->status();
        $this->assertNotSame(403, $deployStatus);
        $this->withToken($deployToken)->deleteJson("/api/projects/{$project->id}")->assertForbidden();
        $this->withToken($deployToken)->postJson('/api/tokens', ['name' => 'escalate', 'abilities' => ['*']])->assertForbidden();

        // 3. Manage token: allowed to create projects and list tokens.
        $this->app['auth']->forgetGuards();
        $manageToken = $user->createToken('manager', ['manage'])->plainTextToken;
        $this->withToken($manageToken)->getJson('/api/tokens')->assertOk();
    }

    public function test_password_change_from_session_revokes_all_personal_access_tokens(): void
    {
        $user = User::factory()->create([
            'email' => 'pw@example.com',
            'password' => 'OldPassword#1234',
            'is_admin' => true,
        ]);
        $user->createToken('ci-token', ['*']);
        $this->assertSame(1, $user->tokens()->count());

        // Sanctum::actingAs simulates a session TransientToken (not a PersonalAccessToken).
        Sanctum::actingAs($user);
        $this->postJson('/api/auth/password', [
            'current_password' => 'OldPassword#1234',
            'password' => 'NewPassword#5678!',
            'password_confirmation' => 'NewPassword#5678!',
        ])->assertOk();

        $this->assertSame(0, $user->tokens()->count());
    }

    public function test_totp_code_cannot_be_replayed_within_window(): void
    {
        $totp = app(TotpService::class);
        $secret = $totp->generateSecret();
        $now = 1_700_000_000;
        // Generate valid code for $now using reflection on hotp
        $ref = new \ReflectionMethod($totp, 'hotp');
        $code = $ref->invoke($totp, $totp->base32Decode($secret), intdiv($now, 30));

        $this->assertTrue($totp->verify($secret, $code, 1, $now, 'user-1'));
        $this->assertFalse($totp->verify($secret, $code, 1, $now, 'user-1'), 'Replayed TOTP code must be rejected');
    }

    public function test_health_path_rejects_shell_metacharacters(): void
    {
        Sanctum::actingAs(User::factory()->create(['is_admin' => true]));

        foreach (['/health;id', '/health$(whoami)', '/health&curl', '/health\'test'] as $badPath) {
            $this->postJson('/api/projects', [
                'name' => 'Bad Health',
                'type' => 'application',
                'runtime' => 'node',
                'deployment_method' => 'zip',
                'port' => 3000,
                'health_path' => $badPath,
            ])->assertStatus(422)->assertJsonValidationErrors(['health_path']);
        }
    }

    public function test_ssrf_guard_blocks_cgnat_and_ipv6_ula(): void
    {
        $this->assertFalse(SsrfGuard::isPublicIp('100.64.0.1'));
        $this->assertFalse(SsrfGuard::isPublicIp('100.127.255.254'));
        $this->assertFalse(SsrfGuard::isPublicIp('fd00::1'));
        $this->assertFalse(SsrfGuard::isPublicIp('fe80::1'));
        $this->assertTrue(SsrfGuard::isPublicIp('1.1.1.1'));

        $this->expectException(OperationException::class);
        SsrfGuard::assertPublicUrl('http://100.64.0.5/metadata');
    }

    public function test_traefik_redirect_regex_and_https_basic_auth_isolation(): void
    {
        $project = Project::create([
            'name' => 'Traefik Sec',
            'slug' => 'traefik-sec',
            'type' => 'application',
            'runtime' => 'node',
            'deployment_method' => 'zip',
            'port' => 3000,
            'health_path' => '/health',
            'status' => 'running',
        ]);
        $traefik = app(TraefikService::class);

        // 1. Redirect regex has no PHP ~ delimiters and captures (/.*)?$
        $redirectDomain = Domain::create([
            'project_id' => $project->id,
            'host' => 'www.example.com',
            'type' => 'alias',
            'target_port' => 3000,
            'ssl_enabled' => true,
            'redirect_to' => 'https://example.com',
            'status' => 'active',
        ]);
        $rLabels = $traefik->labelsForProject($project, collect([$redirectDomain]));
        $rName = $traefik->routerName($redirectDomain);
        $this->assertSame('^https?://www\.example\.com(/.*)?$', $rLabels["traefik.http.middlewares.{$rName}-redirect.redirectregex.regex"]);
        $this->assertSame('web', $rLabels["traefik.http.routers.{$rName}-http.entrypoints"]);
        $this->assertSame('false', $rLabels["traefik.http.routers.{$rName}-http.tls"]);
        $this->assertSame('websecure', $rLabels["traefik.http.routers.{$rName}.entrypoints"]);
        $this->assertSame('true', $rLabels["traefik.http.routers.{$rName}.tls"]);

        // 2. Plaintext HTTP redirect router must NOT attach basic auth before HTTPS redirect.
        $authDomain = Domain::create([
            'project_id' => $project->id,
            'host' => 'secure.example.com',
            'type' => 'custom',
            'target_port' => 3000,
            'ssl_enabled' => true,
            'redirect_https' => true,
            'basic_auth_enabled' => true,
            'basic_auth_users' => 'admin:$2y$10$abcdef1234567890abcdef1234567890abcdef1234567890abcde',
            'status' => 'active',
        ]);
        $aLabels = $traefik->labelsForProject($project, collect([$authDomain]));
        $aName = $traefik->routerName($authDomain);
        $this->assertSame("{$aName}-https", $aLabels["traefik.http.routers.{$aName}-http.middlewares"]);
        $this->assertStringContainsString("{$aName}-auth", $aLabels["traefik.http.routers.{$aName}.middlewares"]);
    }

    public function test_cloudflare_wildcard_and_zone_suffix_normalization(): void
    {
        $cf = app(CloudflareService::class);
        $wild = $cf->normalizeRecord('example.com', ['type' => 'A', 'name' => '*', 'content' => '203.0.113.10']);
        $this->assertSame('*.example.com', $wild['name']);

        $similar = $cf->normalizeRecord('example.com', ['type' => 'A', 'name' => 'myexample.com', 'content' => '203.0.113.10']);
        $this->assertSame('myexample.com.example.com', $similar['name']);
    }

    public function test_deleting_one_project_does_not_resolve_other_projects_alerts(): void
    {
        $p1 = Project::create([
            'name' => 'Project One', 'slug' => 'project-one', 'type' => 'application',
            'runtime' => 'node', 'deployment_method' => 'zip', 'port' => 3000, 'status' => 'draft',
        ]);
        $p2 = Project::create([
            'name' => 'Project Two', 'slug' => 'project-two', 'type' => 'application',
            'runtime' => 'node', 'deployment_method' => 'zip', 'port' => 3000, 'status' => 'draft',
        ]);

        $a1 = Alert::create([
            'type' => 'deployment_failed', 'severity' => 'critical', 'title' => 'P1 failed',
            'message' => 'err', 'status' => 'open', 'alertable_type' => $p1->getMorphClass(), 'alertable_id' => $p1->id,
        ]);
        $a2 = Alert::create([
            'type' => 'deployment_failed', 'severity' => 'critical', 'title' => 'P2 failed',
            'message' => 'err', 'status' => 'open', 'alertable_type' => $p2->getMorphClass(), 'alertable_id' => $p2->id,
        ]);

        app(ProjectLifecycleService::class)->destroy($p1, false, true);

        $this->assertSame('resolved', $a1->fresh()->status);
        $this->assertSame('open', $a2->fresh()->status);
    }
}
