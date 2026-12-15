<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Concerns\HasUuids;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;

class NodeAgent extends Model
{
    use HasUuids;

    protected $fillable = ['node_id', 'name', 'token_hash', 'version', 'last_seen_at', 'revoked_at', 'metadata'];

    protected $hidden = ['token_hash'];

    protected function casts(): array
    {
        return ['last_seen_at' => 'datetime', 'revoked_at' => 'datetime', 'metadata' => 'array'];
    }

    public function node(): BelongsTo
    {
        return $this->belongsTo(Node::class);
    }
}
