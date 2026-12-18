<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Services\ActivityLogger;
use App\Services\AlertService;
use App\Services\SettingsService;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Validation\ValidationException;

class SettingsController extends Controller
{
    public function __construct(
        private readonly SettingsService $settings,
        private readonly AlertService $alerts,
    ) {}

    public function show(): JsonResponse
    {
        return response()->json(['data' => [
            'settings' => $this->publicSettings(),
            'system' => $this->systemInfo(),
        ]]);
    }

    public function update(Request $request): JsonResponse
    {
        $data = $request->validate([
            'panel_name' => ['sometimes', 'string', 'min:2', 'max:80'],
            'panel_url' => ['sometimes', 'url:http,https', 'max:255'],
            'default_domain' => ['sometimes', 'nullable', 'string', 'max:253', 'regex:/^([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$/'],
            'auto_domain_enabled' => ['sometimes', 'boolean'],
            'auto_domain_sslip_fallback' => ['sometimes', 'boolean'],
            'internal_domain' => ['sometimes', 'nullable', 'string', 'max:253', 'regex:/^([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$/'],
            'acme_email' => ['sometimes', 'nullable', 'email', 'max:255'],
            'traefik_network' => ['sometimes', 'string', 'max:60', 'regex:/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/'],
            'alert_cpu_threshold' => ['sometimes', 'numeric', 'min:50', 'max:100'],
            'alert_memory_threshold' => ['sometimes', 'numeric', 'min:50', 'max:100'],
            'alert_disk_threshold' => ['sometimes', 'numeric', 'min:50', 'max:100'],
            'ssl_expiry_warning_days' => ['sometimes', 'integer', 'min:1', 'max:60'],
            'backup_retention_days' => ['sometimes', 'integer', 'min:1', 'max:365'],
            'agent_heartbeat_interval' => ['sometimes', 'integer', 'min:10', 'max:300'],
            'agent_offline_after' => ['sometimes', 'integer', 'min:30', 'max:3600'],
            'default_dns_target' => ['sometimes', 'nullable', 'string', 'max:253'],
            'alert_webhook_url' => ['sometimes', 'nullable', 'url:http,https', 'max:500'],
            'alert_webhook_secret' => ['sometimes', 'nullable', 'string', 'max:255'],
            'telegram_bot_token' => ['sometimes', 'nullable', 'string', 'max:255', 'regex:/^\d{1,20}:[A-Za-z0-9_-]{8,200}$/'],
            'telegram_chat_id' => ['sometimes', 'nullable', 'string', 'max:120'],
            'discord_webhook_url' => ['sometimes', 'nullable', 'url:https', 'max:500'],
            'smtp_host' => ['sometimes', 'nullable', 'string', 'max:255', 'regex:/^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/'],
            'smtp_port' => ['sometimes', 'integer', 'min:1', 'max:65535'],
            'smtp_username' => ['sometimes', 'nullable', 'string', 'max:255'],
            'smtp_password' => ['sometimes', 'nullable', 'string', 'max:1024'],
            'smtp_encryption' => ['sometimes', 'string', \Illuminate\Validation\Rule::in(['tls', 'ssl', 'none'])],
            'mail_from_address' => ['sometimes', 'nullable', 'email', 'max:255'],
            'mail_from_name' => ['sometimes', 'nullable', 'string', 'max:120'],
            'alert_email_to' => ['sometimes', 'nullable', 'email', 'max:255'],
            'notify_on_deploy_success' => ['sometimes', 'boolean'],
            'notify_on_deploy_failed' => ['sometimes', 'boolean'],
            'notify_on_alerts' => ['sometimes', 'boolean'],
            'notify_telegram_enabled' => ['sometimes', 'boolean'],
            'notify_discord_enabled' => ['sometimes', 'boolean'],
            'notify_webhook_enabled' => ['sometimes', 'boolean'],
            'notify_email_enabled' => ['sometimes', 'boolean'],
            'notify_telegram_min_severity' => ['sometimes', 'string', \Illuminate\Validation\Rule::in(['info', 'warning', 'critical'])],
            'notify_discord_min_severity' => ['sometimes', 'string', \Illuminate\Validation\Rule::in(['info', 'warning', 'critical'])],
            'notify_webhook_min_severity' => ['sometimes', 'string', \Illuminate\Validation\Rule::in(['info', 'warning', 'critical'])],
            'notify_email_min_severity' => ['sometimes', 'string', \Illuminate\Validation\Rule::in(['info', 'warning', 'critical'])],
        ]);
        if (isset($data['default_dns_target']) && $data['default_dns_target'] !== null && $data['default_dns_target'] !== '') {
            $target = $data['default_dns_target'];
            if (! filter_var($target, FILTER_VALIDATE_IP) && ! preg_match('/^([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$/', rtrim($target, '.'))) {
                throw ValidationException::withMessages(['default_dns_target' => ['Enter an IP address or hostname.']]);
            }
        }
        if (! empty($data['alert_webhook_url']) && \App\Services\Security\SsrfGuard::isPrivateHost((string) parse_url($data['alert_webhook_url'], PHP_URL_HOST))) {
            throw ValidationException::withMessages(['alert_webhook_url' => ['The webhook must point to a public endpoint (private and loopback addresses are blocked).']]);
        }
        if (! empty($data['discord_webhook_url'])) {
            $parts = parse_url($data['discord_webhook_url']);
            $discordHost = strtolower((string) ($parts['host'] ?? ''));
            $discordPath = (string) ($parts['path'] ?? '');
            $validDiscord = is_array($parts)
                && ! isset($parts['user'])
                && ! isset($parts['pass'])
                && in_array($discordHost, ['discord.com', 'discordapp.com', 'canary.discord.com', 'ptb.discord.com'], true)
                && preg_match('#^/api/(?:v\d+/)?webhooks/\d+/[A-Za-z0-9_-]+/?$#', $discordPath);
            if (! $validDiscord) {
                throw ValidationException::withMessages(['discord_webhook_url' => ['Enter a valid Discord webhook URL (https://discord.com/api/webhooks/...).']]);
            }
        }
        foreach (['alert_webhook_secret', 'telegram_bot_token', 'discord_webhook_url', 'smtp_password', 'smtp_host', 'smtp_username', 'mail_from_address', 'mail_from_name', 'alert_email_to'] as $nullableKey) {
            if (array_key_exists($nullableKey, $data) && $data[$nullableKey] === '') {
                $data[$nullableKey] = null;
            }
        }
        $this->settings->setMany($data);
        $this->settings->set('docker_socket_proxy', false);
        ActivityLogger::log('settings.updated', 'Panel settings updated', null, ['keys' => array_keys($data)]);

        return response()->json(['data' => [
            'settings' => $this->publicSettings(),
            'system' => $this->systemInfo(),
        ], 'message' => 'Settings saved.']);
    }

