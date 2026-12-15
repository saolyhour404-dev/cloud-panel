<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Concerns\HasUuids;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;

class DnsRecord extends Model
{
    use HasUuids;

    protected $fillable = [
        'domain_id', 'cloudflare_account_id', 'zone_id', 'cloudflare_record_id', 'type', 'name', 'content',
        'ttl', 'proxied', 'status', 'synced_at', 'last_error',
    ];

    protected function casts(): array
    {
        return ['proxied' => 'boolean', 'ttl' => 'integer', 'synced_at' => 'datetime'];
    }

    public function domain(): BelongsTo
    {
        return $this->belongsTo(Domain::class);
    }

    public function cloudflareAccount(): BelongsTo
    {
        return $this->belongsTo(CloudflareAccount::class);
    }
}
