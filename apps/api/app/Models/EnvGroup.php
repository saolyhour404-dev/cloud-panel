<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Concerns\HasUuids;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsToMany;
use Illuminate\Database\Eloquent\Relations\HasMany;

class EnvGroup extends Model
{
    use HasUuids;

    protected $fillable = ['name', 'description'];

    public function variables(): HasMany
    {
        return $this->hasMany(EnvGroupVariable::class)->orderBy('key');
    }

    public function projects(): BelongsToMany
    {
        return $this->belongsToMany(Project::class, 'env_group_project')->withTimestamps();
    }
}
