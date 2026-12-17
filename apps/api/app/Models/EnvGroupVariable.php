<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Concerns\HasUuids;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;

class EnvGroupVariable extends Model
{
    use HasUuids;

    protected $fillable = ['env_group_id', 'key', 'value', 'is_secret', 'build_time'];

    protected $hidden = ['value'];

    protected $appends = ['masked_value'];

    protected function casts(): array
    {
        return [
            'value' => 'encrypted',
            'is_secret' => 'boolean',
            'build_time' => 'boolean',
        ];
    }

    public function group(): BelongsTo
    {
        return $this->belongsTo(EnvGroup::class, 'env_group_id');
    }

    public function getMaskedValueAttribute(): string
    {
        if (! $this->is_secret) {
            return (string) $this->value;
        }
        $raw = (string) $this->value;
        if (strlen($raw) <= 4) {
            return '••••';
        }

        return substr($raw, 0, 2).'••••••'.substr($raw, -2);
    }
}
