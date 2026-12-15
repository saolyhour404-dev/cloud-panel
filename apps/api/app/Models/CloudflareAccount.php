<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Concerns\HasUuids;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\HasMany;

class CloudflareAccount extends Model
{
    use HasUuids;

    protected $fillable = ['name', 'account_email', 'api_token', 'token_last_four', 'status', 'last_verified_at', 'last_error'];

    protected $hidden = ['api_token'];

    protected function casts(): array
    {
        return ['api_token' => 'encrypted', 'last_verified_at' => 'datetime'];
    }

    public function domains(): HasMany
    {
        return $this->hasMany(Domain::class);
    }

    public function dnsRecords(): HasMany
    {
        return $this->hasMany(DnsRecord::class);
    }
}
