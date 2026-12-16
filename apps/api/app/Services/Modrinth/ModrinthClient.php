<?php

namespace App\Services\Modrinth;

use Illuminate\Http\Client\ConnectionException;
use Illuminate\Http\Client\Response;
use Illuminate\Support\Facades\Http;
use Throwable;

/**
 * Minimal client for the public Modrinth API (https://docs.modrinth.com/api/).
 *
 * Only read-only endpoints are used: search, project, project versions, version,
 * tags and CDN downloads. A uniquely identifying User-Agent header is sent on
 * every request as required by Modrinth.
 */
class ModrinthClient
{
    public function baseUrl(): string
    {
        return rtrim((string) config('panel.modrinth_api_url', 'https://api.modrinth.com/v2'), '/');
    }

    public function userAgent(): string
    {
        $agent = trim((string) config('panel.modrinth_user_agent', ''));

        return $agent !== '' ? $agent : 'cloud-panel/1.0.0 (self-hosted Minecraft server panel)';
    }

    /**
     * @param  array<string, string|int>  $query
     * @return array<mixed>
     */
    protected function request(string $path, array $query = [], int $timeout = 20): array
    {
        try {
            $response = Http::timeout($timeout)
                ->connectTimeout(min(8, $timeout))
                ->withHeaders([
                    'User-Agent' => $this->userAgent(),
                    'Accept' => 'application/json',
                ])
                ->get($this->baseUrl().'/'.ltrim($path, '/'), $query);
        } catch (ConnectionException $e) {
            throw new ModrinthException('Modrinth API is unreachable. Check outbound internet access from the API container. ('.$e->getMessage().')');
        } catch (Throwable $e) {
            throw new ModrinthException('Modrinth API request failed: '.$e->getMessage());
        }

        return $this->decode($response);
    }

    /** @return array<mixed> */
    protected function decode(Response $response): array
    {
        if (! $response->successful()) {
            $json = null;
            try {
                $json = $response->json();
            } catch (Throwable) {
                // non-JSON error body
            }
            $detail = is_array($json) ? trim((string) ($json['description'] ?? $json['error'] ?? '')) : '';
            $status = $response->status();
            $message = match (true) {
                $status === 404 => 'The requested Modrinth project or version was not found.',
                $status === 429 => 'Modrinth API rate limit reached (300 requests per minute per IP). Wait a minute and try again.',
                $status >= 500 => "Modrinth API is temporarily unavailable (HTTP {$status}). Try again shortly.",
                default => 'Modrinth API rejected the request'.($detail !== '' ? ': '.$detail : " (HTTP {$status})."),
            };
            throw new ModrinthException($message, $status);
        }

        $data = $response->json();
        if (! is_array($data)) {
            throw new ModrinthException('Modrinth API returned an unexpected response.');
        }

        return $data;
    }

    /**
     * GET /search — facets is the raw JSON string expected by Modrinth.
     *
     * @return array{hits?: array<int, array<string, mixed>>, offset?: int, limit?: int, total_hits?: int}
     */
    public function search(string $query, string $facets, string $index, int $offset, int $limit): array
    {
        return $this->request('/search', [
            'query' => $query,
            'facets' => $facets,
            'index' => $index,
            'offset' => $offset,
            'limit' => $limit,
        ]);
    }

    /** GET /project/{id|slug} */
    public function project(string $idOrSlug): array
    {
        return $this->request('/project/'.rawurlencode($idOrSlug));
    }

