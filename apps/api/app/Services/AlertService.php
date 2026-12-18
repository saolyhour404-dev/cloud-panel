<?php

namespace App\Services;

use App\Models\Alert;
use App\Services\Security\SsrfGuard;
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

    /** Deliver alert notifications across all configured channels (Webhook, Telegram, Discord). */
    protected function notify(Alert $alert): void
    {
        if ($alert->type !== 'test_notification' && ! $this->settings->get('notify_on_alerts', true)) {
            return;
        }
        $this->dispatchChannels(
            $alert->type,
            $alert->severity,
            $alert->title,
            $alert->message,
            $alert->metadata ?? [],
        );
    }

    /**
     * Send a non-alert lifecycle event notification (e.g. deploy_success, deploy_failed)
     * to configured Telegram, Discord, and generic webhook channels.
     */
    public function notifyEvent(string $eventType, string $severity, string $title, string $message, array $metadata = []): void
    {
        if ($eventType === 'deploy_success' && ! $this->settings->get('notify_on_deploy_success', true)) {
            return;
        }
        if ($eventType === 'deploy_failed' && ! $this->settings->get('notify_on_deploy_failed', true)) {
            return;
        }
        $this->dispatchChannels($eventType, $severity, $title, $message, $metadata);
    }

    /** Test a specific notification channel and throw on delivery failure. */
    public function testChannel(string $channel): void
    {
        $panelName = (string) ($this->settings->get('panel_name') ?: 'Cloud Panel');
        $title = "Test notification from {$panelName}";
        $message = 'Notifications are connected and working properly.';
        match ($channel) {
            'telegram' => $this->sendTelegram('test', 'info', $title, $message, true),
            'discord' => $this->sendDiscord('test', 'info', $title, $message, [], true),
            'webhook' => $this->sendGenericWebhook('test', 'info', $title, $message, true),
            'email' => $this->sendEmail('test', 'info', $title, $message, [], true),
            default => throw new \InvalidArgumentException("Unsupported channel [{$channel}]."),
        };
    }

    protected function dispatchChannels(string $type, string $severity, string $title, string $message, array $metadata = []): void
    {
        if ($this->channelAllows('webhook', $severity)) {
            $this->sendGenericWebhook($type, $severity, $title, $message, false);
        }
        if ($this->channelAllows('telegram', $severity)) {
            $this->sendTelegram($type, $severity, $title, $message, false);
        }
        if ($this->channelAllows('discord', $severity)) {
            $this->sendDiscord($type, $severity, $title, $message, $metadata, false);
        }
        if ($this->channelAllows('email', $severity)) {
            $this->sendEmail($type, $severity, $title, $message, $metadata, false);
        }
    }

    /** Per-channel enable switch and minimum severity filter. */
    protected function channelAllows(string $channel, string $severity): bool
    {
        if (! $this->settings->get("notify_{$channel}_enabled", true)) {
            return false;
        }
        $rank = ['info' => 0, 'warning' => 1, 'critical' => 2];
        $minimum = (string) ($this->settings->get("notify_{$channel}_min_severity", 'info') ?? 'info');
        $severityRank = $rank[strtolower($severity)] ?? 0;
        $minimumRank = $rank[$minimum] ?? 0;

        return $severityRank >= $minimumRank;
    }

    protected function sendGenericWebhook(string $type, string $severity, string $title, string $message, bool $strict): void
    {
        $url = $this->settings->get('alert_webhook_url');
        if (! is_string($url) || $url === '') {
            if ($strict) {
                throw new \App\Exceptions\OperationException('Save a webhook URL before sending a test notification.');
            }

            return;
        }

        try {
            SsrfGuard::assertPublicUrl($url, ['http', 'https']);
        } catch (Throwable $e) {
            Log::warning('Alert webhook URL rejected by SSRF guard', ['host' => (string) parse_url($url, PHP_URL_HOST)]);
            if ($strict) {
                throw new \App\Exceptions\OperationException('Webhook URL must point to a public endpoint.');
            }

            return;
        }

        $secret = (string) ($this->settings->get('alert_webhook_secret') ?? '');
        try {
            $payload = json_encode([
                'text' => "[{$severity}] {$title}: {$message}",
                'alert' => [
                    'type' => $type,
                    'severity' => $severity,
                    'title' => $title,
                    'message' => $message,
                    'triggered_at' => now()->toIso8601String(),
                ],
            ], JSON_UNESCAPED_SLASHES);
            $headers = ['Content-Type' => 'application/json'];
            if ($secret !== '') {
                $headers['X-Cloud-Panel-Signature'] = hash_hmac('sha256', $payload, $secret);
            }
            $response = Http::timeout(6)
                ->withoutRedirecting()
                ->withHeaders($headers)
                ->withBody($payload, 'application/json')
                ->post($url);
            if ($strict && ! $response->successful()) {
                throw new \App\Exceptions\OperationException('Webhook returned HTTP '.$response->status().'.');
            }
        } catch (Throwable $e) {
            $safeError = $this->redact($e->getMessage(), [$url, $secret]);
            Log::warning('Alert webhook delivery failed', ['error' => $safeError]);
            if ($strict) {
                throw new \App\Exceptions\OperationException($safeError);
            }
        }
    }

    protected function sendTelegram(string $type, string $severity, string $title, string $message, bool $strict): void
    {
        $token = $this->settings->get('telegram_bot_token');
        $chatId = $this->settings->get('telegram_chat_id');
        if (! is_string($token) || trim($token) === '' || ! is_string($chatId) || trim($chatId) === '') {
            if ($strict) {
                throw new \App\Exceptions\OperationException('Save both a Telegram Bot Token and Chat ID first.');
            }

            return;
        }

        $cleanToken = trim($token);
        if (! preg_match('/^[0-9]{5,20}:[A-Za-z0-9_-]{8,128}$/', $cleanToken)) {
            if ($strict) {
                throw new \App\Exceptions\OperationException('Invalid Telegram Bot Token format.');
            }

            return;
        }

        $icon = match (true) {
            $type === 'deploy_success' => '✅',
            $severity === 'critical' => '🚨',
            $severity === 'warning' => '⚠️',
            default => 'ℹ️',
        };
        $panelName = (string) ($this->settings->get('panel_name') ?: 'Cloud Panel');
        $escape = fn (string $v) => htmlspecialchars($v, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
        $text = "{$icon} <b>{$escape($title)}</b>\n{$escape($message)}\n\n<i>{$escape($panelName)} · {$escape($type)}</i>";

        try {
            $response = Http::timeout(8)->withoutRedirecting()->post("https://api.telegram.org/bot{$cleanToken}/sendMessage", [
                'chat_id' => trim($chatId),
                'text' => $text,
                'parse_mode' => 'HTML',
                'disable_web_page_preview' => true,
            ]);
            if ($strict && ! $response->successful()) {
                $desc = (string) ($response->json('description') ?? 'HTTP '.$response->status());
                throw new \App\Exceptions\OperationException($this->redact("Telegram API rejected the message: {$desc}", [$token]));
            }
        } catch (Throwable $e) {
            $safeError = $this->redact($e->getMessage(), [$token]);
            Log::warning('Telegram notification failed', ['error' => $safeError]);
            if ($strict) {
                throw new \App\Exceptions\OperationException($safeError);
            }
        }
    }

    protected function sendDiscord(string $type, string $severity, string $title, string $message, array $metadata, bool $strict): void
    {
        $url = $this->settings->get('discord_webhook_url');
        if (! is_string($url) || trim($url) === '') {
            if ($strict) {
                throw new \App\Exceptions\OperationException('Save a Discord webhook URL first.');
            }

            return;
        }

        $scheme = strtolower((string) parse_url($url, PHP_URL_SCHEME));
        $host = strtolower((string) parse_url($url, PHP_URL_HOST));
        $path = (string) parse_url($url, PHP_URL_PATH);
        if ($scheme !== 'https' || ! in_array($host, ['discord.com', 'discordapp.com', 'canary.discord.com', 'ptb.discord.com'], true) || ! str_starts_with($path, '/api/webhooks/')) {
            if ($strict) {
                throw new \App\Exceptions\OperationException('Discord webhook URL must be an HTTPS https://discord.com/api/webhooks/... URL.');
            }

            return;
        }

        $color = match (true) {
            $type === 'deploy_success' => 0x22C55E,
            $severity === 'critical' => 0xEF4444,
            $severity === 'warning' => 0xF59E0B,
            default => 0x7C5CFF,
        };
        $panelName = (string) ($this->settings->get('panel_name') ?: 'Cloud Panel');
        $fields = [];
        foreach (array_slice($metadata, 0, 4, true) as $k => $v) {
            if (is_scalar($v)) {
                $fields[] = ['name' => ucfirst(str_replace('_', ' ', (string) $k)), 'value' => (string) $v, 'inline' => true];
            }
        }

        try {
            $response = Http::timeout(8)
                ->withoutRedirecting()
                ->post(trim($url), [
                    'username' => $panelName,
                    'embeds' => [[
                        'title' => $title,
                        'description' => $message,
                        'color' => $color,
                        'fields' => $fields,
                        'footer' => ['text' => "{$panelName} · {$type}"],
                        'timestamp' => now()->toIso8601String(),
                    ]],
                ]);
            if ($strict && ! $response->successful()) {
                throw new \App\Exceptions\OperationException('Discord webhook returned HTTP '.$response->status().'.');
            }
        } catch (Throwable $e) {
            $safeError = $this->redact($e->getMessage(), [$url]);
            Log::warning('Discord notification failed', ['error' => $safeError]);
            if ($strict) {
                throw new \App\Exceptions\OperationException($safeError);
            }
        }
    }

    protected function sendEmail(string $type, string $severity, string $title, string $message, array $metadata, bool $strict): void
    {
        $host = trim((string) ($this->settings->get('smtp_host') ?? ''));
        $to = trim((string) ($this->settings->get('alert_email_to') ?? ''));
        if ($host === '' || $to === '') {
            if ($strict) {
                throw new \App\Exceptions\OperationException('Save the SMTP host and recipient email address first.');
            }

            return;
        }
        if (! filter_var($to, FILTER_VALIDATE_EMAIL)) {
            if ($strict) {
                throw new \App\Exceptions\OperationException('The recipient email address is invalid.');
            }

            return;
        }

        $port = (int) ($this->settings->get('smtp_port') ?: 587);
        $encryption = strtolower((string) ($this->settings->get('smtp_encryption') ?: 'tls'));
        if (! in_array($encryption, ['tls', 'ssl', 'none'], true)) {
            $encryption = 'tls';
        }
        $username = trim((string) ($this->settings->get('smtp_username') ?? ''));
        $password = (string) ($this->settings->get('smtp_password') ?? '');
        $panelName = (string) ($this->settings->get('panel_name') ?: 'Cloud Panel');
        $appHost = (string) (parse_url((string) config('app.url'), PHP_URL_HOST) ?: 'localhost');
        $fromAddress = trim((string) ($this->settings->get('mail_from_address') ?? ''));
        if ($fromAddress === '' || ! filter_var($fromAddress, FILTER_VALIDATE_EMAIL)) {
            $fromAddress = filter_var($username, FILTER_VALIDATE_EMAIL) ? $username : 'noreply@'.$appHost;
        }
        $fromName = trim((string) ($this->settings->get('mail_from_name') ?? '')) ?: $panelName;

        try {
            $scheme = match ($encryption) {
                'ssl' => 'smtps',
                'none' => 'smtp',
                default => 'smtp',
            };
            config([
                'mail.default' => 'smtp',
                'mail.mailers.smtp' => [
                    'transport' => 'smtp',
                    'scheme' => $scheme,
                    'host' => $host,
                    'port' => $port,
                    'username' => $username !== '' ? $username : null,
                    'password' => $password !== '' ? $password : null,
                    'timeout' => 10,
                    'local_domain' => $appHost,
                    'auto_tls' => $encryption === 'tls',
                ],
                'mail.from' => ['address' => $fromAddress, 'name' => $fromName],
            ]);
            \Illuminate\Support\Facades\Mail::purge('smtp');

            $lines = [$title, '', $message, '', "Type: {$type}", "Severity: {$severity}", 'Time: '.now()->toDateTimeString()];
            foreach ($metadata as $key => $value) {
                if (is_scalar($value)) {
                    $lines[] = ucfirst(str_replace('_', ' ', (string) $key)).': '.$value;
                }
            }
            \Illuminate\Support\Facades\Mail::mailer('smtp')->raw(
                implode("\n", $lines),
                function ($mail) use ($to, $fromAddress, $fromName, $panelName, $severity, $title) {
                    $mail->from($fromAddress, $fromName)
                        ->to($to)
                        ->subject("[{$panelName}] [{$severity}] {$title}");
                },
            );
        } catch (Throwable $e) {
            $safeError = $this->redact($e->getMessage(), [$password, $username]);
            Log::warning('Email notification failed', ['error' => $safeError]);
            if ($strict) {
                throw new \App\Exceptions\OperationException($safeError);
            }
        }
    }

    /** Remove webhook URLs / bot tokens from error messages before logging or returning them. */
    protected function redact(string $message, array $secrets): string
    {
        foreach ($secrets as $secret) {
            if (! is_string($secret) || $secret === '') {
                continue;
            }
            $message = str_replace($secret, '[redacted]', $message);
            $encoded = rawurlencode($secret);
            if ($encoded !== $secret) {
                $message = str_replace($encoded, '[redacted]', $message);
            }
        }

        return $message;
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
