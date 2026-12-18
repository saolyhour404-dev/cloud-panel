<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\ActivityLog;
use App\Models\Passkey;
use App\Models\User;
use App\Services\ActivityLogger;
use App\Services\SettingsService;
use App\Services\TotpService;
use App\Services\WebAuthnService;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Auth;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Hash;
use Illuminate\Support\Facades\RateLimiter;
use Illuminate\Support\Str;
use Illuminate\Validation\Rule;
use Illuminate\Validation\Rules\Password;
use Illuminate\Validation\ValidationException;
use Laravel\Sanctum\PersonalAccessToken;

class AuthController extends Controller
{
    public function __construct(
        private readonly TotpService $totp,
        private readonly SettingsService $settings,
        private readonly WebAuthnService $webauthn,
    ) {}

    public function login(Request $request): JsonResponse
    {
        $data = $request->validate([
            'email' => ['required', 'email', 'max:255'],
            'password' => ['required', 'string', 'max:1024'],
            'remember' => ['sometimes', 'boolean'],
        ]);

        $throttleKey = 'login:'.Str::lower($data['email']).'|'.$request->ip();
        $maxAttempts = 5;
        if (RateLimiter::tooManyAttempts($throttleKey, $maxAttempts)) {
            $seconds = RateLimiter::availableIn($throttleKey);
            return response()->json([
                'message' => "Too many login attempts. Please try again in {$seconds} seconds.",
                'code' => 'rate_limited',
            ], 429)->header('Retry-After', (string) $seconds);
        }

        $user = User::where('email', Str::lower($data['email']))->first();
        if (! $user || ! Hash::check($data['password'], $user->password) || ! $user->is_admin) {
            RateLimiter::hit($throttleKey, 60);
            ActivityLogger::log('auth.login_failed', 'Failed login attempt for '.$data['email'], null, ['email' => $data['email']], $user);
            throw ValidationException::withMessages(['email' => ['The provided credentials are incorrect.']]);
        }

        if ($user->hasTwoFactorEnabled()) {
            $challenge = Str::random(64);
            Cache::put('2fa:challenge:'.hash('sha256', $challenge), ['user_id' => $user->id, 'remember' => (bool) ($data['remember'] ?? false)], now()->addMinutes(5));

            return response()->json(['data' => ['two_factor_required' => true, 'challenge' => $challenge]]);
        }

        $this->completeLogin($request, $user, (bool) ($data['remember'] ?? false));
        RateLimiter::clear($throttleKey);

        return response()->json(['data' => ['two_factor_required' => false, 'user' => $user->fresh()]]);
    }

    public function twoFactorChallenge(Request $request): JsonResponse
    {
        $data = $request->validate([
            'challenge' => ['required', 'string', 'max:128'],
            'code' => ['required', 'string', 'max:32'],
        ]);
        $throttleKey = '2fa:'.$request->ip();
        if (RateLimiter::tooManyAttempts($throttleKey, 8)) {
            return response()->json(['message' => 'Too many verification attempts. Try again later.'], 429);
        }
        $cacheKey = '2fa:challenge:'.hash('sha256', $data['challenge']);
        $payload = Cache::get($cacheKey);
        if (! is_array($payload)) {
            RateLimiter::hit($throttleKey, 60);
            throw ValidationException::withMessages(['challenge' => ['This verification session has expired. Sign in again.']]);
        }
        $user = User::find($payload['user_id'] ?? null);
        if (! $user || ! $user->hasTwoFactorEnabled()) {
            Cache::forget($cacheKey);
            throw ValidationException::withMessages(['code' => ['Two-factor authentication is not available for this account.']]);
        }
        if (! $this->verifySecondFactor($user, $data['code'])) {
            RateLimiter::hit($throttleKey, 60);
            throw ValidationException::withMessages(['code' => ['The authentication code is invalid.']]);
        }

        Cache::forget($cacheKey);
        RateLimiter::clear($throttleKey);
        $this->completeLogin($request, $user, (bool) ($payload['remember'] ?? false));
        RateLimiter::clear('login:'.Str::lower($user->email).'|'.$request->ip());

        return response()->json(['data' => ['two_factor_required' => false, 'user' => $user->fresh()]]);
    }

    // ---- Passkeys (WebAuthn) -------------------------------------------------

    public function passkeyLoginOptions(Request $request): JsonResponse
    {
        return response()->json(['data' => $this->webauthn->assertionOptions($request)]);
    }

