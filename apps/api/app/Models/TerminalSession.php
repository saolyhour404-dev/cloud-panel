<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Concerns\HasUuids;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;

class TerminalSession extends Model
{
    use HasUuids;

    protected $fillable = [
        'user_id', 'project_id', 'game_server_id', 'node_id', 'container_name', 'mode', 'status', 'ticket_hash',
        'ticket_expires_at', 'started_at', 'ended_at', 'end_reason', 'ip_address', 'metadata',
    ];

    protected $hidden = ['ticket_hash'];

    protected function casts(): array
    {
        return ['ticket_expires_at' => 'datetime', 'started_at' => 'datetime', 'ended_at' => 'datetime', 'metadata' => 'array'];
    }

    public function project(): BelongsTo
    {
        return $this->belongsTo(Project::class);
    }

    public function gameServer(): BelongsTo
    {
        return $this->belongsTo(GameServer::class);
    }

    public function node(): BelongsTo
    {
        return $this->belongsTo(Node::class);
    }
}
