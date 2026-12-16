<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Concerns\HasUuids;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;
use Illuminate\Database\Eloquent\Relations\HasMany;
use Illuminate\Database\Eloquent\Relations\HasOne;

class Domain extends Model
{
    use HasUuids;

    protected $fillable = [
        'project_id', 'host', 'aliases', 'type', 'target_port', 'protocol', 'redirect_to', 'redirect_https', 'ssl_enabled',
        'path_prefix', 'proxy_routes', 'custom_headers', 'websocket', 'basic_auth_enabled', 'basic_auth_users',
        'rate_limit_avg', 'rate_limit_burst', 'ip_allowlist', 'compression_enabled',
        'custom_ssl_cert', 'custom_ssl_key',
        'health_path', 'verification_token', 'verified_at',
        'status', 'dns_mode', 'cloudflare_account_id', 'cloudflare_zone_id', 'cloudflare_zone_name', 'proxied',
        'router_name', 'dns_target', 'error_message', 'last_checked_at',
    ];

    protected $hidden = ['verification_token', 'basic_auth_users', 'custom_ssl_cert', 'custom_ssl_key'];

    protected $appends = ['has_custom_ssl', 'basic_auth_configured'];

    protected function casts(): array
    {
        return [
            'aliases' => 'array',
            'proxy_routes' => 'array',
            'target_port' => 'integer',
            'redirect_https' => 'boolean',
            'ssl_enabled' => 'boolean',
            'websocket' => 'boolean',
            'basic_auth_enabled' => 'boolean',
            'basic_auth_users' => 'encrypted',
            'rate_limit_avg' => 'integer',
            'rate_limit_burst' => 'integer',
            'ip_allowlist' => 'array',
            'compression_enabled' => 'boolean',
            'custom_ssl_cert' => 'encrypted',
            'custom_ssl_key' => 'encrypted',
            'proxied' => 'boolean',
            'custom_headers' => 'array',
            'verified_at' => 'datetime',
            'last_checked_at' => 'datetime',
        ];
    }

    public function getHasCustomSslAttribute(): bool
    {
        return ! empty($this->attributes['custom_ssl_cert']) && ! empty($this->attributes['custom_ssl_key']);
    }

    public function getBasicAuthConfiguredAttribute(): bool
    {
        return ! empty($this->attributes['basic_auth_users']);
    }

    /** @return list<string> */
    public function allHosts(): array
    {
        $primary = strtolower(rtrim(trim((string) $this->host), '.'));
        $hosts = $primary !== '' ? [$primary] : [];
        foreach (is_array($this->aliases) ? $this->aliases : [] as $alias) {
            if (! is_string($alias)) {
                continue;
            }
            $clean = strtolower(rtrim(trim($alias), '.'));
            if ($clean !== '' && ! in_array($clean, $hosts, true)) {
                $hosts[] = $clean;
            }
        }

        return $hosts;
    }

    public function project(): BelongsTo
    {
        return $this->belongsTo(Project::class);
    }

    public function cloudflareAccount(): BelongsTo
    {
        return $this->belongsTo(CloudflareAccount::class);
    }

    public function dnsRecords(): HasMany
    {
        return $this->hasMany(DnsRecord::class);
    }

    public function certificate(): HasOne
    {
        return $this->hasOne(SslCertificate::class);
    }
}
