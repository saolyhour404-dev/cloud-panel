<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\GameServer;
use App\Models\Project;
use App\Models\TerminalSession;
use App\Services\TerminalService;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Validation\ValidationException;

class TerminalController extends Controller
{
    public function __construct(private readonly TerminalService $terminals) {}

    public function issue(Request $request): JsonResponse
    {
        $data = $request->validate([
            'mode' => ['sometimes', 'in:shell,console'],
            'project_id' => ['nullable', 'uuid', 'required_without:game_server_id'],
            'game_server_id' => ['nullable', 'uuid', 'required_without:project_id'],
        ]);
        if (! empty($data['project_id']) && ! empty($data['game_server_id'])) {
            throw ValidationException::withMessages(['target' => ['Choose either a project or a game server, not both.']]);
        }
        try {
            if (! empty($data['project_id'])) {
                $project = Project::findOrFail($data['project_id']);
                $mode = $data['mode'] ?? 'shell';
                $ticket = $this->terminals->issue($request->user(), $request, $mode, project: $project);
            } else {
                $server = GameServer::findOrFail($data['game_server_id']);
                $mode = $data['mode'] ?? 'console';
                $ticket = $this->terminals->issue($request->user(), $request, $mode, gameServer: $server);
            }
        } catch (\App\Exceptions\OperationException $e) {
            throw ValidationException::withMessages(['target' => [$e->getMessage()]]);
        }

        return response()->json(['data' => $ticket], 201);
    }

    public function sessions(Request $request): JsonResponse
    {
        $sessions = TerminalSession::with(['project:id,name,slug', 'gameServer:id,name', 'node:id,name'])
            ->orderByDesc('created_at')->limit(40)->get()
            ->map(fn (TerminalSession $s) => [
                'id' => $s->id,
                'user_id' => $s->user_id,
                'project' => $s->project,
                'game_server' => $s->gameServer,
                'node' => $s->node?->only(['id', 'name']),
                'container_name' => $s->container_name,
                'mode' => $s->mode,
                'status' => $s->status,
                'started_at' => $s->started_at,
                'ended_at' => $s->ended_at,
                'end_reason' => $s->end_reason,
                'created_at' => $s->created_at,
                'label' => $s->metadata['label'] ?? null,
            ]);

        return response()->json(['data' => $sessions]);
    }
}
