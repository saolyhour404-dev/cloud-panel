<?php

namespace App\Services;

use App\Models\CloudflareAccount;
use App\Models\DnsRecord;
use App\Services\Cloudflare\CloudflareClient;
use App\Services\Cloudflare\CloudflareException;
use Illuminate\Support\Str;
use Illuminate\Validation\ValidationException;

class CloudflareService
{
    public function verifyAccount(CloudflareAccount $account): bool
    {
        try {
            $result = CloudflareClient::forAccount($account)->verifyToken();
            $ok = ($result['status'] ?? null) === 'active';
            $account->update([
                'status' => $ok ? 'active' : 'error',
                'last_verified_at' => $ok ? now() : $account->last_verified_at,
                'last_error' => $ok ? null : 'Cloudflare reports token status ['.($result['status'] ?? 'unknown').']. Create a scoped API token with Zone:Read and DNS:Edit permissions.',
            ]);

            return $ok;
        } catch (CloudflareException $e) {
            $account->update(['status' => 'error', 'last_error' => Str::limit($e->getMessage(), 500)]);

            return false;
        }
    }

    /** @return list<array<string, mixed>> */
    public function zones(CloudflareAccount $account): array
    {
        if ($account->status !== 'active' && ! $this->verifyAccount($account)) {
            throw ValidationException::withMessages(['cloudflare' => [$account->last_error ?: 'Cloudflare account is not verified.']]);
        }
        try {
            $zones = CloudflareClient::forAccount($account->fresh())->listZones();
        } catch (CloudflareException $e) {
            $account->update(['status' => 'error', 'last_error' => Str::limit($e->getMessage(), 500)]);
            throw ValidationException::withMessages(['cloudflare' => ['Cloudflare rejected the zone request: '.$e->getMessage().' Ensure the token has Zone:Read and DNS:Edit scopes.']]);
        }

        return array_map(fn ($z) => [
            'id' => $z['id'] ?? '',
            'name' => $z['name'] ?? '',
            'status' => $z['status'] ?? 'unknown',
            'name_servers' => $z['name_servers'] ?? [],
        ], $zones);
    }

    public function findZone(CloudflareAccount $account, string $zoneId): array
    {
        foreach ($this->zones($account) as $zone) {
            if ($zone['id'] === $zoneId) {
                return $zone;
            }
        }
        throw ValidationException::withMessages(['cloudflare_zone_id' => ['The selected zone is not accessible with this Cloudflare token.']]);
    }

    /** @return list<array<string, mixed>> */
    public function listRemoteRecords(CloudflareAccount $account, string $zoneId): array
    {
        try {
            $records = CloudflareClient::forAccount($account)->listDnsRecords($zoneId);
        } catch (CloudflareException $e) {
            throw ValidationException::withMessages(['cloudflare' => ['Unable to list DNS records: '.$e->getMessage()]]);
        }

        return array_map(fn ($r) => [
            'id' => $r['id'] ?? '',
            'type' => $r['type'] ?? '',
            'name' => $r['name'] ?? '',
            'content' => $r['content'] ?? '',
            'ttl' => $r['ttl'] ?? 1,
            'proxied' => (bool) ($r['proxied'] ?? false),
            'zone_id' => $zoneId,
            'zone_name' => $r['zone_name'] ?? null,
        ], $records);
    }