    /**
     * GET /project/{id|slug}/version with optional JSON-encoded loaders and
     * game_versions filters. Returns the newest versions first (Modrinth order).
     *
     * @param  string[]  $loaders
     * @param  string[]  $gameVersions
     * @return array<int, array<string, mixed>>
     */
    public function projectVersions(string $idOrSlug, array $loaders = [], array $gameVersions = [], bool $includeChangelog = false): array
    {
        $query = ['include_changelog' => $includeChangelog ? 'true' : 'false'];
        if ($loaders !== []) {
            $query['loaders'] = json_encode(array_values($loaders), JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
        }
        if ($gameVersions !== []) {
            $query['game_versions'] = json_encode(array_values($gameVersions), JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
        }
        $data = $this->request('/project/'.rawurlencode($idOrSlug).'/version', $query);

        return array_is_list($data) ? $data : [];
    }

    /** GET /version/{id} */
    public function version(string $id): array
    {
        return $this->request('/version/'.rawurlencode($id));
    }

    /**
     * GET /tag/{type} — loader, game_version, project_type, category, ...
     *
     * @return array<int, array<string, mixed>>
     */
    public function tags(string $type): array
    {
        $data = $this->request('/tag/'.rawurlencode($type));

        return array_is_list($data) ? $data : [];
    }

    public function isAllowedDownloadUrl(string $url): bool
    {
        $parts = parse_url($url);
        if (! is_array($parts) || strtolower((string) ($parts['scheme'] ?? '')) !== 'https') {
            return false;
        }
        $host = strtolower((string) ($parts['host'] ?? ''));
        $allowed = array_map('strtolower', (array) config('panel.modrinth_download_hosts', ['cdn.modrinth.com', 'cdn-raw.modrinth.com']));

        return $host !== '' && in_array($host, $allowed, true) && ! isset($parts['user']) && ! isset($parts['pass']);
    }

    /**
     * Download a Modrinth CDN file to a local temporary path, streaming it to
     * disk and verifying its size and hashes before returning.
     *
     * @return array{size: int, sha512: string, sha1: string}
     */
    public function download(string $url, string $destination, ?string $expectedSha512 = null, ?string $expectedSha1 = null, int $maxBytes = 104857600): array
    {
        if (! $this->isAllowedDownloadUrl($url)) {
            throw new ModrinthException('Refused to download a file from an untrusted host. Only Modrinth CDN URLs are allowed.');
        }
        $dir = dirname($destination);
        if (! is_dir($dir)) {
            @mkdir($dir, 0775, true);
        }
        @unlink($destination);

        try {
            $response = Http::timeout(300)
                ->connectTimeout(10)
                ->withHeaders(['User-Agent' => $this->userAgent()])
                ->withOptions(['sink' => $destination, 'allow_redirects' => false])
                ->get($url);
        } catch (ConnectionException $e) {
            @unlink($destination);
            throw new ModrinthException('Download failed: Modrinth CDN is unreachable. ('.$e->getMessage().')');
        } catch (Throwable $e) {
            @unlink($destination);
            throw new ModrinthException('Download failed: '.$e->getMessage());
        }

        if (! $response->successful()) {
            @unlink($destination);
            throw new ModrinthException('Modrinth CDN returned HTTP '.$response->status().' while downloading the file.', $response->status());
        }

        clearstatcache(true, $destination);
        $size = is_file($destination) ? (int) filesize($destination) : 0;
        if ($size <= 0) {
            @unlink($destination);
            throw new ModrinthException('Downloaded file is empty.');
        }
        if ($size > $maxBytes) {
            @unlink($destination);
            throw new ModrinthException('File is larger than the 100 MB upload limit supported by the panel.');
        }

        $sha512 = (string) hash_file('sha512', $destination);
        $sha1 = (string) hash_file('sha1', $destination);
        if (is_string($expectedSha512) && $expectedSha512 !== '' && ! hash_equals(strtolower($expectedSha512), $sha512)) {
            @unlink($destination);
            throw new ModrinthException('Downloaded file failed SHA-512 integrity verification. The download was aborted.');
        }
        if (is_string($expectedSha1) && $expectedSha1 !== '' && ! hash_equals(strtolower($expectedSha1), $sha1)) {
            @unlink($destination);
            throw new ModrinthException('Downloaded file failed SHA-1 integrity verification. The download was aborted.');
        }

        return ['size' => $size, 'sha512' => $sha512, 'sha1' => $sha1];
    }
}
