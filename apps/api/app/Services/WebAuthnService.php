<?php

namespace App\Services;

use App\Exceptions\OperationException;
use App\Models\Passkey;
use App\Models\User;
use App\Services\WebAuthn\CborDecoder;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Cache;

/**
 * Self-contained WebAuthn (passkeys) implementation for a single-operator panel.
 * Verifies registration and assertion ceremonies (ES256 and RS256) without
 * external dependencies. Challenges are single-use and expire after 5 minutes.
 */
class WebAuthnService
{
    public function __construct(private readonly SettingsService $settings) {}

    /** @return array<string, mixed> */
    public function registrationOptions(User $user, Request $request): array
    {
        $rp = $this->relyingParty($request);
        $challenge = $this->b64url(random_bytes(32));
        Cache::put($this->challengeKey('reg', $challenge), [
            'user_id' => $user->id,
            'rp_id' => $rp['rp_id'],
            'origins' => $rp['origins'],
        ], now()->addMinutes(5));

        $exclude = $user->passkeys()->get()->map(function (Passkey $passkey) {
            $entry = ['type' => 'public-key', 'id' => $passkey->credential_id];
            if (is_array($passkey->transports) && $passkey->transports !== []) {
                $entry['transports'] = $passkey->transports;
            }

            return $entry;
        })->values()->all();

        return [
            'challenge' => $challenge,
            'rp' => [
                'name' => (string) ($this->settings->get('panel_name') ?: 'Cloud Panel'),
                'id' => $rp['rp_id'],
            ],
            'user' => [
                'id' => $this->b64url((string) $user->id),
                'name' => $user->email,
                'displayName' => $user->name,
            ],
            'pubKeyCredParams' => [
                ['type' => 'public-key', 'alg' => -7],
                ['type' => 'public-key', 'alg' => -257],
            ],
            'timeout' => 60000,
            'attestation' => 'none',
            'authenticatorSelection' => [
                'residentKey' => 'preferred',
                'userVerification' => 'preferred',
            ],
            'excludeCredentials' => $exclude,
        ];
    }

