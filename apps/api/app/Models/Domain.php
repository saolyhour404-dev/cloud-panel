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
        'project_id', 'host', 'type', 'target_port', 'protocol', 'redirect_to', 'redirect_https', 'ssl_enabled',
        'path_prefix', 'custom_headers', 'websocket', 'health_path', 'verification_token', 'verified_at',
        'status', 'dns_mode', 'cloudflare_account_id', 'cloudflare_zone_id', 'cloudflare_zone_name', 'proxied',
        'router_name', 'dns_target', 'error_message', 'last_checked_at',
    ];

    protected $hidden = ['verification_token'];

    protected function casts(): array
    {
        return [
            'target_port' => 'integer',
            'redirect_https' => 'boolean',
            'ssl_enabled' => 'boolean',
            'websocket' => 'boolean',
            'proxied' => 'boolean',
            'custom_headers' => 'array',
            'verified_at' => 'datetime',
            'last_checked_at' => 'datetime',
        ];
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
