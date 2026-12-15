<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Concerns\HasUuids;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;

class SshCredential extends Model
{
    use HasUuids;

    protected $fillable = ['node_id', 'name', 'username', 'port', 'host', 'private_key', 'public_key_fingerprint'];

    protected $hidden = ['private_key'];

    protected function casts(): array
    {
        return ['private_key' => 'encrypted', 'port' => 'integer'];
    }

    public function node(): BelongsTo
    {
        return $this->belongsTo(Node::class);
    }
}