    public function verifyRegistration(User $user, array $payload, Request $request): Passkey
    {
        $id = (string) ($payload['id'] ?? '');
        $response = is_array($payload['response'] ?? null) ? $payload['response'] : [];
        if ($id === '' || empty($response['clientDataJSON']) || empty($response['attestationObject'])) {
            throw new OperationException('Incomplete passkey registration response.');
        }

        try {
            $clientJson = $this->b64urlDecode((string) $response['clientDataJSON']);
            $client = json_decode($clientJson, true, 512, JSON_THROW_ON_ERROR);
            $attestation = CborDecoder::decode($this->b64urlDecode((string) $response['attestationObject']));
        } catch (\Throwable $e) {
            throw new OperationException('Passkey registration data could not be parsed: '.$e->getMessage());
        }

        if (! is_array($client) || ($client['type'] ?? '') !== 'webauthn.create') {
            throw new OperationException('Unexpected passkey registration ceremony type.');
        }
        $challenge = (string) ($client['challenge'] ?? '');
        $pending = Cache::pull($this->challengeKey('reg', $challenge));
        if (! is_array($pending) || (int) ($pending['user_id'] ?? 0) !== (int) $user->id) {
            throw new OperationException('Passkey challenge expired or invalid. Please try again.');
        }
        $origin = rtrim((string) ($client['origin'] ?? ''), '/');
        if (! in_array($origin, (array) ($pending['origins'] ?? []), true)) {
            throw new OperationException('Passkey origin does not match this panel URL.');
        }
        if (! is_array($attestation) || ! is_string($attestation['authData'] ?? null)) {
            throw new OperationException('Passkey attestation is missing authenticator data.');
        }

        $authData = $attestation['authData'];
        if (strlen($authData) < 55) {
            throw new OperationException('Passkey authenticator data is too short.');
        }
        $rpId = (string) ($pending['rp_id'] ?? '');
        if (! hash_equals(hash('sha256', $rpId, true), substr($authData, 0, 32))) {
            throw new OperationException('Passkey was created for a different domain.');
        }
        $flags = ord($authData[32]);
        if (($flags & 0x01) === 0) {
            throw new OperationException('Passkey user presence was not confirmed.');
        }
        if (($flags & 0x40) === 0) {
            throw new OperationException('Passkey attested credential data is missing.');
        }
        $signCount = (int) (unpack('N', substr($authData, 33, 4))[1] ?? 0);
        $pos = 37;
        $aaguid = bin2hex(substr($authData, $pos, 16));
        $pos += 16;
        $credLen = (int) (unpack('n', substr($authData, $pos, 2))[1] ?? 0);
        $pos += 2;
        if ($credLen < 1 || strlen($authData) < $pos + $credLen) {
            throw new OperationException('Passkey credential id is invalid.');
        }
        $credId = substr($authData, $pos, $credLen);
        $pos += $credLen;
        $coseBytes = substr($authData, $pos);

        $decodedId = $this->b64urlDecode($id);
        if (! hash_equals($credId, $decodedId)) {
            throw new OperationException('Passkey credential id mismatch.');
        }
        try {
            $cose = CborDecoder::decode($coseBytes);
        } catch (\Throwable $e) {
            throw new OperationException('Passkey public key could not be parsed: '.$e->getMessage());
        }
        if (! is_array($cose)) {
            throw new OperationException('Passkey public key is invalid.');
        }
        $algorithm = match ((int) ($cose[3] ?? 0)) {
            -7 => 'ES256',
            -257 => 'RS256',
            default => throw new OperationException('Unsupported passkey signature algorithm.'),
        };
        // Validates that the COSE key can be converted into a usable public key.
        $this->coseToPem($cose);

        $credentialId = $this->b64url($credId);
        if (Passkey::where('credential_id', $credentialId)->exists()) {
            throw new OperationException('This passkey is already registered.');
        }

        $rawTransports = $response['transports'] ?? $payload['transports'] ?? null;
        $transports = is_array($rawTransports)
            ? array_values(array_filter(array_map(static fn ($t) => is_string($t) ? substr($t, 0, 32) : '', $rawTransports)))
            : null;

        $name = trim((string) ($payload['name'] ?? ''));
        if ($name === '') {
            $name = 'Passkey';
        }

        return $user->passkeys()->create([
            'name' => mb_substr($name, 0, 100),
            'credential_id' => $credentialId,
            'public_key' => $this->b64url($coseBytes),
            'algorithm' => $algorithm,
            'sign_count' => max(0, $signCount),
            'aaguid' => $aaguid !== str_repeat('0', 32) ? $aaguid : null,
            'transports' => $transports ?: null,
        ]);
    }

    /** @return array<string, mixed> */
    public function assertionOptions(Request $request): array
    {
        $rp = $this->relyingParty($request);
        $challenge = $this->b64url(random_bytes(32));
        Cache::put($this->challengeKey('auth', $challenge), [
            'rp_id' => $rp['rp_id'],
            'origins' => $rp['origins'],
        ], now()->addMinutes(5));

        return [
            'challenge' => $challenge,
            'rpId' => $rp['rp_id'],
            'timeout' => 60000,
            'userVerification' => 'preferred',
            'allowCredentials' => [],
        ];
    }

