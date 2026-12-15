<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Concerns\HasUuids;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;
use Illuminate\Database\Eloquent\Relations\BelongsToMany;
use Illuminate\Database\Eloquent\Relations\HasMany;

class DatabaseInstance extends Model
{
    use HasUuids;

    protected $fillable = [
        'name', 'engine', 'version', 'node_id', 'status', 'container_name', 'volume_name', 'internal_host',
        'internal_port', 'public_exposed', 'public_port', 'cpu_limit', 'memory_limit_mb', 'storage_limit_mb',
        'health_status', 'root_password', 'backup_schedule', 'backup_retention_days', 'last_backup_at',
        'last_health_check_at', 'last_error',
    ];

    protected $hidden = ['root_password'];

    protected function casts(): array
    {
        return [
            'root_password' => 'encrypted',
            'public_exposed' => 'boolean',
            'cpu_limit' => 'float',
            'internal_port' => 'integer',
            'public_port' => 'integer',
            'memory_limit_mb' => 'integer',
            'storage_limit_mb' => 'integer',
            'backup_retention_days' => 'integer',
            'last_backup_at' => 'datetime',
            'last_health_check_at' => 'datetime',
        ];
    }

    public function node(): BelongsTo
    {
        return $this->belongsTo(Node::class);
    }

    public function credentials(): HasMany
    {
        return $this->hasMany(DatabaseCredential::class);
    }

    public function backups(): HasMany
    {
        return $this->hasMany(Backup::class);
    }

    public function projects(): BelongsToMany
    {
        return $this->belongsToMany(Project::class, 'project_database_connections')
            ->using(ProjectDatabaseConnection::class)
            ->withPivot(['id', 'database_credential_id', 'env_prefix'])
            ->withTimestamps();
    }

    public function containerName(): string
    {
        return $this->container_name ?: 'cp-db-'.$this->id;
    }

    public function volumeName(): string
    {
        return $this->volume_name ?: 'cp-db-'.$this->id.'-data';
    }
}
