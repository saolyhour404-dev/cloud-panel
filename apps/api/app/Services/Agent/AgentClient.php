<?php

namespace App\Services\Agent;

use App\Models\Node;
use Illuminate\Http\Client\ConnectionException;
use Illuminate\Http\Client\PendingRequest;
use Illuminate\Http\Client\Response;
use Illuminate\Support\Facades\Http;
use Throwable;

/**
 * Signed HTTP/WebSocket client for one node agent. The browser never receives
 * agent URLs or tokens; every infrastructure operation goes through this class.
 */
class AgentClient
{
    public function __construct(public readonly Node $node) {}

    public static function for(Node $node): self
    {
        return new self($node);
    }

    public function baseUrl(): string
    {
        return rtrim($this->node->agent_url, '/');
    }

    public function token(): string
    {
        return (string) $this->node->agent_token;
    }

    /** Path + query used both in the request URL and in the signature. */
    public function pathWithQuery(string $path, array $query = []): string
    {
        $path = '/'.ltrim($path, '/');
        if ($query === []) {
            return $path;
        }

        return $path.'?'.http_build_query($query, '', '&', PHP_QUERY_RFC3986);
    }

    /** Build the signed headers for a raw body whose digest is already known. */
    public function signedHeadersForDigest(string $method, string $pathWithQuery, string $bodyDigest): array
    {
        $timestamp = (string) time();

        return [
            'X-Agent-Timestamp' => $timestamp,
            'X-Agent-Signature' => AgentSigner::signWithDigest($this->token(), $timestamp, $method, $pathWithQuery, $bodyDigest),
            'Accept' => 'application/json',
        ];
    }

    public function signedHeaders(string $method, string $pathWithQuery, string $body = ''): array
    {
        return $this->signedHeadersForDigest($method, $pathWithQuery, hash('sha256', $body));
    }

    /** Signed URL path for the WebSocket gateway (empty body, GET). */
    public function webSocketPathWithQuery(string $pathWithQuery): array
    {
        [$timestamp, $signature] = AgentSigner::headers($this->token(), 'GET', $pathWithQuery, '');

        return ['path' => $pathWithQuery, 'timestamp' => $timestamp, 'signature' => $signature];
    }

    protected function http(int $timeout = 60): PendingRequest
    {
        $client = Http::timeout($timeout)->connectTimeout(min(10, $timeout));

        if (str_starts_with(strtolower($this->baseUrl()), 'https://')) {
            // Agents on remote nodes should use a publicly trusted certificate or
            // the panel's private CA configured through AGENT_CA_BUNDLE.
            $ca = config('panel.agent_ca_bundle') ?: env('AGENT_CA_BUNDLE');
            if ($ca) {
                $client = $client->withOptions(['verify' => $ca]);
            }
        }

        return $client;
    }

    /**
     * Perform a signed request. Returns the decoded "data" envelope produced by the agent.
     *
     * @throws AgentException
     */
    public function request(string $method, string $path, array $query = [], ?array $json = null, int $timeout = 60): mixed
    {
        $method = strtoupper($method);
        $pathWithQuery = $this->pathWithQuery($path, $query);
        $body = $json !== null ? json_encode($json, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR) : '';
        $headers = $this->signedHeaders($method, $pathWithQuery, $body);

        try {
            $request = $this->http($timeout)->withHeaders($headers);
            if ($json !== null) {
                $request = $request->withBody($body, 'application/json');
            }
            $response = $request->send($method, $this->baseUrl().$pathWithQuery);
        } catch (ConnectionException $e) {
            throw new AgentException('Node agent is unreachable: '.$e->getMessage(), 0, 'agent_unreachable');
        } catch (Throwable $e) {
            throw new AgentException('Node agent request failed: '.$e->getMessage(), 0, 'agent_request_failed');
        }

        return $this->decode($response);
    }

