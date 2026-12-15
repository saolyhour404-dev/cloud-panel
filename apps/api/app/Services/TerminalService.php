<?php

namespace App\Services;

use App\Models\GameServer;
use App\Models\Project;
use App\Models\TerminalSession;
use App\Models\User;
use Illuminate\Http\Request;
use Illuminate\Support\Str;
use App\Exceptions\OperationException;

class TerminalService
{
    /** Issue a single-use, short-lived WebSocket ticket bound to one container. */
    public function issue(User $user, Request $request, string $mode, ?Project $project = null, ?GameServer $gameServer = null): array
    {
        if ($project) {
            if ($mode !== 'shell') {
                throw new OperationException('Projects only support shell sessions.');
            }
            $project->loadMissing(['node', 'activeDeployment']);
            $node = $project->node;
            $container = $project->activeDeployment?->container_name;
            $label = $project->name;
            if (! $node || ! $node->isHealthy()) {
                throw new OperationException('The project node is not available.');
            }
            if ($project->status !== 'running' || ! $container) {
                throw new OperationException('Start the project before opening a terminal.');
            }
            $nodeId = $node->id;
            $projectId = $project->id;
            $gameId = null;
        } elseif ($gameServer) {
            if (! in_array($mode, ['console', 'shell'], true)) {
                throw new OperationException('Invalid console mode.');
            }
            $gameServer->loadMissing('node');
            $node = $gameServer->node;
            $container = (string) $gameServer->container_name;
            $label = $gameServer->name;
            if (! $node || ! $node->isHealthy()) {
                throw new OperationException('The game server node is not available.');
            }
            if ($gameServer->status !== 'running' || $container === '') {
                throw new OperationException('Start the game server before opening its console.');
            }
            $nodeId = $node->id;
            $projectId = null;
            $gameId = $gameServer->id;
        } else {
            throw new OperationException('A project or game server is required.');
        }

        $ticket = Str::random(72);
        $ttl = max(15, (int) config('panel.terminal_ticket_ttl', 60));
        $session = TerminalSession::create([
            'user_id' => $user->id,
            'project_id' => $projectId,
            'game_server_id' => $gameId,
            'node_id' => $nodeId,
            'container_name' => $container,
            'mode' => $mode,
            'status' => 'pending',
            'ticket_hash' => hash('sha256', $ticket),
            'ticket_expires_at' => now()->addSeconds($ttl),
            'ip_address' => $request->ip(),
            'metadata' => ['label' => $label],
        ]);

        return [
            'ticket' => $ticket,
            'session_id' => $session->id,
            'expires_at' => $session->ticket_expires_at->toIso8601String(),
            // Behind Traefik the browser connects to /ws on the same origin, so
            // terminals work through both the panel domain and https://<ip>:<port>.
            'websocket_url' => config('panel.ws_same_origin')
                ? '/ws'
                : rtrim((string) config('panel.ws_public_url', 'ws://localhost:8081/ws'), '/'),
        ];
    }

    /** Atomically consume a pending ticket. Returns null for invalid/expired/used tickets. */
    public function consume(string $ticket): ?TerminalSession
    {
        $hash = hash('sha256', $ticket);
        $now = now();
        $updated = TerminalSession::where('ticket_hash', $hash)
            ->where('status', 'pending')
            ->where('ticket_expires_at', '>', $now)
            ->update(['status' => 'active', 'started_at' => $now, 'ticket_expires_at' => null]);
        if (! $updated) {
            return null;
        }

        return TerminalSession::with('node')->where('ticket_hash', $hash)->first();
    }

    public function end(TerminalSession $session, string $reason): void
    {
        if ($session->ended_at) {
            return;
        }
        $session->update(['status' => 'ended', 'ended_at' => now(), 'end_reason' => $reason]);
        $label = $session->metadata['label'] ?? $session->container_name;
        ActivityLogger::log('terminal.ended', "Terminal session on {$label} ended ({$reason})", $session->project ?? $session->gameServer, [
            'session_id' => $session->id, 'container' => $session->container_name, 'reason' => $reason, 'mode' => $session->mode,
        ], $session->user_id ? User::find($session->user_id) : null);
    }
}
