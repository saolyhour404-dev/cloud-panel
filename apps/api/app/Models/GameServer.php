<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Concerns\HasUuids;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;
use Illuminate\Database\Eloquent\Relations\HasMany;

class GameServer extends Model
{
    use HasUuids;

    protected $fillable = [
        'name', 'node_id', 'game_template_id', 'project_id', 'container_name', 'volume_name', 'image', 'version',
        'status', 'install_status', 'cpu_limit', 'memory_limit_mb', 'disk_limit_mb', 'port', 'additional_ports',
        'host_port', 'startup_command', 'working_dir', 'environment', 'variables', 'player_count', 'max_players',
        'sftp_username', 'sftp_password', 'sftp_port', 'sftp_container_name', 'backup_schedule',
        'backup_retention_days', 'last_status_at', 'last_error',
    ];

    protected $hidden = ['sftp_password', 'environment'];

    protected function casts(): array
    {
        return [
            'additional_ports' => 'array',
            'environment' => 'encrypted:array',
            'variables' => 'array',
            'sftp_password' => 'encrypted',
            'cpu_limit' => 'float',
            'memory_limit_mb' => 'integer',
            'disk_limit_mb' => 'integer',
            'port' => 'integer',
            'host_port' => 'integer',
            'sftp_port' => 'integer',
            'player_count' => 'integer',
            'max_players' => 'integer',
            'last_status_at' => 'datetime',
        ];
    }

    public function node(): BelongsTo
    {
        return $this->belongsTo(Node::class);
    }

    public function template(): BelongsTo
    {
        return $this->belongsTo(GameTemplate::class, 'game_template_id');
    }

    public function backups(): HasMany
    {
        return $this->hasMany(Backup::class);
    }

    public function containerRecord(): HasMany
    {
        return $this->hasMany(Container::class);
    }

    public function modrinthInstalls(): HasMany
    {
        return $this->hasMany(ModrinthInstall::class);
    }

    public function modpackInstalls(): HasMany
    {
        return $this->hasMany(GameServerModpackInstall::class);
    }
}