    public function passkeyLogin(Request $request): JsonResponse
    {
        $data = $request->validate([
            'id' => ['required', 'string', 'max:1024'],
            'type' => ['sometimes', 'nullable', 'string', 'max:32'],
            'response' => ['required', 'array'],
            'response.clientDataJSON' => ['required', 'string', 'max:16384'],
            'response.authenticatorData' => ['required', 'string', 'max:16384'],
            'response.signature' => ['required', 'string', 'max:16384'],
            'response.userHandle' => ['sometimes', 'nullable', 'string', 'max:2048'],
        ]);

        $throttleKey = 'passkey-login:'.$request->ip();
        if (RateLimiter::tooManyAttempts($throttleKey, 10)) {
            $seconds = RateLimiter::availableIn($throttleKey);

            return response()->json([
                'message' => "Too many passkey attempts. Please try again in {$seconds} seconds.",
                'code' => 'rate_limited',
            ], 429)->header('Retry-After', (string) $seconds);
        }

        try {
            $passkey = $this->webauthn->verifyAssertion($data, $request);
        } catch (\Throwable $e) {
            RateLimiter::hit($throttleKey, 60);
            ActivityLogger::log('auth.passkey_login_failed', 'Failed passkey sign-in attempt', null, ['ip' => $request->ip()]);
            throw ValidationException::withMessages(['passkey' => [$e->getMessage()]]);
        }

        $user = User::find($passkey->user_id);
        if (! $user || ! $user->is_admin) {
            RateLimiter::hit($throttleKey, 60);
            throw ValidationException::withMessages(['passkey' => ['This passkey account is not allowed to sign in.']]);
        }

        RateLimiter::clear($throttleKey);
        $this->completeLogin($request, $user, true);
        RateLimiter::clear('login:'.Str::lower($user->email).'|'.$request->ip());
        ActivityLogger::log('auth.passkey_login', "{$user->name} signed in with passkey [{$passkey->name}]", $user, ['passkey_id' => $passkey->id], $user);

        return response()->json(['data' => ['two_factor_required' => false, 'user' => $user->fresh()]]);
    }

    public function passkeys(Request $request): JsonResponse
    {
        $items = $request->user()->passkeys()->orderByDesc('created_at')->get()
            ->map(fn (Passkey $passkey) => $this->passkeyPayload($passkey));

        return response()->json(['data' => $items]);
    }

    public function passkeyRegisterOptions(Request $request): JsonResponse
    {
        return response()->json(['data' => $this->webauthn->registrationOptions($request->user(), $request)]);
    }

    public function passkeyRegister(Request $request): JsonResponse
    {
        $data = $request->validate([
            'name' => ['required', 'string', 'min:1', 'max:100'],
            'id' => ['required', 'string', 'max:1024'],
            'type' => ['sometimes', 'nullable', 'string', 'max:32'],
            'response' => ['required', 'array'],
            'response.clientDataJSON' => ['required', 'string', 'max:16384'],
            'response.attestationObject' => ['required', 'string', 'max:65536'],
            'response.transports' => ['sometimes', 'nullable', 'array', 'max:5'],
            'response.transports.*' => ['string', 'max:32'],
        ]);
        try {
            $passkey = $this->webauthn->verifyRegistration($request->user(), $data, $request);
        } catch (\Throwable $e) {
            throw ValidationException::withMessages(['passkey' => [$e->getMessage()]]);
        }
        ActivityLogger::log('auth.passkey_registered', "Passkey [{$passkey->name}] registered", $request->user(), ['passkey_id' => $passkey->id], $request->user());

        return response()->json([
            'data' => $this->passkeyPayload($passkey),
            'message' => 'Passkey registered. You can now sign in with it.',
        ], 201);
    }

    public function destroyPasskey(Request $request, int $passkey): JsonResponse
    {
        $record = $request->user()->passkeys()->whereKey($passkey)->first();
        if (! $record) {
            abort(404, 'Passkey not found.');
        }
        $name = $record->name;
        $record->delete();
        ActivityLogger::log('auth.passkey_removed', "Passkey [{$name}] removed", $request->user(), ['passkey_id' => $passkey], $request->user());

        return response()->json(['data' => ['deleted' => true]]);
    }

    /** @return array<string, mixed> */
    protected function passkeyPayload(Passkey $passkey): array
    {
        return [
            'id' => $passkey->id,
            'name' => $passkey->name,
            'aaguid' => $passkey->aaguid,
            'transports' => $passkey->transports,
            'sign_count' => $passkey->sign_count,
            'last_used_at' => $passkey->last_used_at,
            'created_at' => $passkey->created_at,
        ];
    }

