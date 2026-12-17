<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\GameServer;
use App\Services\ActivityLogger;
use App\Services\Agent\AgentClient;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Throwable;

class MinecraftToolsController extends Controller
{
    public function properties(GameServer $gameServer): JsonResponse
    {
        if (! $gameServer->node || ! $gameServer->volume_name) {
            return response()->json(['message' => 'Game server volume is not ready.'], 422);
        }

        try {
            $resp = AgentClient::for($gameServer->node)->rawGet(
                '/v1/volumes/'.rawurlencode($gameServer->volume_name).'/files/content',
                ['path' => 'server.properties'],
            );
            $raw = $resp->body();
        } catch (Throwable) {
            $raw = '';
        }

        $parsed = [];
        foreach (preg_split('/\r?\n/', $raw) ?: [] as $line) {
            $trimmed = trim($line);
            if ($trimmed === '' || str_starts_with($trimmed, '#')) {
                continue;
            }
            $pos = strpos($trimmed, '=');
            if ($pos === false) {
                continue;
            }
            $key = trim(substr($trimmed, 0, $pos));
            $val = trim(substr($trimmed, $pos + 1));
            if ($key !== '') {
                $parsed[$key] = $val;
            }
        }

        return response()->json([
            'data' => [
                'exists' => $raw !== '',
                'properties' => $parsed === [] ? new \stdClass() : $parsed,
                'raw' => $raw,
            ],
        ]);
    }

    public function updateProperties(Request $request, GameServer $gameServer): JsonResponse
    {
        $data = $request->validate([
            'properties' => ['required', 'array'],
        ]);

        if (! $gameServer->node || ! $gameServer->volume_name) {
            return response()->json(['message' => 'Game server volume is not ready.'], 422);
        }

        $lines = ['# Minecraft server properties (managed via Cloud Panel)'];
        foreach ($data['properties'] as $key => $val) {
            $k = preg_replace('/[^A-Za-z0-9._-]/', '', (string) $key);
            if ($k === '') {
                continue;
            }
            $v = str_replace(["\r", "\n"], '', is_bool($val) ? ($val ? 'true' : 'false') : (string) $val);
            $lines[] = "{$k}={$v}";
        }
        $content = implode("\n", $lines)."\n";

        AgentClient::for($gameServer->node)->uploadContents(
            'PUT',
            '/v1/volumes/'.rawurlencode($gameServer->volume_name).'/files',
            ['path' => 'server.properties'],
            $content,
            30,
            'application/octet-stream',
        );

        ActivityLogger::log('game_server.properties_updated', "Updated server.properties for {$gameServer->name}", $gameServer);

        return response()->json([
            'message' => 'server.properties saved. Restart the server to apply changes.',
            'data' => ['saved' => true],
        ]);
    }

    public function players(GameServer $gameServer): JsonResponse
    {
        if ($gameServer->status !== 'running' || ! $gameServer->node || ! $gameServer->container_name) {
            return response()->json([
                'data' => ['online' => 0, 'max' => 0, 'players' => [], 'raw' => 'Server is not running.'],
            ]);
        }

        try {
            $res = AgentClient::for($gameServer->node)->exec(
                $gameServer->container_name,
                ['rcon-cli', 'list'],
                [],
                null,
                10000,
                15,
            );
            $raw = trim((string) ($res['output'] ?? $res['stdout'] ?? ''));
            // Typical output: "There are 2 of a max of 20 players online: Steve, Alex"
            $online = 0;
            $max = 0;
            $players = [];
            if (preg_match('/There are (\d+) of a max of (\d+) players online:(.*)/i', $raw, $m)) {
                $online = (int) $m[1];
                $max = (int) $m[2];
                $list = trim($m[3]);
                if ($list !== '') {
                    $players = array_values(array_filter(array_map('trim', explode(',', $list))));
                }
            }

            return response()->json([
                'data' => [
                    'online' => $online,
                    'max' => $max,
                    'players' => $players,
                    'raw' => $raw,
                ],
            ]);
        } catch (Throwable $e) {
            return response()->json([
                'data' => ['online' => 0, 'max' => 0, 'players' => [], 'raw' => $e->getMessage()],
            ]);
        }
    }

    public function playerAction(Request $request, GameServer $gameServer): JsonResponse
    {
        $data = $request->validate([
            'action' => ['required', 'string', 'in:kick,ban,pardon,op,deop,whitelist_add,whitelist_remove'],
            'player' => ['required', 'string', 'max:32', 'regex:/^[A-Za-z0-9_.-]{1,32}$/'],
            'reason' => ['nullable', 'string', 'max:160'],
        ]);

        if ($gameServer->status !== 'running' || ! $gameServer->node || ! $gameServer->container_name) {
            return response()->json(['message' => 'Server must be running to execute player actions.'], 422);
        }

        $player = $data['player'];
        $reason = trim((string) ($data['reason'] ?? ''));
        $rconCmd = match ($data['action']) {
            'kick' => $reason !== '' ? "kick {$player} {$reason}" : "kick {$player}",
            'ban' => $reason !== '' ? "ban {$player} {$reason}" : "ban {$player}",
            'pardon' => "pardon {$player}",
            'op' => "op {$player}",
            'deop' => "deop {$player}",
            'whitelist_add' => "whitelist add {$player}",
            'whitelist_remove' => "whitelist remove {$player}",
        };

        $res = AgentClient::for($gameServer->node)->exec(
            $gameServer->container_name,
            ['rcon-cli', $rconCmd],
            [],
            null,
            10000,
            15,
        );
        $output = trim((string) ($res['output'] ?? $res['stdout'] ?? ''));
        ActivityLogger::log('game_server.player_action', "Ran {$data['action']} on {$player} ({$gameServer->name})", $gameServer);

        return response()->json([
            'message' => $output ?: "Executed {$rconCmd}.",
            'data' => ['output' => $output],
        ]);
    }
}