    protected function decode(Response $response): mixed
    {
        $json = null;
        try {
            $json = $response->json();
        } catch (Throwable) {
            // non-JSON response (proxy error, HTML gateway page, etc.)
        }

        if (! $response->successful()) {
            $message = is_array($json) ? ($json['message'] ?? 'Agent operation failed') : ('Agent operation failed with HTTP '.$response->status());
            throw new AgentException(
                message: $message,
                status: $response->status(),
                errorCode: is_array($json) ? ($json['code'] ?? null) : null,
                logs: is_array($json) ? (string) ($json['logs'] ?? '') : '',
                details: is_array($json) ? ($json['details'] ?? []) : [],
            );
        }

        if (! is_array($json)) {
            throw new AgentException('Agent returned an invalid response', $response->status(), 'invalid_agent_response');
        }

        return $json['data'] ?? $json;
    }

    /**
     * Upload a file as a raw octet-stream body, signing its SHA-256 digest.
     *
     * @throws AgentException
     */
    public function uploadFile(string $method, string $path, array $query, string $filePath, int $timeout = 600): mixed
    {
        if (! is_file($filePath) || ! is_readable($filePath)) {
            throw new AgentException('Upload file is missing or unreadable', 0, 'upload_missing');
        }
        $method = strtoupper($method);
        $pathWithQuery = $this->pathWithQuery($path, $query);
        $digest = hash_file('sha256', $filePath);
        $headers = $this->signedHeadersForDigest($method, $pathWithQuery, $digest);
        $headers['Content-Type'] = 'application/octet-stream';
        $handle = fopen($filePath, 'rb');
        if ($handle === false) {
            throw new AgentException('Unable to open upload file', 0, 'upload_unreadable');
        }

        try {
            $response = $this->http($timeout)->withHeaders($headers)->withBody($handle, 'application/octet-stream')->send($method, $this->baseUrl().$pathWithQuery);
        } catch (ConnectionException $e) {
            throw new AgentException('Node agent is unreachable: '.$e->getMessage(), 0, 'agent_unreachable');
        } finally {
            if (is_resource($handle)) {
                fclose($handle);
            }
        }

        return $this->decode($response);
    }

    public function uploadContents(string $method, string $path, array $query, string $contents, int $timeout = 120, string $contentType = 'application/octet-stream'): mixed
    {
        $method = strtoupper($method);
        $pathWithQuery = $this->pathWithQuery($path, $query);
        $headers = $this->signedHeaders($method, $pathWithQuery, $contents);
        $headers['Content-Type'] = $contentType;

        try {
            $response = $this->http($timeout)->withHeaders($headers)->withBody($contents, $contentType)->send($method, $this->baseUrl().$pathWithQuery);
        } catch (ConnectionException $e) {
            throw new AgentException('Node agent is unreachable: '.$e->getMessage(), 0, 'agent_unreachable');
        }

        return $this->decode($response);
    }

    /**
     * Stream a binary response from the agent to a local file. Returns bytes written.
     *
     * @throws AgentException
     */
    public function downloadToFile(string $path, array $query, string $sinkPath, int $timeout = 1800): int
    {
        $pathWithQuery = $this->pathWithQuery($path, $query);
        $headers = $this->signedHeaders('GET', $pathWithQuery, '');
        @mkdir(dirname($sinkPath), 0775, true);

        try {
            $response = $this->http($timeout)
                ->withHeaders($headers)
                ->withOptions(['sink' => $sinkPath])
                ->get($this->baseUrl().$pathWithQuery);
        } catch (ConnectionException $e) {
            throw new AgentException('Node agent is unreachable: '.$e->getMessage(), 0, 'agent_unreachable');
        }

        if (! $response->successful()) {
            $json = null;
            try {
                $json = json_decode((string) @file_get_contents($sinkPath), true);
            } catch (Throwable) {
                // ignore
            }
            @unlink($sinkPath);
            throw new AgentException(
                message: is_array($json) ? ($json['message'] ?? 'Agent download failed') : 'Agent download failed with HTTP '.$response->status(),
                status: $response->status(),
                errorCode: is_array($json) ? ($json['code'] ?? null) : null,
                logs: is_array($json) ? (string) ($json['logs'] ?? '') : '',
            );
        }

        clearstatcache(true, $sinkPath);

        return is_file($sinkPath) ? (int) filesize($sinkPath) : 0;
    }

