<?php

namespace App\Services\Cloudflare;

use App\Models\CloudflareAccount;
use Illuminate\Http\Client\PendingRequest;
use Illuminate\Support\Facades\Http;

/**
 * Minimal Cloudflare API v4 client. Uses scoped API tokens (Bearer) only;
 * Global API Keys are never accepted or stored by the panel.
 */
class CloudflareClient
{
    public function __construct(private readonly string $token, private readonly ?string $baseUrl = null) {}

    public static function forAccount(CloudflareAccount $account): self
    {
        return new self((string) $account->api_token, (string) config('panel.cloudflare_api'));
    }

    protected function http(): PendingRequest
    {
        return Http::baseUrl(rtrim($this->baseUrl ?: (string) config('panel.cloudflare_api'), '/'))
            ->withToken($this->token)
            ->acceptJson()
            ->asJson()
            ->timeout(20)
            ->retry(2, 300, throw: false);
    }

    /** @return array<string, mixed> */
    protected function request(string $method, string $uri, array $data = [], array $query = []): array
    {
        $client = $this->http();
        $url = $uri.($query ? '?'.http_build_query($query) : '');
        $response = match (strtoupper($method)) {
            'GET' => $client->get($url),
            'POST' => $client->post($url, $data),
            'PUT' => $client->put($url, $data),
            'PATCH' => $client->patch($url, $data),
            'DELETE' => $client->delete($url, $data),
            default => throw new CloudflareException('Unsupported HTTP method'),
        };
        $json = $response->json();
        if (! $response->successful() || ! is_array($json) || ($json['success'] ?? false) !== true) {
            $messages = is_array($json) ? collect($json['errors'] ?? [])->map(fn ($e) => ($e['message'] ?? 'Cloudflare error').(isset($e['code']) ? ' (code '.$e['code'].')' : ''))->implode('; ') : '';
            throw new CloudflareException($messages ?: ('Cloudflare API request failed with HTTP '.$response->status()));
        }

        return $json;
    }

    public function verifyToken(): array
    {
        return $this->request('GET', '/user/tokens/verify')['result'] ?? [];
    }

    /** @return list<array<string, mixed>> */
    public function listZones(): array
    {
        $zones = [];
        $page = 1;
        do {
            $json = $this->request('GET', '/zones', query: ['per_page' => 50, 'page' => $page]);
            $batch = $json['result'] ?? [];
            $zones = array_merge($zones, $batch);
            $totalPages = (int) ($json['result_info']['total_pages'] ?? 1);
            $page++;
        } while ($page <= $totalPages && $page <= 20);

        return $zones;
    }

    public function getZone(string $zoneId): array
    {
        return $this->request('GET', '/zones/'.rawurlencode($zoneId))['result'] ?? [];
    }

    /** @return list<array<string, mixed>> */
    public function listDnsRecords(string $zoneId, ?string $name = null, ?string $type = null): array
    {
        $query = ['per_page' => 100];
        if ($name) {
            $query['name'] = $name;
        }
        if ($type) {
            $query['type'] = $type;
        }
        $records = [];
        $page = 1;
        do {
            $json = $this->request('GET', '/zones/'.rawurlencode($zoneId).'/dns_records', query: array_merge($query, ['page' => $page]));
            $records = array_merge($records, $json['result'] ?? []);
            $totalPages = (int) ($json['result_info']['total_pages'] ?? 1);
            $page++;
        } while ($page <= $totalPages && $page <= 10);

        return $records;
    }

    public function createDnsRecord(string $zoneId, array $data): array
    {
        return $this->request('POST', '/zones/'.rawurlencode($zoneId).'/dns_records', $data)['result'] ?? [];
    }

    public function updateDnsRecord(string $zoneId, string $recordId, array $data): array
    {
        // Cloudflare's PUT requires the complete record; callers merge existing fields when needed.
        return $this->request('PUT', '/zones/'.rawurlencode($zoneId).'/dns_records/'.rawurlencode($recordId), $data)['result'] ?? [];
    }

    public function patchDnsRecord(string $zoneId, string $recordId, array $data): array
    {
        return $this->request('PATCH', '/zones/'.rawurlencode($zoneId).'/dns_records/'.rawurlencode($recordId), $data)['result'] ?? [];
    }

    public function deleteDnsRecord(string $zoneId, string $recordId): void
    {
        $this->request('DELETE', '/zones/'.rawurlencode($zoneId).'/dns_records/'.rawurlencode($recordId));
    }
}
