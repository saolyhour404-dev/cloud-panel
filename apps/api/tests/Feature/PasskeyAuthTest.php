<?php

namespace Tests\Feature;

use App\Models\Passkey;
use App\Models\User;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Hash;
use Tests\TestCase;

class PasskeyAuthTest extends TestCase
{
    use RefreshDatabase;

    private const ORIGIN = 'http://localhost:3000';

    private function admin(): User
    {
        return User::factory()->create([
            'email' => 'admin@example.com',
            'password' => Hash::make('Secret!Password1'),
            'is_admin' => true,
        ]);
    }

    private function b64url(string $value): string
    {
        return rtrim(strtr(base64_encode($value), '+/', '-_'), '=');
    }

    private function cborBytes(string $value): string
    {
        $len = strlen($value);
        if ($len < 24) {
            return chr(0x40 | $len).$value;
        }
        if ($len < 256) {
            return "\x58".chr($len).$value;
        }

        return "\x59".pack('n', $len).$value;
    }

    private function cborText(string $value): string
    {
        $len = strlen($value);
        if ($len < 24) {
            return chr(0x60 | $len).$value;
        }
        if ($len < 256) {
            return "\x78".chr($len).$value;
        }

        return "\x79".pack('n', $len).$value;
    }

    /** @return array{key: \OpenSSLAsymmetricKey, cose: string} */
    private function ecKey(): array
    {
        $options = ['private_key_type' => OPENSSL_KEYTYPE_EC, 'curve_name' => 'prime256v1'];
        $config = getenv('OPENSSL_CONF') ?: (dirname(PHP_BINARY).DIRECTORY_SEPARATOR.'extras'.DIRECTORY_SEPARATOR.'ssl'.DIRECTORY_SEPARATOR.'openssl.cnf');
        if (is_file($config)) {
            $options['config'] = $config;
        }
        $key = openssl_pkey_new($options);
        $this->assertNotFalse($key);
        $details = openssl_pkey_get_details($key);
        $x = $details['ec']['x'];
        $y = $details['ec']['y'];
        $cose = "\xa5\x01\x02\x03\x26\x20\x01\x21\x58\x20".$x."\x22\x58\x20".$y;

        return ['key' => $key, 'cose' => $cose];
    }

    private function registerPasskey(User $user, string $credId, string $cose, string $name = 'Laptop'): array
    {
        $options = $this->withHeaders(['Origin' => self::ORIGIN])
            ->postJson('/api/auth/passkeys/register/options')
            ->assertOk()
            ->json('data');
        $challenge = $options['challenge'];
        $clientData = json_encode([
            'type' => 'webauthn.create',
            'challenge' => $challenge,
            'origin' => self::ORIGIN,
            'crossOrigin' => false,
        ], JSON_UNESCAPED_SLASHES);
        $authData = hash('sha256', 'localhost', true)
            .chr(0x45) // user present + attested credential data
            .pack('N', 0)
            .str_repeat("\x11", 16)
            .pack('n', strlen($credId))
            .$credId
            .$cose;
        $attestation = "\xa3"
            .$this->cborText('fmt').$this->cborText('none')
            .$this->cborText('authData').$this->cborBytes($authData)
            .$this->cborText('attStmt')."\xa0";

        return $this->withHeaders(['Origin' => self::ORIGIN])
            ->postJson('/api/auth/passkeys/register', [
                'name' => $name,
                'id' => $this->b64url($credId),
                'type' => 'public-key',
                'response' => [
                    'clientDataJSON' => $this->b64url($clientData),
                    'attestationObject' => $this->b64url($attestation),
                    'transports' => ['internal'],
                ],
            ])
            ->assertCreated()
            ->json('data');
    }

    public function test_passkey_register_and_sign_in_roundtrip(): void
    {
        $user = $this->admin();
        $this->actingAs($user);
        $credId = random_bytes(32);
        $ec = $this->ecKey();

        $payload = $this->registerPasskey($user, $credId, $ec['cose'], 'Work laptop');
        $this->assertSame('Work laptop', $payload['name']);
        $this->assertDatabaseHas('passkeys', ['user_id' => $user->id, 'name' => 'Work laptop']);
        $this->assertSame(1, Passkey::count());

        $list = $this->getJson('/api/auth/passkeys')->assertOk()->json('data');
        $this->assertCount(1, $list);
        $this->assertArrayNotHasKey('public_key', $list[0]);

        // Sign in with a fresh assertion ceremony, unauthenticated.
        $this->app['auth']->forgetGuards();
        $this->flushSession();
        $options = $this->withHeaders(['Origin' => self::ORIGIN])
            ->postJson('/api/auth/passkeys/login/options')
            ->assertOk()
            ->json('data');
        $clientData = json_encode([
            'type' => 'webauthn.get',
            'challenge' => $options['challenge'],
            'origin' => self::ORIGIN,
            'crossOrigin' => false,
        ], JSON_UNESCAPED_SLASHES);
        $authData = hash('sha256', 'localhost', true).chr(0x01).pack('N', 1);
        openssl_sign($authData.hash('sha256', $clientData, true), $signature, $ec['key'], OPENSSL_ALGO_SHA256);

        $this->withHeaders(['Origin' => self::ORIGIN])
            ->postJson('/api/auth/passkeys/login', [
                'id' => $this->b64url($credId),
                'type' => 'public-key',
                'response' => [
                    'clientDataJSON' => $this->b64url($clientData),
                    'authenticatorData' => $this->b64url($authData),
                    'signature' => $this->b64url($signature),
                    'userHandle' => $this->b64url((string) $user->id),
                ],
            ])
            ->assertOk()
            ->assertJsonPath('data.two_factor_required', false)
            ->assertJsonPath('data.user.email', 'admin@example.com');

        $this->assertAuthenticatedAs($user->fresh(), 'web');
        $this->assertSame(1, $user->passkeys()->first()->sign_count);
        $this->assertNotNull($user->passkeys()->first()->last_used_at);
    }

