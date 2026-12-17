<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Concerns\HasUuids;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\HasMany;

class ScheduledTask extends Model
{
    use HasUuids;

    protected $fillable = [
        'name', 'target_type', 'target_id', 'command', 'cron_expression',
        'enabled', 'timeout_seconds', 'last_status', 'last_run_at', 'next_run_at',
    ];

    protected function casts(): array
    {
        return [
            'enabled' => 'boolean',
            'timeout_seconds' => 'integer',
            'last_run_at' => 'datetime',
            'next_run_at' => 'datetime',
        ];
    }

    public function runs(): HasMany
    {
        return $this->hasMany(ScheduledTaskRun::class)->orderByDesc('started_at');
    }
}
