<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Concerns\HasUuids;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;

class DeploymentJob extends Model
{
    use HasUuids;

    protected $fillable = [
        'project_id', 'project_deployment_id', 'type', 'status', 'payload', 'error_message', 'attempts',
        'started_at', 'finished_at',
    ];

    protected function casts(): array
    {
        return ['payload' => 'array', 'attempts' => 'integer', 'started_at' => 'datetime', 'finished_at' => 'datetime'];
    }

    public function project(): BelongsTo
    {
        return $this->belongsTo(Project::class);
    }

    public function deployment(): BelongsTo
    {
        return $this->belongsTo(ProjectDeployment::class, 'project_deployment_id');
    }
}
