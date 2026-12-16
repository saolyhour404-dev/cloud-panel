<?php

namespace App\Services;

use App\Models\Container;
use App\Models\GameServer;
use App\Models\Project;
use App\Models\TerminalSession;
use App\Models\User;
use App\Services\Agent\AgentClient;
use Illuminate\Http\Request;
use Illuminate\Support\Str;
use App\Exceptions\OperationException;

class TerminalService
{
    /** Issue a single-use, short-lived WebSocket ticket bound to one container. */
    public function issue(User $user, Request $request, string $mode, ?Project $project = null, ?GameServer $gameServer = null): array
    {
        $restoreStopped = false;
        if ($project) {
            if (! in_array($mode, ['shell', 'console'], true)) {
                throw new OperationException('Invalid console mode.');
            }
            $project->loadMissing(['node', 'activeDeployment']);
            $node = $project->node;
            $container = $project->activeDeployment?->container_name;
            $label = $project->name;
            if (! $node || ! $node->isHealthy()) {
                throw new OperationException('The project node is not available.');
            }
            if (! $container) {
                throw new OperationException('Deploy the project before opening a terminal.');
            }
            if ($project->status === 'deploying') {
                throw new OperationException('Wait for the deployment to finish before opening a terminal.');
            }
            if ($mode === 'console' && $project->status !== 'running') {
                throw new OperationException('Start the project before opening its process console. Shell mode works while stopped.');
            }
            $restoreStopped = $project->status !== 'running';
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
            'metadata' => ['label' => $label, 'restore_stopped' => $restoreStopped],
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

        $session = TerminalSession::with(['node', 'project', 'gameServer'])->where('ticket_hash', $hash)->first();
        if ($session && ($session->metadata['restore_stopped'] ?? false) && $session->project_id) {
            // The project was stopped when the terminal was requested. Start its
            // container just for this shell session; end() stops it again when
            // the last terminal disconnects.
            if (! $this->temporarilyStartContainer($session)) {
                $this->end($session, 'container_start_failed');

                return null;
            }
        }

        return $session;
    }

    protected function temporarilyStartContainer(TerminalSession $session): bool
    {
        $node = $session->node;
        if (! $node || ! $node->isHealthy()) {
            return false;
        }
        $agent = AgentClient::for($node);
        try {
            $status = $agent->containerStatus($session->container_name, 10);
            if (! ($status['running'] ?? false)) {
                $agent->containerAction($session->container_name, 'start', 30);
                for ($i = 0; $i < 20; $i++) {
                    $status = $agent->containerStatus($session->container_name, 10);
                    if ($status['running'] ?? false) {
                        break;
                    }
                    usleep(250_000);
                }
            }
            if ($status['running'] ?? false) {
                Container::where('node_id', $node->id)->where('name', $session->container_name)
                    ->update(['status' => 'running', 'state' => 'running', 'last_seen_at' => now()]);

                return true;
            }
        } catch (\Throwable) {
            // Reported as a failed terminal start below.
        }

        return false;
    }

    protected function stopTemporaryContainer(TerminalSession $session): void
    {
        if (! $session->project_id || $session->game_server_id) {
            return;
        }
        // Do not stop the container while another terminal session is still active or about to connect.
        $otherActive = TerminalSession::where('project_id', $session->project_id)
            ->where('id', '!=', $session->id)
            ->where(function ($q) {
                $q->where('status', 'active')
                    ->orWhere(fn ($pending) => $pending->where('status', 'pending')->where('ticket_expires_at', '>', now()));
            })
            ->exists();
        if ($otherActive) {
            return;
        }

        $project = Project::with(['node', 'activeDeployment'])->find($session->project_id);
        if (! $project || $project->status === 'running' || $project->status === 'deploying') {
            return;
        }
        $node = $project->node;
        if (! $node || ! $node->isHealthy() || $project->activeDeployment?->container_name !== $session->container_name) {
            return;
        }
        try {
            AgentClient::for($node)->containerAction($session->container_name, 'stop', 15);
            Container::where('node_id', $node->id)->where('name', $session->container_name)
                ->update(['status' => 'stopped', 'state' => 'exited', 'last_seen_at' => now()]);
        } catch (\Throwable) {
            // Best effort: the next poll will reconcile the container state.
        }
    }

    public function end(TerminalSession $session, string $reason): void
    {
        if ($session->ended_at) {
            return;
        }
        $session->update(['status' => 'ended', 'ended_at' => now(), 'end_reason' => $reason]);
        if ($session->metadata['restore_stopped'] ?? false) {
            $this->stopTemporaryContainer($session);
        }
        $label = $session->metadata['label'] ?? $session->container_name;
        ActivityLogger::log('terminal.ended', "Terminal session on {$label} ended ({$reason})", $session->project ?? $session->gameServer, [
            'session_id' => $session->id, 'container' => $session->container_name, 'reason' => $reason, 'mode' => $session->mode,
        ], $session->user_id ? User::find($session->user_id) : null);
    }
}
