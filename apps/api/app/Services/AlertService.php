<?php

namespace App\Services;

use App\Models\Alert;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Log;
use Throwable;

class AlertService
{
    public function __construct(private readonly SettingsService $settings) {}

    /**
     * Raise (or refresh) an alert. Open alerts are deduplicated per type and
     * subject so repeated monitoring runs do not flood the dashboard.
     */
    public function raise(string $type, string $severity, string $title, string $message, ?Model $alertable = null, array $metadata = []): Alert
    {
        $query = Alert::query()->where('type', $type)->whereIn('status', ['open', 'acknowledged']);
        if ($alertable) {
            $query->where('alertable_type', $alertable->getMorphClass())->where('alertable_id', $alertable->getKey());
        } else {
            $query->whereNull('alertable_id');
        }
        $existing = $query->first();

        if ($existing) {
            $existing->update(['severity' => $severity, 'title' => $title, 'message' => $message, 'metadata' => $metadata ?: $existing->metadata]);

            return $existing;
        }

        $alert = Alert::create([
            'type' => $type,
            'severity' => $severity,
            'title' => $title,
            'message' => $message,
            'status' => 'open',
            'alertable_type' => $alertable?->getMorphClass(),
            'alertable_id' => $alertable?->getKey(),
            'metadata' => $metadata ?: null,
            'triggered_at' => now(),
        ]);

        $this->notify($alert);

        return $alert;
    }

    public function resolve(string $type, ?Model $alertable = null): int
    {
        $query = Alert::query()->where('type', $type)->whereIn('status', ['open', 'acknowledged']);
        if ($alertable) {
            $query->where('alertable_type', $alertable->getMorphClass())->where('alertable_id', $alertable->getKey());
        }

        return $query->update(['status' => 'resolved', 'resolved_at' => now()]);
    }

    public function resolveByType(string $type): int
    {
        return Alert::query()->where('type', $type)->whereIn('status', ['open', 'acknowledged'])
            ->update(['status' => 'resolved', 'resolved_at' => now()]);
    }

    /** Deliver alert notifications to an optional webhook (Slack/Discord-compatible JSON). */
    protected function notify(Alert $alert): void
    {
        $url = $this->settings->get('alert_webhook_url');
        if (! is_string($url) || $url === '') {
            return;
        }

        // Basic SSRF guard: only public http(s) endpoints are called.
        $scheme = strtolower((string) parse_url($url, PHP_URL_SCHEME));
        $host = (string) parse_url($url, PHP_URL_HOST);
        if (! in_array($scheme, ['http', 'https'], true) || $host === '' || $this->isPrivateHost($host)) {
            Log::warning('Alert webhook URL rejected by SSRF guard', ['host' => $host]);

            return;
        }

        try {
            $secret = (string) ($this->settings->get('alert_webhook_secret') ?? '');
            $payload = json_encode([
                'text' => "[{$alert->severity}] {$alert->title}: {$alert->message}",
                'alert' => [
                    'type' => $alert->type,
                    'severity' => $alert->severity,
                    'title' => $alert->title,
                    'message' => $alert->message,
                    'triggered_at' => $alert->triggered_at?->toIso8601String(),
                ],
            ], JSON_UNESCAPED_SLASHES);
            $headers = ['Content-Type' => 'application/json'];
            if ($secret !== '') {
                $headers['X-Cloud-Panel-Signature'] = hash_hmac('sha256', $payload, $secret);
            }
            Http::timeout(5)->withHeaders($headers)->withBody($payload, 'application/json')->post($url);
        } catch (Throwable $e) {
            Log::warning('Alert webhook delivery failed', ['error' => $e->getMessage()]);
        }
    }

    protected function isPrivateHost(string $host): bool
    {
        $ips = [];
        if (filter_var($host, FILTER_VALIDATE_IP)) {
            $ips[] = $host;
        } else {
            $records = @dns_get_record($host, DNS_A | DNS_AAAA) ?: [];
            foreach ($records as $record) {
                $ips[] = $record['ip'] ?? $record['ipv6'] ?? null;
            }
        }
        if ($ips === []) {
            return true;
        }
        foreach ($ips as $ip) {
            if (! $ip || ! filter_var($ip, FILTER_VALIDATE_IP, FILTER_FLAG_NO_PRIV_RANGE | FILTER_FLAG_NO_RES_RANGE)) {
                return true;
            }
        }

        return false;
    }
}
