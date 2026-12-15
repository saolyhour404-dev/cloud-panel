<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Concerns\HasUuids;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;

class Backup extends Model
{
    use HasUuids;

    protected $fillable = [
        'name', 'type', 'status', 'project_id', 'database_instance_id', 'game_server_id', 'volume_name',
        'filename', 'disk', 'size_bytes', 'checksum', 'verified_at', 'restored_at', 'error_message', 'notes',
        'triggered_by', 'meta', 'completed_at',
    ];

    protected function casts(): array
    {
        return [
            'meta' => 'array',
            'size_bytes' => 'integer',
            'verified_at' => 'datetime',
            'restored_at' => 'datetime',
            'completed_at' => 'datetime',
        ];
    }

    public function project(): BelongsTo
    {
        return $this->belongsTo(Project::class);
    }

    public function database(): BelongsTo
    {
        return $this->belongsTo(DatabaseInstance::class, 'database_instance_id');
    }

    public function gameServer(): BelongsTo
    {
        return $this->belongsTo(GameServer::class);
    }
}
