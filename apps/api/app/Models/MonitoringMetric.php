<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Model;

class MonitoringMetric extends Model
{
    public $timestamps = false;

    protected $fillable = ['node_id', 'project_id', 'game_server_id', 'database_instance_id', 'metric', 'value', 'unit', 'labels', 'recorded_at'];

    protected function casts(): array
    {
        return ['value' => 'float', 'labels' => 'array', 'recorded_at' => 'datetime'];
    }
}
