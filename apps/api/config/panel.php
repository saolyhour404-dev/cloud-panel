<?php

return [
    'name' => env('PANEL_NAME', 'Cloud Panel'),
    'url' => env('PANEL_URL', env('APP_URL', 'http://localhost:3000')),
    'internal_domain' => env('PANEL_INTERNAL_DOMAIN'), // e.g. internal.example.test for local dev domains
    'default_domain' => env('PANEL_DEFAULT_DOMAIN'),   // e.g. apps.example.com for automatic project subdomains
    'auto_domain_enabled' => filter_var(env('PANEL_AUTO_DOMAIN_ENABLED', true), FILTER_VALIDATE_BOOLEAN),
    'auto_domain_sslip_fallback' => filter_var(env('PANEL_AUTO_DOMAIN_SSLIP_FALLBACK', true), FILTER_VALIDATE_BOOLEAN),
    'acme_email' => env('ACME_EMAIL'),
    'traefik_network' => env('TRAEFIK_NETWORK', 'cloud-panel'),
    'backup_disk' => env('BACKUP_DISK', 'backups'),
    'backup_retention_days' => (int) env('BACKUP_RETENTION_DAYS', 14),
    'backup_verification' => env('BACKUP_VERIFY', true),
    'agent_timeout' => (int) env('AGENT_TIMEOUT', 60),
    'agent_build_timeout' => (int) env('AGENT_BUILD_TIMEOUT', 2400),
    'agent_offline_after' => (int) env('AGENT_OFFLINE_AFTER', 90),
    'heartbeat_interval' => (int) env('AGENT_HEARTBEAT_INTERVAL', 30),
    'terminal_ticket_ttl' => (int) env('TERMINAL_TICKET_TTL', 60),
    'terminal_idle_timeout' => (int) env('TERMINAL_IDLE_TIMEOUT', 900),
    'terminal_max_duration' => (int) env('TERMINAL_MAX_DURATION', 14400),
    'agent_ca_bundle' => env('AGENT_CA_BUNDLE'),
    'ws_gateway_port' => (int) env('WS_GATEWAY_PORT', 8081),
    'ws_public_url' => env('WS_PUBLIC_URL', 'ws://localhost:8081'),
    'ws_same_origin' => (bool) env('WS_SAME_ORIGIN', false),
    'git_timeout' => (int) env('GIT_TIMEOUT', 300),
    'build_workspace_root' => env('BUILD_WORKSPACE_ROOT', storage_path('app/workspaces')),
    'source_archive_root' => env('SOURCE_ARCHIVE_ROOT', storage_path('app/sources')),
    'alerts' => [
        'cpu_threshold' => (float) env('ALERT_CPU_THRESHOLD', 90),
        'memory_threshold' => (float) env('ALERT_MEMORY_THRESHOLD', 90),
        'disk_threshold' => (float) env('ALERT_DISK_THRESHOLD', 85),
        'ssl_expiry_days' => (int) env('ALERT_SSL_EXPIRY_DAYS', 14),
    ],
    'cloudflare_api' => env('CLOUDFLARE_API_BASE', 'https://api.cloudflare.com/client/v4'),
    // Modrinth API (Minecraft plugins, mods and modpacks). A unique User-Agent
    // header is required by Modrinth; see https://docs.modrinth.com/api/.
    'modrinth_api_url' => env('MODRINTH_API_URL') ?: 'https://api.modrinth.com/v2',
    'modrinth_user_agent' => env('MODRINTH_USER_AGENT') ?: 'cloud-panel/1.0.0 (self-hosted Minecraft server panel)',
    'modrinth_download_hosts' => array_values(array_filter(array_map('trim', explode(',', (string) (env('MODRINTH_DOWNLOAD_HOSTS') ?: 'cdn.modrinth.com,cdn-raw.modrinth.com'))))),
    'traefik' => [
        'cert_resolver' => env('TRAEFIK_CERT_RESOLVER', 'letsencrypt'),
        'dns_challenge_resolver' => env('TRAEFIK_DNS_CHALLENGE_RESOLVER', 'cloudflare'),
        'entrypoint_http' => env('TRAEFIK_ENTRYPOINT_HTTP', 'web'),
        'entrypoint_https' => env('TRAEFIK_ENTRYPOINT_HTTPS', 'websecure'),
        'acme_storage' => env('TRAEFIK_ACME_STORAGE', '/letsencrypt/acme.json'),
    ],
];
