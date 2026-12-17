<?php

namespace App\Services;

use App\Models\UptimeCheck;
use App\Models\UptimeMonitor;
use App\Services\Security\SsrfGuard;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\Http;
use Throwable;

class UptimeMonitorService
{
    public function __construct(
        private readonly AlertService $alerts,
    ) {}

    public function checkDue(): int
    {
        $monitors = UptimeMonitor::query()->where('enabled', true)->get();
        $checked = 0;
        foreach ($monitors as $monitor) {
            if ($monitor->last_checked_at && $monitor->last_checked_at->diffInSeconds(now()) < max(30, $monitor->interval_seconds - 5)) {
                continue;
            }
            $this->check($monitor);
            $checked++;
        }

        // Prune checks older than 14 days
        UptimeCheck::query()->where('checked_at', '<', now()->subDays(14))->delete();

        return $checked;
    }

    public function check(UptimeMonitor $monitor): UptimeCheck
    {
        $prevStatus = $monitor->status;
        $start = microtime(true);
        $status = 'down';
        $statusCode = null;
        $errorMessage = null;
        $sslExpiresAt = $monitor->ssl_expires_at;

        try {
            SsrfGuard::assertPublicUrl($monitor->url);
            $method = strtoupper($monitor->method ?: 'GET');
            $response = Http::timeout(max(2, min(30, $monitor->timeout_seconds)))
                ->withOptions(['verify' => true, 'allow_redirects' => ['max' => 5]])
                ->withHeaders(['User-Agent' => 'CloudPanel-UptimeMonitor/1.0'])
                ->send($method, $monitor->url);

            $statusCode = $response->status();
            $expected = $monitor->expected_status ?: 200;
            $statusOk = $statusCode === $expected || ($expected === 200 && $statusCode >= 200 && $statusCode < 300);

            if (! $statusOk) {
                $errorMessage = "Expected HTTP {$expected}, got {$statusCode}";
            } elseif ($monitor->keyword && ! str_contains($response->body(), $monitor->keyword)) {
                $errorMessage = "Keyword [{$monitor->keyword}] not found in response";
            } else {
                $status = 'up';
            }

            if (str_starts_with(strtolower($monitor->url), 'https://')) {
                $sslExpiresAt = $this->inspectSslExpiry($monitor->url) ?? $sslExpiresAt;
            }
        } catch (Throwable $e) {
            $errorMessage = mb_substr($e->getMessage(), 0, 400);
        }

        $latencyMs = (int) round((microtime(true) - $start) * 1000);
        $checkedAt = now();

        $check = UptimeCheck::create([
            'uptime_monitor_id' => $monitor->id,
            'status' => $status,
            'status_code' => $statusCode,
            'latency_ms' => $latencyMs,
            'error_message' => $errorMessage,
            'checked_at' => $checkedAt,
        ]);

        // Calculate 24h uptime percentage
        $since = now()->subHours(24);
        $total24 = UptimeCheck::query()->where('uptime_monitor_id', $monitor->id)->where('checked_at', '>=', $since)->count();
        $up24 = UptimeCheck::query()->where('uptime_monitor_id', $monitor->id)->where('checked_at', '>=', $since)->where('status', 'up')->count();
        $uptime24h = $total24 > 0 ? round(($up24 / $total24) * 100, 2) : ($status === 'up' ? 100.0 : 0.0);

        $consecutiveFailures = $status === 'down' ? ($monitor->consecutive_failures + 1) : 0;

        $monitor->update([
            'status' => $status,
            'last_status_code' => $statusCode,
            'last_latency_ms' => $latencyMs,
            'last_error' => $errorMessage,
            'ssl_expires_at' => $sslExpiresAt,
            'uptime_24h' => $uptime24h,
            'consecutive_failures' => $consecutiveFailures,
            'last_checked_at' => $checkedAt,
        ]);

        if ($status === 'down' && $consecutiveFailures >= 2) {
            $this->alerts->raise(
                'uptime_down',
                'critical',
                "Endpoint down: {$monitor->name}",
                "{$monitor->url} failed health check ({$errorMessage}).",
                $monitor,
                ['url' => $monitor->url, 'status_code' => $statusCode, 'latency_ms' => $latencyMs],
            );
        } elseif ($status === 'up' && $prevStatus === 'down') {
            $this->alerts->resolve('uptime_down', $monitor);
            $this->alerts->notifyEvent(
                'uptime_recovered',
                'info',
                "Endpoint recovered: {$monitor->name}",
                "{$monitor->url} is back online ({$statusCode} in {$latencyMs}ms).",
                ['url' => $monitor->url, 'latency_ms' => $latencyMs],
            );
        }

        return $check;
    }

    protected function inspectSslExpiry(string $url): ?Carbon
    {
        $host = parse_url($url, PHP_URL_HOST);
        $port = parse_url($url, PHP_URL_PORT) ?: 443;
        if (! is_string($host) || $host === '') {
            return null;
        }
        try {
            $ctx = stream_context_create([
                'ssl' => ['capture_peer_cert' => true, 'verify_peer' => false, 'verify_peer_name' => false],
            ]);
            $stream = @stream_socket_client("ssl://{$host}:{$port}", $errno, $errstr, 4, STREAM_CLIENT_CONNECT, $ctx);
            if (! $stream) {
                return null;
            }
            $params = stream_context_get_params($stream);
            fclose($stream);
            $cert = $params['options']['ssl']['peer_certificate'] ?? null;
            if (! $cert) {
                return null;
            }
            $parsed = openssl_x509_parse($cert);
            if (is_array($parsed) && isset($parsed['validTo_time_t'])) {
                return Carbon::createFromTimestamp((int) $parsed['validTo_time_t']);
            }
        } catch (Throwable) {
            return null;
        }

        return null;
    }
}