    /** Stream a raw agent response (file editor content, zip download) to the browser. */
    public function rawGet(string $path, array $query = [], int $timeout = 300): Response
    {
        $pathWithQuery = $this->pathWithQuery($path, $query);
        $headers = $this->signedHeaders('GET', $pathWithQuery, '');

        try {
            $response = $this->http($timeout)->withHeaders($headers)->get($this->baseUrl().$pathWithQuery);
        } catch (ConnectionException $e) {
            throw new AgentException('Node agent is unreachable: '.$e->getMessage(), 0, 'agent_unreachable');
        }

        if (! $response->successful()) {
            $json = null;
            try {
                $json = $response->json();
            } catch (Throwable) {
                // ignore
            }
            throw new AgentException(
                message: is_array($json) ? ($json['message'] ?? 'Agent request failed') : 'Agent request failed with HTTP '.$response->status(),
                status: $response->status(),
                errorCode: is_array($json) ? ($json['code'] ?? null) : null,
            );
        }

        return $response;
    }

    // ---- Typed helpers -------------------------------------------------

    public function health(int $timeout = 10): array
    {
        return $this->request('GET', '/health', timeout: $timeout);
    }

    public function metrics(int $timeout = 15): array
    {
        return $this->request('GET', '/metrics', timeout: $timeout);
    }

    public function ping(int $timeout = 5): bool
    {
        try {
            $live = $this->http($timeout)->get($this->baseUrl().'/livez');

            return $live->successful() && ($live->json('status') === 'ok');
        } catch (Throwable) {
            return false;
        }
    }

    public function listContainers(bool $all = true, int $timeout = 30): array
    {
        return $this->request('GET', '/v1/containers', ['all' => $all ? '1' : '0'], timeout: $timeout);
    }

    public function traefikCertificates(int $timeout = 20): array
    {
        return $this->request('GET', '/v1/traefik/certificates', timeout: $timeout);
    }

    public function syncTraefikDynamic(string $key, ?string $yaml, ?string $certPem = null, ?string $keyPem = null, int $timeout = 30): array
    {
        return $this->request('PUT', '/v1/traefik/dynamic/'.rawurlencode($key), json: [
            'yaml' => $yaml,
            'cert_pem' => $certPem,
            'key_pem' => $keyPem,
        ], timeout: $timeout);
    }

    public function removeTraefikDynamic(string $key, int $timeout = 30): array
    {
        return $this->request('DELETE', '/v1/traefik/dynamic/'.rawurlencode($key), timeout: $timeout);
    }

    public function dockerDiskUsage(int $timeout = 30): array
    {
        return $this->request('GET', '/v1/system/disk', timeout: $timeout);
    }

    public function pruneSystem(bool $all = false, bool $volumes = false, int $timeout = 300): array
    {
        return $this->request('POST', '/v1/system/prune', json: ['all' => $all, 'volumes' => $volumes], timeout: $timeout);
    }

    /**
     * Open public ports in the node's host firewall (UFW or firewalld).
     *
     * @param  array<int, array{port: int, protocol: string}>  $ports
     */
    public function firewallAllow(array $ports, int $timeout = 60): array
    {
        return $this->request('POST', '/v1/firewall/allow', json: ['ports' => $ports], timeout: $timeout);
    }

    /**
     * Close public ports previously opened in the node's host firewall.
     *
     * @param  array<int, array{port: int, protocol: string}>  $ports
     */
    public function firewallRevoke(array $ports, int $timeout = 60): array
    {
        return $this->request('POST', '/v1/firewall/revoke', json: ['ports' => $ports], timeout: $timeout);
    }

