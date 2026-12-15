<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Concerns\HasUuids;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\MorphTo;

class Alert extends Model
{
    use HasUuids;

    protected $fillable = ['type', 'severity', 'title', 'message', 'status', 'alertable_type', 'alertable_id', 'metadata', 'triggered_at', 'resolved_at'];

    protected function casts(): array
    {
        return ['metadata' => 'array', 'triggered_at' => 'datetime', 'resolved_at' => 'datetime'];
    }

    public function alertable(): MorphTo
    {
        return $this->morphTo();
    }
}
