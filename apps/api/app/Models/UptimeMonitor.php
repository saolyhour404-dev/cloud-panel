<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Concerns\HasUuids;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;
use Illuminate\Database\Eloquent\Relations\HasMany;

class UptimeMonitor extends Model
{
    use HasUuids;

    protected $fillable = [
        'name', 'url', 'method', 'interval_seconds', 'timeout_seconds', 'expected_status',
        'keyword', 'enabled', 'status', 'last_status_code', 'last_latency_ms', 'last_error',
        'ssl_expires_at', 'uptime_24h', 'consecutive_failures', 'last_checked_at', 'project_id',
    ];

    protected function casts(): array
    {
        return [
            'enabled' => 'boolean',
            'interval_seconds' => 'integer',
            'timeout_seconds' => 'integer',
            'expected_status' => 'integer',
            'last_status_code' => 'integer',
            'last_latency_ms' => 'integer',
            'uptime_24h' => 'float',
            'consecutive_failures' => 'integer',
            'ssl_expires_at' => 'datetime',
            'last_checked_at' => 'datetime',
        ];
    }

    public function project(): BelongsTo
    {
        return $this->belongsTo(Project::class);
    }

    public function checks(): HasMany
    {
        return $this->hasMany(UptimeCheck::class)->orderByDesc('checked_at');
    }
}
