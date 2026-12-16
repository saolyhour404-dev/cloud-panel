<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Concerns\HasUuids;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;

/**
 * A queued or finished Modrinth modpack (.mrpack) installation on a game server.
 */
class GameServerModpackInstall extends Model
{
    use HasUuids;

    protected $table = 'game_server_modpack_installs';

    protected $fillable = [
        'game_server_id', 'project_id', 'project_slug', 'project_title', 'version_id',
        'version_number', 'version_name', 'icon_url', 'file_name', 'status',
        'total_files', 'completed_files', 'current_step', 'log', 'error', 'summary',
        'started_at', 'finished_at',
    ];

    protected function casts(): array
    {
        return [
            'total_files' => 'integer',
            'completed_files' => 'integer',
            'summary' => 'array',
            'started_at' => 'datetime',
            'finished_at' => 'datetime',
        ];
    }

    public function gameServer(): BelongsTo
    {
        return $this->belongsTo(GameServer::class);
    }
}