    /** Validate and normalise a DNS record payload before sending it to Cloudflare. */
    public function normalizeRecord(string $zoneName, array $data): array
    {
        $type = strtoupper((string) ($data['type'] ?? ''));
        if (! in_array($type, ['A', 'AAAA', 'CNAME', 'TXT'], true)) {
            throw ValidationException::withMessages(['type' => ['Record type must be A, AAAA, CNAME or TXT.']]);
        }
        $rawName = trim((string) ($data['name'] ?? ''));
        $zoneName = strtolower(rtrim($zoneName, '.'));
        $name = strtolower(rtrim($rawName, '.'));
        if ($name === '' || $name === '@') {
            $name = $zoneName;
        } elseif ($name === '*') {
            $name = '*.'.$zoneName;
        } elseif ($name !== $zoneName && ! str_ends_with($name, '.'.$zoneName)) {
            $name = $name.'.'.$zoneName;
        }
        if (strlen($name) > 253 || ! preg_match('/^(\*\.)?[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?)+$/', $name)) {
            throw ValidationException::withMessages(['name' => ['Enter a valid DNS name inside the selected zone (use @ for the zone apex).']]);
        }
        $content = trim((string) ($data['content'] ?? ''));
        if ($type === 'A' && ! filter_var($content, FILTER_VALIDATE_IP, FILTER_FLAG_IPV4)) {
            throw ValidationException::withMessages(['content' => ['An A record needs a valid IPv4 address.']]);
        }
        if ($type === 'AAAA' && ! filter_var($content, FILTER_VALIDATE_IP, FILTER_FLAG_IPV6)) {
            throw ValidationException::withMessages(['content' => ['An AAAA record needs a valid IPv6 address.']]);
        }
        if ($type === 'CNAME' && (! preg_match('/^[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?\.?$/', $content) || str_contains($content, '..'))) {
            throw ValidationException::withMessages(['content' => ['A CNAME target must be a hostname.']]);
        }
        if ($content === '' || strlen($content) > 2048) {
            throw ValidationException::withMessages(['content' => ['Content is required and must be at most 2048 characters.']]);
        }
        $ttl = (int) ($data['ttl'] ?? 1);
        if ($ttl !== 1 && ($ttl < 60 || $ttl > 86400)) {
            throw ValidationException::withMessages(['ttl' => ['TTL must be 1 (automatic) or between 60 and 86400 seconds.']]);
        }
        $proxied = (bool) ($data['proxied'] ?? false) && in_array($type, ['A', 'AAAA', 'CNAME'], true);

        return ['type' => $type, 'name' => $name, 'content' => $content, 'ttl' => $ttl, 'proxied' => $proxied];
    }

    public function createRecord(CloudflareAccount $account, string $zoneId, string $zoneName, array $data, ?string $domainId = null): DnsRecord
    {
        $payload = $this->normalizeRecord($zoneName, $data);
        try {
            $remote = CloudflareClient::forAccount($account)->createDnsRecord($zoneId, $payload);
        } catch (CloudflareException $e) {
            throw ValidationException::withMessages(['content' => ['Cloudflare rejected the record: '.$e->getMessage()]]);
        }

        return DnsRecord::create([
            'domain_id' => $domainId,
            'cloudflare_account_id' => $account->id,
            'zone_id' => $zoneId,
            'cloudflare_record_id' => $remote['id'] ?? null,
            'type' => $payload['type'],
            'name' => $payload['name'],
            'content' => $payload['content'],
            'ttl' => $payload['ttl'],
            'proxied' => $payload['proxied'],
            'status' => 'active',
            'synced_at' => now(),
        ]);
    }

    /** Create or update the Cloudflare record for a local DnsRecord row. */
    public function pushRecord(DnsRecord $record, CloudflareAccount $account, string $zoneName): DnsRecord
    {
        $payload = $this->normalizeRecord($zoneName, $record->only(['type', 'name', 'content', 'ttl', 'proxied']));
        $client = CloudflareClient::forAccount($account);
        try {
            if ($record->cloudflare_record_id) {
                // Preserve existing record details if the local row only overrides content.
                try {
                    $remote = $client->patchDnsRecord($record->zone_id, $record->cloudflare_record_id, $payload);
                } catch (CloudflareException $e) {
                    if (! str_contains(strtolower($e->getMessage()), 'not found') && ! str_contains($e->getMessage(), '81044')) {
                        throw $e;
                    }
                    $remote = $client->createDnsRecord($record->zone_id, $payload);
                }
            } else {
                $remote = $client->createDnsRecord($record->zone_id, $payload);
            }
            $record->update([
                'cloudflare_record_id' => $remote['id'] ?? $record->cloudflare_record_id,
                'name' => $payload['name'],
                'type' => $payload['type'],
                'content' => $payload['content'],
                'ttl' => $payload['ttl'],
                'proxied' => $payload['proxied'],
                'status' => 'active',
                'synced_at' => now(),
                'last_error' => null,
            ]);
        } catch (CloudflareException $e) {
            $record->update(['status' => 'error', 'last_error' => Str::limit($e->getMessage(), 500)]);
            throw ValidationException::withMessages(['cloudflare' => ['Cloudflare rejected the DNS record: '.$e->getMessage()]]);
        }

        return $record->fresh();
    }

    public function deleteRemoteRecord(DnsRecord $record): void
    {
        if (! $record->cloudflare_record_id || ! $record->cloudflare_account_id) {
            return;
        }
        $account = CloudflareAccount::find($record->cloudflare_account_id);
        if (! $account) {
            return;
        }
        try {
            CloudflareClient::forAccount($account)->deleteDnsRecord($record->zone_id, $record->cloudflare_record_id);
        } catch (CloudflareException $e) {
            // 81044 = record not found; treat as already deleted.
            if (! str_contains($e->getMessage(), '81044') && ! str_contains(strtolower($e->getMessage()), 'not found')) {
                throw $e;
            }
        }
    }
}