    public function verifyAssertion(array $payload, Request $request): Passkey
    {
        $id = (string) ($payload['id'] ?? '');
        $response = is_array($payload['response'] ?? null) ? $payload['response'] : [];
        if ($id === '' || empty($response['clientDataJSON']) || empty($response['authenticatorData']) || empty($response['signature'])) {
            throw new OperationException('Incomplete passkey sign-in response.');
        }

        try {
            $credentialId = $this->b64url($this->b64urlDecode($id));
        } catch (\Throwable) {
            throw new OperationException('Passkey credential id is invalid.');
        }
        $passkey = Passkey::where('credential_id', $credentialId)->first();
        if (! $passkey) {
            throw new OperationException('This passkey is not registered on this panel.');
        }

        try {
            $clientJson = $this->b64urlDecode((string) $response['clientDataJSON']);
            $client = json_decode($clientJson, true, 512, JSON_THROW_ON_ERROR);
            $authData = $this->b64urlDecode((string) $response['authenticatorData']);
            $signature = $this->b64urlDecode((string) $response['signature']);
        } catch (\Throwable $e) {
            throw new OperationException('Passkey sign-in data could not be parsed: '.$e->getMessage());
        }

        if (! is_array($client) || ($client['type'] ?? '') !== 'webauthn.get') {
            throw new OperationException('Unexpected passkey sign-in ceremony type.');
        }
        $challenge = (string) ($client['challenge'] ?? '');
        $pending = Cache::pull($this->challengeKey('auth', $challenge));
        if (! is_array($pending)) {
            throw new OperationException('Passkey challenge expired or invalid. Please try again.');
        }
        $origin = rtrim((string) ($client['origin'] ?? ''), '/');
        if (! in_array($origin, (array) ($pending['origins'] ?? []), true)) {
            throw new OperationException('Passkey origin does not match this panel URL.');
        }
        if (strlen($authData) < 37) {
            throw new OperationException('Passkey authenticator data is too short.');
        }
        $rpId = (string) ($pending['rp_id'] ?? '');
        if (! hash_equals(hash('sha256', $rpId, true), substr($authData, 0, 32))) {
            throw new OperationException('Passkey is bound to a different domain.');
        }
        $flags = ord($authData[32]);
        if (($flags & 0x01) === 0) {
            throw new OperationException('Passkey user presence was not confirmed.');
        }

        if (! empty($response['userHandle'])) {
            try {
                $handle = $this->b64urlDecode((string) $response['userHandle']);
            } catch (\Throwable) {
                $handle = '';
            }
            if ($handle !== '' && $handle !== (string) $passkey->user_id) {
                throw new OperationException('Passkey user handle does not match.');
            }
        }

        try {
            $cose = CborDecoder::decode($this->b64urlDecode($passkey->public_key));
            if (! is_array($cose)) {
                throw new OperationException('Stored passkey key is invalid.');
            }
            $pem = $this->coseToPem($cose);
        } catch (OperationException $e) {
            throw $e;
        } catch (\Throwable $e) {
            throw new OperationException('Stored passkey key could not be read: '.$e->getMessage());
        }
        $publicKey = openssl_pkey_get_public($pem);
        if ($publicKey === false) {
            throw new OperationException('Stored passkey key could not be loaded.');
        }
        $signedData = $authData.hash('sha256', $clientJson, true);
        $verified = openssl_verify($signedData, $signature, $publicKey, OPENSSL_ALGO_SHA256);
        if ($verified !== 1) {
            throw new OperationException('Passkey signature verification failed.');
        }

        $signCount = (int) (unpack('N', substr($authData, 33, 4))[1] ?? 0);
        if ($signCount > 0) {
            if ((int) $passkey->sign_count > 0 && $signCount <= (int) $passkey->sign_count) {
                throw new OperationException('Passkey counter regression detected. The credential may be cloned.');
            }
            $passkey->sign_count = $signCount;
        }
        $passkey->last_used_at = now();
        $passkey->save();

        return $passkey;
    }

    public function b64urlEncode(string $value): string
    {
        return $this->b64url($value);
    }

    public function b64urlDecode(string $value): string
    {
        $value = strtr(trim($value), '-_', '+/');
        $pad = strlen($value) % 4;
        if ($pad > 0) {
            $value .= str_repeat('=', 4 - $pad);
        }
        $decoded = base64_decode($value, true);
        if ($decoded === false) {
            throw new OperationException('Invalid base64url encoding.');
        }

        return $decoded;
    }

    /** Convert a COSE public key map into a PEM SubjectPublicKeyInfo string. */
    public function coseToPem(array $cose): string
    {
        $kty = $cose[1] ?? null;
        if ($kty === 2) {
            $crv = $cose[-1] ?? null;
            $x = $cose[-2] ?? null;
            $y = $cose[-3] ?? null;
            if ($crv !== 1 || ! is_string($x) || ! is_string($y) || strlen($x) !== 32 || strlen($y) !== 32) {
                throw new OperationException('Unsupported EC passkey key (only P-256 is supported).');
            }
            $algId = $this->derSeq(hex2bin('06072a8648ce3d0201').hex2bin('06082a8648ce3d030107'));
            $point = "\x04".$x.$y;
            $bitString = "\x03".$this->derLength(strlen($point) + 1)."\x00".$point;

            return $this->pem($this->derSeq($algId.$bitString));
        }
        if ($kty === 3) {
            $n = $cose[-1] ?? null;
            $e = $cose[-2] ?? null;
            if (! is_string($n) || ! is_string($e) || strlen($n) < 64) {
                throw new OperationException('Unsupported RSA passkey key.');
            }
            $algId = $this->derSeq(hex2bin('06092a864886f70d010101')."\x05\x00");
            $rsa = $this->derSeq($this->derInt($n).$this->derInt($e));
            $bitString = "\x03".$this->derLength(strlen($rsa) + 1)."\x00".$rsa;

            return $this->pem($this->derSeq($algId.$bitString));
        }

        throw new OperationException('Unsupported passkey key type.');
    }

