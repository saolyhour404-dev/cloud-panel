<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Concerns\HasUuids;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;

class ProjectDeployment extends Model
{
    use HasUuids;

    protected $fillable = [
        'project_id', 'number', 'status', 'step', 'progress', 'commit_sha', 'commit_message', 'image_tag',
        'container_name', 'build_logs', 'error_message', 'rollback_of_id', 'triggered_by', 'meta',
        'started_at', 'finished_at',
    ];

    protected function casts(): array
    {
        return [
            'meta' => 'array',
            'number' => 'integer',
            'progress' => 'integer',
            'started_at' => 'datetime',
            'finished_at' => 'datetime',
        ];
    }

    public function project(): BelongsTo
    {
        return $this->belongsTo(Project::class);
    }

    public function rollbackOf(): BelongsTo
    {
        return $this->belongsTo(self::class, 'rollback_of_id');
    }

    public function isSuccessful(): bool
    {
        return $this->status === 'success';
    }

    public function durationSeconds(): ?int
    {
        if (! $this->started_at) {
            return null;
        }

        return (int) max(0, ($this->finished_at ?? now())->diffInSeconds($this->started_at));
    }
}