    protected function verifySecondFactor(User $user, string $code): bool
    {
        if ($this->totp->verify((string) $user->two_factor_secret, $code, 1, null, (string) $user->id)) {
            return true;
        }
        $codes = $user->two_factor_recovery_codes ?? [];
        $normalized = strtoupper(trim($code));
        foreach ($codes as $index => $candidate) {
            if (hash_equals(strtoupper($candidate), $normalized)) {
                unset($codes[$index]);
                $user->forceFill(['two_factor_recovery_codes' => array_values($codes)])->save();

                return true;
            }
        }

        return false;
    }

    protected function completeLogin(Request $request, User $user, bool $remember): void
    {
        Auth::guard('web')->login($user, $remember);
        if ($request->hasSession()) {
            $request->session()->regenerate();
        }
        ActivityLogger::log('auth.login', "{$user->name} signed in", $user, [], $user);
    }

    public function me(Request $request): JsonResponse
    {
        $user = $request->user();
        $user->loadCount(['tokens', 'passkeys']);

        return response()->json(['data' => [
            'user' => array_merge($user->toArray(), [
                'two_factor_enabled' => $user->hasTwoFactorEnabled(),
                'tokens_count' => $user->tokens_count,
                'passkeys_count' => $user->passkeys_count,
            ]),
            'settings' => $this->settings->publicSettings(),
        ]]);
    }

    public function logout(Request $request): JsonResponse
    {
        $user = $request->user();
        $token = $user?->currentAccessToken();
        if ($token instanceof PersonalAccessToken) {
            $token->delete();
        }
        if ($request->hasSession()) {
            Auth::guard('web')->logout();
            $request->session()->invalidate();
            $request->session()->regenerateToken();
        }
        if ($user) {
            ActivityLogger::log('auth.logout', "{$user->name} signed out", $user, [], $user);
        }

        return response()->json(['data' => ['logged_out' => true]]);
    }

    public function changePassword(Request $request): JsonResponse
    {
        $user = $request->user();
        $data = $request->validate([
            'current_password' => ['required', 'string'],
            'password' => ['required', 'confirmed', Password::min(12)->letters()->mixedCase()->numbers()->symbols()],
        ]);
        if (! Hash::check($data['current_password'], $user->password)) {
            throw ValidationException::withMessages(['current_password' => ['The current password is incorrect.']]);
        }
        $user->forceFill(['password' => $data['password']])->save();

        // Revoke other sessions and tokens; keep the current session signed in.
        $sessionId = $request->hasSession() ? $request->session()->getId() : null;
        if ($sessionId) {
            DB::table('sessions')->where('user_id', $user->id)->where('id', '!=', $sessionId)->delete();
        }
        $currentToken = $user->currentAccessToken();
        if ($currentToken instanceof PersonalAccessToken && $currentToken->exists) {
            $user->tokens()->where('id', '!=', $currentToken->id)->delete();
        } else {
            // Cookie SPA sessions return a TransientToken (truthy), so revoke all personal access tokens.
            $user->tokens()->delete();
        }
        ActivityLogger::log('auth.password_changed', 'Password changed', $user, [], $user);

        return response()->json(['data' => ['message' => 'Password updated. Other sessions have been signed out.']]);
    }

    public function setupTwoFactor(Request $request): JsonResponse
    {
        $user = $request->user();
        if ($user->hasTwoFactorEnabled()) {
            throw ValidationException::withMessages(['two_factor' => ['Two-factor authentication is already enabled. Disable it first to generate new codes.']]);
        }
        $secret = $this->totp->generateSecret();
        $recovery = $this->totp->recoveryCodes();
        $user->forceFill(['two_factor_secret' => $secret, 'two_factor_recovery_codes' => $recovery, 'two_factor_confirmed_at' => null])->save();

        return response()->json(['data' => [
            'secret' => $secret,
            'otpauth_uri' => $this->totp->provisioningUri($secret, $user->email, (string) $this->settings->get('panel_name', 'Cloud Panel')),
            'recovery_codes' => $recovery,
        ]]);
    }

    public function enableTwoFactor(Request $request): JsonResponse
    {
        $user = $request->user();
        $data = $request->validate(['code' => ['required', 'string', 'max:16']]);
        if (! $user->two_factor_secret || $user->hasTwoFactorEnabled()) {
            throw ValidationException::withMessages(['code' => ['Start two-factor setup before enabling it.']]);
        }
        if (! $this->totp->verify((string) $user->two_factor_secret, $data['code'], 1, null, 'enable:'.$user->id)) {
            throw ValidationException::withMessages(['code' => ['The authentication code is invalid. Check your device clock and try again.']]);
        }
        $user->forceFill(['two_factor_confirmed_at' => now()])->save();
        ActivityLogger::log('auth.2fa_enabled', 'Two-factor authentication enabled', $user, [], $user);

        return response()->json(['data' => ['two_factor_enabled' => true]]);
    }

