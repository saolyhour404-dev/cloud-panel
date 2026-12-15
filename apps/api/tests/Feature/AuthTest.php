<?php

namespace Tests\Feature;

use App\Models\User;
use App\Services\TotpService;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Hash;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;

class AuthTest extends TestCase
{
    use RefreshDatabase;

    private function admin(string $password = 'Secret!Password1'): User
    {
        return User::factory()->create([
            'email' => 'admin@example.com',
            'password' => Hash::make($password),
            'is_admin' => true,
        ]);
    }

    private function totpCode(string $secret): string
    {
        $totp = app(TotpService::class);
        $key = $totp->base32Decode($secret);
        $counter = intdiv(time(), 30);
        $hash = hash_hmac('sha1', pack('N*', 0).pack('N*', $counter), $key, true);
        $offset = ord($hash[19]) & 0x0F;
        $value = ((ord($hash[$offset]) & 0x7F) << 24) | ((ord($hash[$offset + 1]) & 0xFF) << 16) | ((ord($hash[$offset + 2]) & 0xFF) << 8) | (ord($hash[$offset + 3]) & 0xFF);

        return str_pad((string) ($value % 1000000), 6, '0', STR_PAD_LEFT);
    }

    public function test_private_registration_route_does_not_exist(): void
    {
        $this->postJson('/api/register', ['email' => 'x@example.com', 'password' => 'whatever'])->assertNotFound();
        $this->postJson('/register', [])->assertNotFound();
    }

    public function test_profile_requires_authentication(): void
    {
        $this->getJson('/api/auth/me')->assertUnauthorized();
        $this->getJson('/api/projects')->assertUnauthorized();
    }

    public function test_admin_can_login_with_session_and_fetch_profile(): void
    {
        $user = $this->admin();
        $response = $this->withHeaders(['Referer' => 'http://localhost:3000/', 'Origin' => 'http://localhost:3000'])
            ->postJson('/api/auth/login', ['email' => 'admin@example.com', 'password' => 'Secret!Password1']);
        $response->assertOk()->assertJsonPath('data.two_factor_required', false)->assertJsonPath('data.user.email', 'admin@example.com');
        $this->assertAuthenticatedAs($user, 'web');
        $this->assertDatabaseHas('activity_logs', ['action' => 'auth.login', 'user_id' => $user->id]);
    }

    public function test_wrong_credentials_are_rejected_and_rate_limited(): void
    {
        $this->admin();
        for ($i = 0; $i < 5; $i++) {
            $this->withHeaders(['Referer' => 'http://localhost:3000/', 'Origin' => 'http://localhost:3000'])
                ->postJson('/api/auth/login', ['email' => 'admin@example.com', 'password' => 'wrong-password'])
                ->assertStatus(422);
        }
        $this->withHeaders(['Referer' => 'http://localhost:3000/', 'Origin' => 'http://localhost:3000'])
            ->postJson('/api/auth/login', ['email' => 'admin@example.com', 'password' => 'Secret!Password1'])
            ->assertStatus(429);
    }

    public function test_non_admin_account_is_forbidden_everywhere(): void
    {
        $user = User::factory()->create(['is_admin' => false]);
        Sanctum::actingAs($user);
        $this->getJson('/api/projects')->assertForbidden();
    }

    public function test_two_factor_setup_enable_and_challenge_login(): void
    {
        $user = $this->admin();
        Sanctum::actingAs($user);
        $setup = $this->postJson('/api/auth/two-factor/setup')->assertOk()->json('data');
        $this->assertNotEmpty($setup['secret']);
        $this->assertCount(8, $setup['recovery_codes']);
        $this->postJson('/api/auth/two-factor/enable', ['code' => '000000'])->assertStatus(422);
        $this->postJson('/api/auth/two-factor/enable', ['code' => $this->totpCode($setup['secret'])])->assertOk()->assertJsonPath('data.two_factor_enabled', true);
        $this->assertTrue($user->fresh()->hasTwoFactorEnabled());

        // A new login must return a challenge instead of authenticating directly.
        $this->app['auth']->forgetGuards();
        $login = $this->withHeaders(['Referer' => 'http://localhost:3000/', 'Origin' => 'http://localhost:3000'])
            ->postJson('/api/auth/login', ['email' => 'admin@example.com', 'password' => 'Secret!Password1'])
            ->assertOk()->assertJsonPath('data.two_factor_required', true);
        $challenge = $login->json('data.challenge');
        $this->assertNotEmpty($challenge);

        $this->withHeaders(['Referer' => 'http://localhost:3000/', 'Origin' => 'http://localhost:3000'])
            ->postJson('/api/auth/two-factor-challenge', ['challenge' => $challenge, 'code' => '123456'])
            ->assertStatus(422);

        $this->app['auth']->forgetGuards();
        $this->withHeaders(['Referer' => 'http://localhost:3000/', 'Origin' => 'http://localhost:3000'])
            ->postJson('/api/auth/two-factor-challenge', ['challenge' => $challenge, 'code' => $this->totpCode($setup['secret'])])
            ->assertOk()->assertJsonPath('data.two_factor_required', false);
        $this->assertAuthenticatedAs($user->fresh(), 'web');
    }

    public function test_personal_api_token_can_access_api_without_csrf(): void
    {
        $user = $this->admin();
        $token = $user->createToken('cli-test', ['*'])->plainTextToken;
        $this->withToken($token)->getJson('/api/auth/me')->assertOk()->assertJsonPath('data.user.email', 'admin@example.com');
        $this->withToken($token)->postJson('/api/auth/logout')->assertOk();
        $this->assertDatabaseCount('personal_access_tokens', 0);
    }

    public function test_password_change_revokes_other_tokens_and_requires_strong_password(): void
    {
        $user = $this->admin();
        $user->createToken('other-device');
        $current = $user->createToken('current')->plainTextToken;
        $this->withToken($current)->postJson('/api/auth/password', [
            'current_password' => 'Secret!Password1',
            'password' => 'short',
            'password_confirmation' => 'short',
        ])->assertStatus(422);
        $this->withToken($current)->postJson('/api/auth/password', [
            'current_password' => 'Secret!Password1',
            'password' => 'NewStrong!Password2',
            'password_confirmation' => 'NewStrong!Password2',
        ])->assertOk();
        $this->assertTrue(Hash::check('NewStrong!Password2', $user->fresh()->password));
        $this->assertSame(1, $user->tokens()->count());
        $this->assertSame('current', $user->tokens()->first()->name);
    }
}
