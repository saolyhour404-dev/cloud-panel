<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Concerns\HasUuids;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;

class Container extends Model
{
    use HasUuids;

    protected $fillable = [
        'node_id', 'project_id', 'game_server_id', 'database_instance_id', 'name', 'docker_id', 'image',
        'status', 'state', 'ports', 'stats', 'last_seen_at',
    ];

    protected function casts(): array
    {
        return ['ports' => 'array', 'stats' => 'array', 'last_seen_at' => 'datetime'];
    }

    public function node(): BelongsTo
    {
        return $this->belongsTo(Node::class);
    }

    public function project(): BelongsTo
    {
        return $this->belongsTo(Project::class);
    }

    public function gameServer(): BelongsTo
    {
        return $this->belongsTo(GameServer::class);
    }

    public function database(): BelongsTo
    {
        return $this->belongsTo(DatabaseInstance::class, 'database_instance_id');
    }
}
