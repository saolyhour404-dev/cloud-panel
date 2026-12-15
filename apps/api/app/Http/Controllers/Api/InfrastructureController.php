<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\InfrastructureProvider;
use App\Models\SshCredential;
use App\Services\ActivityLogger;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Validation\Rule;
use Illuminate\Validation\ValidationException;

class InfrastructureController extends Controller
{
    public function providers(): JsonResponse
    {
        return response()->json(['data' => InfrastructureProvider::withCount('nodes')->orderBy('name')->get()]);
    }

    public function storeProvider(Request $request): JsonResponse
    {
        $data = $request->validate([
            'name' => ['required', 'string', 'max:100'],
            'driver' => ['required', Rule::in(['hetzner', 'digitalocean', 'vultr', 'linode', 'generic_ssh'])],
            'credentials' => ['sometimes', 'array'],
            'config' => ['sometimes', 'array'],
            'status' => ['sometimes', Rule::in(['active', 'inactive'])],
        ]);
        $provider = InfrastructureProvider::create(array_merge(['status' => 'inactive', 'credentials' => [], 'config' => []], $data));
        ActivityLogger::log('infrastructure.provider_created', "Infrastructure provider {$provider->name} saved", $provider, ['driver' => $provider->driver]);

        return response()->json(['data' => $provider], 201);
    }

    public function updateProvider(Request $request, InfrastructureProvider $provider): JsonResponse
    {
        $data = $request->validate([
            'name' => ['sometimes', 'string', 'max:100'],
            'driver' => ['sometimes', Rule::in(['hetzner', 'digitalocean', 'vultr', 'linode', 'generic_ssh'])],
            'credentials' => ['sometimes', 'array'],
            'config' => ['sometimes', 'array'],
            'status' => ['sometimes', Rule::in(['active', 'inactive'])],
        ]);
        if (array_key_exists('credentials', $data) && $data['credentials'] === []) {
            unset($data['credentials']);
        }
        $provider->update($data);
        ActivityLogger::log('infrastructure.provider_updated', "Infrastructure provider {$provider->name} updated", $provider);

        return response()->json(['data' => $provider->fresh()]);
    }

    public function destroyProvider(InfrastructureProvider $provider): JsonResponse
    {
        if ($provider->nodes()->exists()) {
            throw ValidationException::withMessages(['provider' => ['Nodes are still linked to this provider.']]);
        }
        $name = $provider->name;
        $provider->delete();
        ActivityLogger::log('infrastructure.provider_deleted', "Infrastructure provider {$name} deleted", null, ['name' => $name]);

        return response()->json(['data' => ['deleted' => true]]);
    }

    public function sshKeys(): JsonResponse
    {
        return response()->json(['data' => SshCredential::with('node:id,name')->orderBy('name')->get()->map(fn (SshCredential $c) => [
            'id' => $c->id, 'name' => $c->name, 'node_id' => $c->node_id, 'node' => $c->node, 'username' => $c->username,
            'port' => $c->port, 'host' => $c->host, 'public_key_fingerprint' => $c->public_key_fingerprint, 'created_at' => $c->created_at,
        ])]);
    }

    public function storeSshKey(Request $request): JsonResponse
    {
        $data = $request->validate([
            'name' => ['required', 'string', 'max:100'],
            'node_id' => ['sometimes', 'nullable', 'uuid', 'exists:nodes,id'],
            'username' => ['sometimes', 'string', 'max:64', 'regex:/^[a-z_][a-z0-9_-]*$/'],
            'port' => ['sometimes', 'integer', 'min:1', 'max:65535'],
            'host' => ['sometimes', 'nullable', 'string', 'max:255'],
        ]);
        $privateKey = null;
        $publicKey = null;
        $fingerprint = null;
        $resource = openssl_pkey_new(['private_key_bits' => 3072, 'private_key_type' => OPENSSL_KEYTYPE_RSA]);
        if ($resource === false || ! openssl_pkey_export($resource, $privateKey)) {
            throw ValidationException::withMessages(['key' => ['Unable to generate an SSH key pair on this server.']]);
        }
        $details = openssl_pkey_get_details($resource);
        // Build the OpenSSH public key blob (string "ssh-rsa", mpint e, mpint n).
        $publicKey = 'ssh-rsa '.base64_encode($this->sshString('ssh-rsa').$this->sshMpint($details['rsa']['e']).$this->sshMpint($details['rsa']['n'])).' cloud-panel';
        $fingerprint = 'SHA256:'.rtrim(base64_encode(hash('sha256', base64_decode(explode(' ', $publicKey)[1]), true)), '=');

        $credential = SshCredential::create([
            'node_id' => $data['node_id'] ?? null,
            'name' => $data['name'],
            'username' => $data['username'] ?? 'root',
            'port' => $data['port'] ?? 22,
            'host' => $data['host'] ?? null,
            'private_key' => $privateKey,
            'public_key_fingerprint' => $fingerprint,
        ]);
        ActivityLogger::log('infrastructure.ssh_key_created', "SSH key {$credential->name} generated", $credential, ['fingerprint' => $fingerprint, 'node_id' => $credential->node_id]);

        return response()->json(['data' => array_merge($credential->only(['id', 'name', 'node_id', 'username', 'port', 'host', 'public_key_fingerprint', 'created_at']), ['public_key' => $publicKey])], 201);
    }

    public function destroySshKey(SshCredential $sshKey): JsonResponse
    {
        $name = $sshKey->name;
        $sshKey->delete();
        ActivityLogger::log('infrastructure.ssh_key_deleted', "SSH key {$name} deleted", null, ['name' => $name]);

        return response()->json(['data' => ['deleted' => true]]);
    }

    protected function sshString(string $value): string
    {
        return pack('N', strlen($value)).$value;
    }

    protected function sshMpint(string $binary): string
    {
        if ($binary !== '' && (ord($binary[0]) & 0x80)) {
            $binary = "\x00".$binary;
        }

        return $this->sshString($binary);
    }
}