    public function firewallStatus(int $timeout = 60): array
    {
        return $this->request('GET', '/v1/firewall/status', timeout: $timeout);
    }

    public function firewallAddRule(array $rule, int $timeout = 60): array
    {
        return $this->request('POST', '/v1/firewall/rules', json: $rule, timeout: $timeout);
    }

    public function firewallDeleteRule(string $rule, int $timeout = 60): array
    {
        return $this->request('DELETE', '/v1/firewall/rules/'.rawurlencode($rule), timeout: $timeout);
    }

    public function fail2banStatus(int $timeout = 60): array
    {
        return $this->request('GET', '/v1/fail2ban/status', timeout: $timeout);
    }

    public function fail2banUnban(string $jail, string $ip, int $timeout = 60): array
    {
        return $this->request('POST', '/v1/fail2ban/unban', json: ['jail' => $jail, 'ip' => $ip], timeout: $timeout);
    }

    public function fail2banAction(string $action, int $timeout = 60): array
    {
        return $this->request('POST', '/v1/fail2ban/action', json: ['action' => $action], timeout: $timeout);
    }

    public function runContainer(array $spec, int $timeout = 600): array
    {
        return $this->request('POST', '/v1/containers/run', json: $spec, timeout: $timeout);
    }

    public function containerStatus(string $name, int $timeout = 15): array
    {
        return $this->request('GET', '/v1/containers/'.rawurlencode($name).'/status', timeout: $timeout);
    }

    public function containerAction(string $name, string $action, int $timeout = 60): array
    {
        if (! in_array($action, ['start', 'stop', 'restart', 'kill'], true)) {
            throw new AgentException('Unsupported container action');
        }

        return $this->request('POST', '/v1/containers/'.rawurlencode($name).'/'.$action, timeout: $timeout);
    }

    public function removeContainer(string $name, bool $force = true, bool $volumes = false, int $timeout = 60): void
    {
        $this->request('DELETE', '/v1/containers/'.rawurlencode($name), ['force' => $force ? '1' : '0', 'volumes' => $volumes ? '1' : '0'], timeout: $timeout);
    }

    public function removeVolume(string $name, int $timeout = 60): void
    {
        $this->request('DELETE', '/v1/volumes/'.rawurlencode($name), timeout: $timeout);
    }

    public function syncVolumeTar(string $volume, string $tarPath, bool $clean = false, int $timeout = 300): array
    {
        return $this->uploadFile(
            'POST',
            '/v1/volumes/'.rawurlencode($volume).'/sync-tar',
            $clean ? ['clean' => '1'] : [],
            $tarPath,
            $timeout,
        );
    }

    public function exportVolumeTar(string $volume, string $sinkPath, int $timeout = 600): int
    {
        return $this->downloadToFile('/v1/volumes/'.rawurlencode($volume).'/backup/export', [], $sinkPath, $timeout);
    }

    public function logs(string $name, int $tail = 200, bool $timestamps = true, int $timeout = 30): string
    {
        $data = $this->request('GET', '/v1/containers/'.rawurlencode($name).'/logs', ['tail' => $tail, 'timestamps' => $timestamps ? '1' : '0'], timeout: $timeout);

        return (string) ($data['logs'] ?? '');
    }

    public function stats(string $name, int $timeout = 20): array
    {
        return $this->request('GET', '/v1/containers/'.rawurlencode($name).'/stats', timeout: $timeout);
    }

    public function exec(string $name, array $cmd, array $env = [], ?string $input = null, int $timeoutMs = 600000, int $timeout = 620): array
    {
        $payload = ['cmd' => array_values($cmd), 'timeout_ms' => $timeoutMs];
        if ($env !== []) {
            $payload['env'] = $env;
        }
        if ($input !== null) {
            $payload['input_base64'] = base64_encode($input);
        }

        return $this->request('POST', '/v1/containers/'.rawurlencode($name).'/exec', json: $payload, timeout: $timeout);
    }