    public function testWebhook(): JsonResponse
    {
        $url = $this->settings->get('alert_webhook_url');
        if (! is_string($url) || $url === '') {
            throw ValidationException::withMessages(['alert_webhook_url' => ['Save a webhook URL before sending a test notification.']]);
        }
        $alert = $this->alerts->raise('test_notification', 'info', 'Test notification', 'This is a test alert from your Cloud Panel.', null);
        $this->alerts->resolve('test_notification', null);
        ActivityLogger::log('settings.webhook_tested', 'Test webhook dispatched');

        return response()->json(['data' => ['alert_id' => $alert->id], 'message' => 'Test notification dispatched to the configured webhook.']);
    }

    public function testNotification(Request $request): JsonResponse
    {
        $data = $request->validate([
            'channel' => ['required', 'string', \Illuminate\Validation\Rule::in(['telegram', 'discord', 'webhook', 'email'])],
        ]);
        try {
            $this->alerts->testChannel($data['channel']);
        } catch (\Throwable $e) {
            throw ValidationException::withMessages([$data['channel'] => [$e->getMessage()]]);
        }
        ActivityLogger::log('settings.notification_tested', "Test {$data['channel']} notification dispatched");

        return response()->json(['data' => ['sent' => true, 'channel' => $data['channel']], 'message' => ucfirst($data['channel']).' test notification sent!']);
    }

    protected function publicSettings(): array
    {
        $settings = $this->settings->publicSettings();
        $settings['updated_at'] = now()->toIso8601String();

        return $settings;
    }

    protected function systemInfo(): array
    {
        return [
            'panel_version' => '1.0.0',
            'php_version' => PHP_VERSION,
            'laravel_version' => app()->version(),
            'queue_connection' => config('queue.default'),
            'session_driver' => config('session.driver'),
            'backup_driver' => config('filesystems.disks.backups.driver'),
            'ws_public_url' => config('panel.ws_public_url'),
            'public_registration' => false,
            'oauth_enabled' => false,
            'docker_socket_exposed' => false,
            'server_time' => now()->toIso8601String(),
        ];
    }
}
