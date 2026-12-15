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
        if (array_key_exists('alert_webhook_secret', $data) && ($data['alert_webhook_secret'] === null || $data['alert_webhook_secret'] === '')) {
            $data['alert_webhook_secret'] = null;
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

    protected function publicSettings(): array
    {
        $settings = $this->settings->all();
        $settings['alert_webhook_secret_set'] = ! empty($settings['alert_webhook_secret']);
        unset($settings['alert_webhook_secret']);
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