    public function sendStdin(string $name, string $input, int $timeout = 15): void
    {
        $this->request('POST', '/v1/containers/'.rawurlencode($name).'/stdin', json: ['input' => $input], timeout: $timeout);
    }

    public function pullImage(string $image, ?array $registry = null, int $timeout = 1200): array
    {
        return $this->request('POST', '/v1/images/pull', json: ['image' => $image, 'registry' => $registry], timeout: $timeout);
    }

    /**
     * Upload a build context tarball and build an image on the node.
     *
     * @throws AgentException
     */
    public function buildImage(string $tarPath, string $tag, ?string $dockerfile = null, array $buildArgs = [], array $labels = [], bool $noCache = false, int $timeout = 2460): array
    {
        $query = ['tag' => $tag];
        if ($dockerfile) {
            $query['dockerfile'] = $dockerfile;
        }
        if ($buildArgs !== []) {
            $query['buildArgs'] = self::base64Url(json_encode($buildArgs, JSON_THROW_ON_ERROR));
        }
        if ($labels !== []) {
            $query['labels'] = self::base64Url(json_encode($labels, JSON_THROW_ON_ERROR));
        }
        if ($noCache) {
            $query['noCache'] = '1';
        }

        return $this->uploadFile('POST', '/v1/builds', $query, $tarPath, $timeout);
    }