    /** @return array{rp_id: string, origins: array<int, string>} */
    private function relyingParty(Request $request): array
    {
        $panelUrl = trim((string) ($this->settings->get('panel_url') ?: config('panel.url', '')));
        $panelParts = $panelUrl !== '' ? parse_url($panelUrl) : null;
        $panelHost = is_array($panelParts) ? strtolower((string) ($panelParts['host'] ?? '')) : '';
        $requestOrigin = $this->requestOrigin($request);
        $reqParts = parse_url($requestOrigin);
        $reqHost = is_array($reqParts) ? strtolower((string) ($reqParts['host'] ?? '')) : '';

        $rpId = $panelHost !== '' ? $panelHost : ($reqHost !== '' ? $reqHost : strtolower($request->getHost()));
        $origins = [];
        if ($panelHost !== '') {
            $scheme = strtolower((string) ($panelParts['scheme'] ?? 'https'));
            $origins[] = $scheme.'://'.$panelHost.(isset($panelParts['port']) ? ':'.$panelParts['port'] : '');
            if (in_array($panelHost, ['localhost', '127.0.0.1'], true)) {
                $origins[] = $requestOrigin;
                $origins[] = 'http://localhost:3000';
                $origins[] = 'http://127.0.0.1:3000';
            }
        }
        if ($requestOrigin !== '' && $reqHost === $rpId && ($panelHost === '' || in_array($rpId, ['localhost', '127.0.0.1'], true))) {
            $origins[] = $requestOrigin;
        }
        $origins = array_values(array_unique(array_filter($origins, static fn ($o) => is_string($o) && $o !== '')));
        if ($origins === []) {
            $origins[] = $requestOrigin !== '' ? $requestOrigin : 'http://localhost:3000';
        }

        return ['rp_id' => $rpId, 'origins' => $origins];
    }

    private function requestOrigin(Request $request): string
    {
        $origin = trim((string) $request->header('Origin', ''));
        if ($origin !== '' && $origin !== 'null') {
            return rtrim($origin, '/');
        }
        $referer = trim((string) $request->header('Referer', ''));
        if ($referer !== '') {
            $parts = parse_url($referer);
            if (is_array($parts) && ! empty($parts['host'])) {
                return ($parts['scheme'] ?? 'https').'://'.$parts['host'].(isset($parts['port']) ? ':'.$parts['port'] : '');
            }
        }

        return rtrim($request->getSchemeAndHttpHost(), '/');
    }

    private function challengeKey(string $kind, string $challenge): string
    {
        return "webauthn:{$kind}:".hash('sha256', $challenge);
    }

    private function b64url(string $value): string
    {
        return rtrim(strtr(base64_encode($value), '+/', '-_'), '=');
    }

    private function derSeq(string $content): string
    {
        return "\x30".$this->derLength(strlen($content)).$content;
    }

    private function derInt(string $bytes): string
    {
        $bytes = ltrim($bytes, "\x00");
        if ($bytes === '') {
            $bytes = "\x00";
        }
        if (ord($bytes[0]) & 0x80) {
            $bytes = "\x00".$bytes;
        }

        return "\x02".$this->derLength(strlen($bytes)).$bytes;
    }

    private function derLength(int $length): string
    {
        if ($length < 0x80) {
            return chr($length);
        }
        $bytes = '';
        while ($length > 0) {
            $bytes = chr($length & 0xff).$bytes;
            $length >>= 8;
        }

        return chr(0x80 | strlen($bytes)).$bytes;
    }

    private function pem(string $der): string
    {
        return "-----BEGIN PUBLIC KEY-----\n".chunk_split(base64_encode($der), 64, "\n")."-----END PUBLIC KEY-----\n";
    }
}
