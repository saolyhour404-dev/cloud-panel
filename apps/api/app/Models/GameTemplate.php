<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\HasMany;

class GameTemplate extends Model
{
    protected $fillable = [
        'slug', 'name', 'game', 'description', 'icon', 'docker_images', 'default_image', 'default_port',
        'additional_ports', 'protocol', 'startup_command', 'stop_command', 'working_dir', 'variables', 'is_builtin',
        'supports_players', 'supports_rcon', 'default_version', 'version_options',
    ];

    protected function casts(): array
    {
        return [
            'docker_images' => 'array',
            'additional_ports' => 'array',
            'variables' => 'array',
            'version_options' => 'array',
            'is_builtin' => 'boolean',
            'supports_players' => 'boolean',
            'supports_rcon' => 'boolean',
            'default_port' => 'integer',
        ];
    }

    public function servers(): HasMany
    {
        return $this->hasMany(GameServer::class);
    }
}