    /**
     * Upload a build context and stream live Docker build events from the agent.
     * Falls back to a regular JSON response when talking to an older agent.
     *
     * @param  callable(array<string, mixed>): void  $onEvent
     * @return array<string, mixed>
     *
     * @throws AgentException
     */
    public function buildImageStreaming(string $tarPath, string $tag, ?string $dockerfile = null, array $buildArgs = [], array $labels = [], bool $noCache = false, int $timeout = 2460, ?callable $onEvent = null): array
    {
        if (! is_file($tarPath) || ! is_readable($tarPath)) {
            throw new AgentException('Upload file is missing or unreadable', 0, 'upload_missing');
        }
        $query = ['tag' => $tag, 'stream' => '1'];
        if ($dockerfile) {
            $query['dockerfile'] = $dockerfile;
        }
        if ($buildArgs !== []) {
            $query['buildArgs'] = self::base64Url(json_encode($buildArgs, JSON_THROW_ON_ERROR));
        }
        if ($labels !== []) {
            $query['labels'] = self::base64Url(json_encode($labels, JSON_THROW_ON_ERROR));
        }
        if ($noCache) {
            $query['noCache'] = '1';
        }

        $pathWithQuery = $this->pathWithQuery('/v1/builds', $query);
        $digest = hash_file('sha256', $tarPath);
        $headers = $this->signedHeadersForDigest('POST', $pathWithQuery, $digest);
        $headers['Content-Type'] = 'application/octet-stream';
        $headers['Accept'] = 'application/x-ndjson, application/json';
        $handle = fopen($tarPath, 'rb');
        if ($handle === false) {
            throw new AgentException('Unable to open upload file', 0, 'upload_unreadable');
        }

        $startedAt = microtime(true);
        $deadline = $startedAt + max(1, $timeout);

        try {
            // Streaming requests must not use a transport timeout above ~2147 seconds
            // (2^31 microseconds): cURL overflows on Windows and aborts immediately with
            // a misleading "Connection refused". Keep only the connect timeout on the
            // transport and enforce the overall build deadline while reading the stream.
            $response = $this->http($timeout)
                ->timeout(0)
                ->connectTimeout(min(10, $timeout))
                ->withHeaders($headers)
                ->withOptions(['stream' => true])
                ->withBody($handle, 'application/octet-stream')
                ->send('POST', $this->baseUrl().$pathWithQuery);
        } catch (ConnectionException $e) {
            throw new AgentException('Node agent is unreachable: '.$e->getMessage(), 0, 'agent_unreachable');
        } catch (Throwable $e) {
            throw new AgentException('Node agent request failed: '.$e->getMessage(), 0, 'agent_request_failed');
        } finally {
            if (is_resource($handle)) {
                fclose($handle);
            }
        }

        $stream = $response->toPsrResponse()->getBody();
        $contentType = strtolower((string) $response->header('Content-Type'));

        if (! $response->successful()) {
            $raw = (string) $stream;
            $json = json_decode($raw, true);
            throw new AgentException(
                message: is_array($json) ? ($json['message'] ?? 'Agent operation failed') : ('Agent operation failed with HTTP '.$response->status()),
                status: $response->status(),
                errorCode: is_array($json) ? ($json['code'] ?? null) : null,
                logs: is_array($json) ? (string) ($json['logs'] ?? '') : '',
                details: is_array($json) ? ($json['details'] ?? []) : [],
            );
        }

        if (! str_contains($contentType, 'ndjson')) {
            $raw = (string) $stream;
            $json = json_decode($raw, true);
            if (! is_array($json)) {
                throw new AgentException('Agent returned an invalid response', $response->status(), 'invalid_agent_response');
            }

            return $json['data'] ?? $json;
        }

        $buffer = '';
        $result = null;
        $failure = null;
        $consume = function (string $line) use (&$result, &$failure, $onEvent): void {
            $line = trim($line);
            if ($line === '') {
                return;
            }
            $event = json_decode($line, true);
            if (! is_array($event)) {
                return;
            }
            $type = $event['type'] ?? null;
            if ($type === 'log') {
                if ($onEvent !== null) {
                    $onEvent($event);
                }
            } elseif ($type === 'result') {
                $result = is_array($event['data'] ?? null) ? $event['data'] : null;
            } elseif ($type === 'error') {
                $failure = [
                    'message' => (string) ($event['message'] ?? 'Docker build failed'),
                    'logs' => (string) ($event['logs'] ?? ''),
                ];
            }
        };

        try {
            while (! $stream->eof()) {
                if (microtime(true) > $deadline) {
                    throw new AgentException("Build stream timed out after {$timeout} seconds", 0, 'agent_stream_timeout');
                }
                $chunk = $stream->read(16384);
                if ($chunk === '') {
                    usleep(10000);

                    continue;
                }
                $buffer .= $chunk;
                while (($pos = strpos($buffer, "\n")) !== false) {
                    $line = substr($buffer, 0, $pos);
                    $buffer = substr($buffer, $pos + 1);
                    $consume($line);
                }
            }
            if (trim($buffer) !== '') {
                $consume($buffer);
            }
        } catch (AgentException $e) {
            throw $e;
        } catch (Throwable $e) {
            throw new AgentException('Build log stream interrupted: '.$e->getMessage(), 0, 'agent_stream_failed');
        }

        if ($failure !== null) {
            throw new AgentException($failure['message'], 422, 'build_failed', $failure['logs']);
        }
        if (! is_array($result)) {
            throw new AgentException('Agent stream ended before the build completed', 502, 'invalid_agent_response');
        }

        return $result;
    }

    public function composeUp(string $project, string $service, array $meta, string $tarPath, int $timeout = 1860): array
    {
        return $this->uploadFile('POST', '/v1/compose/up', [
            'project' => $project,
            'service' => $service,
            'meta' => self::base64Url(json_encode($meta, JSON_THROW_ON_ERROR)),
        ], $tarPath, $timeout);
    }

    public function composeDown(string $project, string $directory, string $composeFile): void
    {
        $this->request('POST', '/v1/compose/down', json: ['project' => $project, 'directory' => $directory, 'composeFile' => $composeFile]);
    }

    public static function base64Url(string $value): string
    {
        return rtrim(strtr(base64_encode($value), '+/', '-_'), '=');
    }
}
