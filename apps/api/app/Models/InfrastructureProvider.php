<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Concerns\HasUuids;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\HasMany;

class InfrastructureProvider extends Model
{
    use HasUuids;

    protected $fillable = ['name', 'driver', 'credentials', 'config', 'status'];

    protected $hidden = ['credentials'];

    protected function casts(): array
    {
        return ['credentials' => 'encrypted:array', 'config' => 'array'];
    }

    public function nodes(): HasMany
    {
        return $this->hasMany(Node::class);
    }
}
