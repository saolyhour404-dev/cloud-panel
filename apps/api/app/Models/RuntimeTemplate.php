<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Model;

class RuntimeTemplate extends Model
{
    protected $fillable = [
        'slug', 'name', 'category', 'description', 'icon', 'dockerfile', 'build_command', 'start_command',
        'default_port', 'health_path', 'version_options', 'default_version', 'config', 'is_builtin',
    ];

    protected function casts(): array
    {
        return [
            'version_options' => 'array',
            'config' => 'array',
            'is_builtin' => 'boolean',
            'default_port' => 'integer',
        ];
    }
}