    public function test_passkey_rejects_wrong_signature_and_tampered_challenge(): void
    {
        $user = $this->admin();
        $this->actingAs($user);
        $credId = random_bytes(32);
        $ec = $this->ecKey();
        $this->registerPasskey($user, $credId, $ec['cose']);

        $this->app['auth']->forgetGuards();
        $this->flushSession();
        $options = $this->withHeaders(['Origin' => self::ORIGIN])
            ->postJson('/api/auth/passkeys/login/options')
            ->assertOk()
            ->json('data');
        $clientData = json_encode([
            'type' => 'webauthn.get',
            'challenge' => $options['challenge'],
            'origin' => self::ORIGIN,
        ], JSON_UNESCAPED_SLASHES);
        $authData = hash('sha256', 'localhost', true).chr(0x01).pack('N', 1);
        openssl_sign($authData.hash('sha256', 'wrong-client-data', true), $signature, $ec['key'], OPENSSL_ALGO_SHA256);

        $this->withHeaders(['Origin' => self::ORIGIN])
            ->postJson('/api/auth/passkeys/login', [
                'id' => $this->b64url($credId),
                'response' => [
                    'clientDataJSON' => $this->b64url($clientData),
                    'authenticatorData' => $this->b64url($authData),
                    'signature' => $this->b64url($signature),
                ],
            ])
            ->assertStatus(422);

        $this->assertGuest('web');
    }

    public function test_passkey_registration_rejects_wrong_origin(): void
    {
        $user = $this->admin();
        $this->actingAs($user);
        $options = $this->withHeaders(['Origin' => self::ORIGIN])
            ->postJson('/api/auth/passkeys/register/options')
            ->assertOk()
            ->json('data');
        $credId = random_bytes(32);
        $ec = $this->ecKey();
        $clientData = json_encode([
            'type' => 'webauthn.create',
            'challenge' => $options['challenge'],
            'origin' => 'https://evil.example.com',
        ], JSON_UNESCAPED_SLASHES);
        $attestation = "\xa3".$this->cborText('fmt').$this->cborText('none').$this->cborText('authData').$this->cborBytes('bad').$this->cborText('attStmt')."\xa0";

        $this->withHeaders(['Origin' => self::ORIGIN])
            ->postJson('/api/auth/passkeys/register', [
                'name' => 'Evil',
                'id' => $this->b64url($credId),
                'response' => [
                    'clientDataJSON' => $this->b64url($clientData),
                    'attestationObject' => $this->b64url($attestation),
                ],
            ])
            ->assertStatus(422);
        $this->assertSame(0, Passkey::count());
    }

    public function test_passkey_can_be_removed_by_owner_only(): void
    {
        $user = $this->admin();
        \Laravel\Sanctum\Sanctum::actingAs($user);
        $ec = $this->ecKey();
        $payload = $this->registerPasskey($user, random_bytes(32), $ec['cose']);
        $passkey = Passkey::findOrFail($payload['id']);

        $otherAdmin = User::factory()->create(['email' => 'other@example.com', 'is_admin' => true]);
        $this->app['auth']->forgetGuards();
        \Laravel\Sanctum\Sanctum::actingAs($otherAdmin);
        $this->deleteJson("/api/auth/passkeys/{$passkey->id}")->assertNotFound();

        $this->app['auth']->forgetGuards();
        \Laravel\Sanctum\Sanctum::actingAs($user);
        $this->deleteJson("/api/auth/passkeys/{$passkey->id}")->assertOk();
        $this->assertSame(0, Passkey::count());

        $this->app['auth']->forgetGuards();
        \Laravel\Sanctum\Sanctum::actingAs(User::factory()->create(['is_admin' => false]));
        $this->postJson('/api/auth/passkeys/register/options')->assertForbidden();
    }
}
