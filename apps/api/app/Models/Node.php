<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Concerns\HasUuids;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;
use Illuminate\Database\Eloquent\Relations\HasMany;

class Node extends Model
{
    use HasUuids;

    protected $fillable = [
        'name', 'hostname', 'agent_url', 'agent_token', 'status', 'roles', 'labels', 'location',
        'cpu_cores', 'memory_total_mb', 'disk_total_mb', 'metrics', 'is_local', 'maintenance_mode',
        'last_heartbeat_at', 'agent_version', 'infrastructure_provider_id',
    ];

    protected $hidden = ['agent_token'];

    protected function casts(): array
    {
        return [
            'agent_token' => 'encrypted',
            'roles' => 'array',
            'labels' => 'array',
            'metrics' => 'array',
            'is_local' => 'boolean',
            'maintenance_mode' => 'boolean',
            'last_heartbeat_at' => 'datetime',
            'cpu_cores' => 'integer',
            'memory_total_mb' => 'integer',
            'disk_total_mb' => 'integer',
        ];
    }

    public function toArray(): array
    {
        $array = parent::toArray();
        if (array_key_exists('labels', $array) && ($array['labels'] === [] || $array['labels'] === null)) {
            $array['labels'] = new \stdClass();
        }

        return $array;
    }

    public function isHealthy(): bool
    {
        return $this->status === 'online' && ! $this->maintenance_mode;
    }

    public function hasRole(string $role): bool
    {
        return in_array($role, $this->roles ?? [], true);
    }

    public function projects(): HasMany
    {
        return $this->hasMany(Project::class);
    }

    public function gameServers(): HasMany
    {
        return $this->hasMany(GameServer::class);
    }

    public function databases(): HasMany
    {
        return $this->hasMany(DatabaseInstance::class);
    }

    public function containers(): HasMany
    {
        return $this->hasMany(Container::class);
    }

    public function agents(): HasMany
    {
        return $this->hasMany(NodeAgent::class);
    }

    public function sshCredentials(): HasMany
    {
        return $this->hasMany(SshCredential::class);
    }

    public function infrastructureProvider(): BelongsTo
    {
        return $this->belongsTo(InfrastructureProvider::class);
    }
}
