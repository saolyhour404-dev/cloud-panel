<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Concerns\HasUuids;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;

class SslCertificate extends Model
{
    use HasUuids;

    protected $fillable = [
        'domain_id', 'project_id', 'primary_domain', 'domains', 'issuer', 'status', 'issued_at',
        'expires_at', 'renewal_status', 'last_checked_at', 'error_message',
    ];

    protected $appends = ['days_remaining'];

    protected function casts(): array
    {
        return [
            'domains' => 'array',
            'issued_at' => 'datetime',
            'expires_at' => 'datetime',
            'last_checked_at' => 'datetime',
        ];
    }

    public function getDaysRemainingAttribute(): ?int
    {
        if (! $this->expires_at) {
            return null;
        }

        return (int) now()->diffInDays($this->expires_at, false);
    }

    public function domain(): BelongsTo
    {
        return $this->belongsTo(Domain::class);
    }

    public function project(): BelongsTo
    {
        return $this->belongsTo(Project::class);
    }
}