    public function disableTwoFactor(Request $request): JsonResponse
    {
        $user = $request->user();
        $data = $request->validate([
            'password' => ['required', 'string'],
            'code' => ['required', 'string', 'max:32'],
        ]);
        if (! $user->hasTwoFactorEnabled()) {
            throw ValidationException::withMessages(['code' => ['Two-factor authentication is not enabled.']]);
        }
        if (! Hash::check($data['password'], $user->password) || ! $this->verifySecondFactor($user, $data['code'])) {
            throw ValidationException::withMessages(['code' => ['The password or authentication code is incorrect.']]);
        }
        $user->forceFill(['two_factor_secret' => null, 'two_factor_recovery_codes' => null, 'two_factor_confirmed_at' => null])->save();
        ActivityLogger::log('auth.2fa_disabled', 'Two-factor authentication disabled', $user, [], $user);

        return response()->json(['data' => ['two_factor_enabled' => false]]);
    }

    public function sessions(Request $request): JsonResponse
    {
        $user = $request->user();
        $current = $request->hasSession() ? $request->session()->getId() : null;
        $sessions = DB::table('sessions')->where('user_id', $user->id)->orderByDesc('last_activity')->get()
            ->map(fn ($s) => [
                'id' => $s->id,
                'ip_address' => $s->ip_address,
                'user_agent' => $s->user_agent,
                'last_activity' => (int) $s->last_activity,
                'is_current' => $s->id === $current,
            ])->values();

        return response()->json(['data' => $sessions]);
    }

    public function destroySession(Request $request, string $session): JsonResponse
    {
        $user = $request->user();
        if ($request->hasSession() && $request->session()->getId() === $session) {
            throw ValidationException::withMessages(['session' => ['Use sign out to end the current session.']]);
        }
        $deleted = DB::table('sessions')->where('user_id', $user->id)->where('id', $session)->delete();
        if (! $deleted) {
            abort(404, 'Session not found.');
        }
        ActivityLogger::log('auth.session_revoked', 'Revoked a login session', $user, ['session_id' => $session], $user);

        return response()->json(['data' => ['revoked' => true]]);
    }

    public function tokens(Request $request): JsonResponse
    {
        $tokens = $request->user()->tokens()->orderByDesc('created_at')->get()->map(fn (PersonalAccessToken $t) => [
            'id' => $t->id,
            'name' => $t->name,
            'abilities' => $t->abilities,
            'last_used_at' => $t->last_used_at,
            'expires_at' => $t->expires_at,
            'created_at' => $t->created_at,
        ]);

        return response()->json(['data' => $tokens]);
    }

    public function createToken(Request $request): JsonResponse
    {
        $data = $request->validate([
            'name' => ['required', 'string', 'max:100'],
            'abilities' => ['sometimes', 'array'],
            'abilities.*' => ['string', Rule::in(['*', 'read', 'deploy', 'manage'])],
            'expires_in_days' => ['sometimes', 'integer', 'min:1', 'max:730'],
        ]);
        $user = $request->user();
        $abilities = array_values(array_unique($data['abilities'] ?? ['*']));
        $expiresAt = isset($data['expires_in_days']) ? now()->addDays((int) $data['expires_in_days']) : null;
        $token = $user->createToken($data['name'], $abilities, $expiresAt);
        ActivityLogger::log('auth.token_created', "API token [{$data['name']}] created", $user, ['abilities' => $abilities], $user);

        return response()->json(['data' => [
            'id' => $token->accessToken->id,
            'name' => $token->accessToken->name,
            'abilities' => $token->accessToken->abilities,
            'expires_at' => $token->accessToken->expires_at,
            'created_at' => $token->accessToken->created_at,
            'token' => $token->plainTextToken,
        ]], 201);
    }

    public function destroyToken(Request $request, int $token): JsonResponse
    {
        $user = $request->user();
        $record = $user->tokens()->where('id', $token)->first();
        if (! $record) {
            abort(404, 'Token not found.');
        }
        $record->delete();
        ActivityLogger::log('auth.token_revoked', "API token [{$record->name}] revoked", $user, ['token_id' => $token], $user);

        return response()->json(['data' => ['revoked' => true]]);
    }
}
