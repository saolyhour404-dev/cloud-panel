<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Concerns\HasUuids;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;

class DatabaseCredential extends Model
{
    use HasUuids;

    protected $fillable = ['database_instance_id', 'username', 'password', 'database_name', 'privileges', 'is_default'];

    protected $hidden = ['password'];

    protected function casts(): array
    {
        return ['password' => 'encrypted', 'is_default' => 'boolean'];
    }

    public function database(): BelongsTo
    {
        return $this->belongsTo(DatabaseInstance::class, 'database_instance_id');
    }
}
