<?php

namespace App\Services;

use App\Models\Setting;
use Illuminate\Contracts\Encryption\DecryptException;
use Illuminate\Support\Facades\Crypt;

class SettingsService
{
    /** Keys whose values are encrypted at rest with APP_KEY. */
    public const ENCRYPTED_KEYS = [
        'alert_webhook_url',
        'alert_webhook_secret',
        'telegram_bot_token',
        'discord_webhook_url',
        'smtp_password',
    ];

    /** @return array<string, mixed> */
    public function defaults(): array
    {
        return [
            'panel_name' => config('panel.name'),
            'panel_url' => config('panel.url'),
            'default_domain' => config('panel.default_domain'),
            'auto_domain_enabled' => (bool) config('panel.auto_domain_enabled', true),
            'auto_domain_sslip_fallback' => (bool) config('panel.auto_domain_sslip_fallback', true),
            'internal_domain' => config('panel.internal_domain'),
            'acme_email' => config('panel.acme_email'),
            'traefik_network' => config('panel.traefik_network'),
            'docker_socket_proxy' => false,
            'alert_cpu_threshold' => config('panel.alerts.cpu_threshold'),
            'alert_memory_threshold' => config('panel.alerts.memory_threshold'),
            'alert_disk_threshold' => config('panel.alerts.disk_threshold'),
            'ssl_expiry_warning_days' => config('panel.alerts.ssl_expiry_days'),
            'backup_retention_days' => config('panel.backup_retention_days'),
            'agent_heartbeat_interval' => config('panel.heartbeat_interval'),
            'agent_offline_after' => config('panel.agent_offline_after'),
            'alert_webhook_url' => null,
            'alert_webhook_secret' => null,
            'telegram_bot_token' => null,
            'telegram_chat_id' => null,
            'discord_webhook_url' => null,
            'smtp_host' => null,
            'smtp_port' => 587,
            'smtp_username' => null,
            'smtp_password' => null,
            'smtp_encryption' => 'tls',
            'mail_from_address' => null,
            'mail_from_name' => null,
            'alert_email_to' => null,
            'notify_on_deploy_success' => true,
            'notify_on_deploy_failed' => true,
            'notify_on_alerts' => true,
            'notify_telegram_enabled' => true,
            'notify_discord_enabled' => true,
            'notify_webhook_enabled' => true,
            'notify_email_enabled' => true,
            'notify_telegram_min_severity' => 'info',
            'notify_discord_min_severity' => 'info',
            'notify_webhook_min_severity' => 'info',
            'notify_email_min_severity' => 'info',
        ];
    }

    /** @return array<string, mixed> */
    public function all(): array
    {
        $defaults = $this->defaults();
        $stored = Setting::all()->mapWithKeys(function (Setting $setting) {
            $value = $setting->value;
            if ($value !== null && $setting->encrypted) {
                try {
                    $value = Crypt::decryptString((string) $value);
                } catch (DecryptException) {
                    return [$setting->key => null];
                }
            }
            if ($value !== null) {
                $decoded = json_decode($value, true);
                $value = json_last_error() === JSON_ERROR_NONE ? $decoded : $value;
            }

            return [$setting->key => $value];
        })->all();

        return array_merge($defaults, $stored);
    }

    public function get(string $key, mixed $default = null): mixed
    {
        return $this->all()[$key] ?? $default;
    }

    public function set(string $key, mixed $value): void
    {
        $shouldEncrypt = $value !== null && in_array($key, self::ENCRYPTED_KEYS, true);
        $encoded = json_encode($value);
        Setting::updateOrCreate(
            ['key' => $key],
            [
                'value' => $shouldEncrypt ? Crypt::encryptString((string) $encoded) : $encoded,
                'encrypted' => $shouldEncrypt,
            ],
        );
    }

    /** @param array<string, mixed> $values */
    public function setMany(array $values): void
    {
        foreach ($values as $key => $value) {
            $this->set($key, $value);
        }
    }

    /** Public settings returned to the dashboard (never includes webhook/bot secrets). */
    public function publicSettings(): array
    {
        $all = $this->all();
        $all['alert_webhook_secret_set'] = ! empty($all['alert_webhook_secret']);
        $all['telegram_bot_token_set'] = ! empty($all['telegram_bot_token']);
        $all['discord_webhook_set'] = ! empty($all['discord_webhook_url']);
        $all['smtp_password_set'] = ! empty($all['smtp_password']);
        $all['email_configured'] = ! empty($all['smtp_host']) && ! empty($all['alert_email_to']);
        unset($all['alert_webhook_secret'], $all['telegram_bot_token'], $all['discord_webhook_url'], $all['smtp_password']);

        return $all;
    }
}
