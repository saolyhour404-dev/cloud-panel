<?php

namespace App\Services;

use App\Models\Setting;

class SettingsService
{
    /** @return array<string, mixed> */
    public function defaults(): array
    {
        return [
            'panel_name' => config('panel.name'),
            'panel_url' => config('panel.url'),
            'default_domain' => config('panel.default_domain'),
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
        ];
    }

    /** @return array<string, mixed> */
    public function all(): array
    {
        $defaults = $this->defaults();
        $stored = Setting::all()->mapWithKeys(function (Setting $setting) {
            $value = $setting->value;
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
        Setting::updateOrCreate(['key' => $key], ['value' => json_encode($value), 'encrypted' => false]);
    }

    /** @param array<string, mixed> $values */
    public function setMany(array $values): void
    {
        foreach ($values as $key => $value) {
            $this->set($key, $value);
        }
    }

    /** Public settings returned to the dashboard (never includes webhook secrets). */
    public function publicSettings(): array
    {
        $all = $this->all();
        unset($all['alert_webhook_secret']);

        return $all;
    }
}
