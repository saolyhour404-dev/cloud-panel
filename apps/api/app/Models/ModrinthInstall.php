<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;

/**
 * A plugin or mod file installed from Modrinth into a Minecraft game server's
 * persistent volume (plugins/ or mods/).
 */
class ModrinthInstall extends Model
{
    protected $table = 'game_server_modrinth_installs';

    protected $fillable = [
        'game_server_id', 'project_id', 'project_slug', 'project_title', 'project_type',
        'version_id', 'version_number', 'version_name', 'file_name', 'file_path', 'folder',
        'file_size', 'sha1', 'sha512', 'icon_url', 'installed_at',
    ];

    protected function casts(): array
    {
        return [
            'file_size' => 'integer',
            'installed_at' => 'datetime',
        ];
    }

    public function gameServer(): BelongsTo
    {
        return $this->belongsTo(GameServer::class);
    }
}
