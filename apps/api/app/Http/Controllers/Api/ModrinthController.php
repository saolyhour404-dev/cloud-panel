<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\GameServer;
use App\Services\Modrinth\MinecraftModrinthService;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Validation\Rule;
use Illuminate\Validation\ValidationException;

/**
 * Modrinth integration for Minecraft Java game servers: browse plugins, mods
 * and modpacks via the public Modrinth API, install them straight into the
 * server's plugins/ or mods/ folder, check for updates and remove files.
 */
class ModrinthController extends Controller
{
    public function __construct(private readonly MinecraftModrinthService $modrinth) {}

    /** @return array<int, string> */
    protected function gameVersionRules(): array
    {
        return ['sometimes', 'nullable', 'string', 'max:32', 'regex:/^(any|[A-Za-z0-9][A-Za-z0-9._-]{0,31})$/'];
    }

    public function context(GameServer $gameServer): JsonResponse
    {
        return response()->json(['data' => $this->modrinth->context($gameServer)]);
    }

    public function search(Request $request, GameServer $gameServer): JsonResponse
    {
        $data = $request->validate([
            'query' => ['sometimes', 'nullable', 'string', 'max:120'],
            'project_type' => ['sometimes', 'nullable', 'string', Rule::in(['plugin', 'mod', 'modpack'])],
            'game_version' => $this->gameVersionRules(),
            'index' => ['sometimes', 'string', Rule::in(['relevance', 'downloads', 'follows', 'newest', 'updated'])],
            'offset' => ['sometimes', 'integer', 'min:0', 'max:100000'],
            'limit' => ['sometimes', 'integer', 'min:1', 'max:50'],
        ]);

        return response()->json(['data' => $this->modrinth->search($gameServer, $data)]);
    }

    public function project(Request $request, GameServer $gameServer, string $project): JsonResponse
    {
        if (! preg_match('/^[A-Za-z0-9_.-]{1,64}$/', $project)) {
            abort(404);
        }
        $data = $request->validate([
            'game_version' => $this->gameVersionRules(),
            'project_type' => ['sometimes', 'nullable', 'string', Rule::in(['plugin', 'mod', 'modpack'])],
        ]);

        return response()->json(['data' => $this->modrinth->projectDetail($gameServer, $project, $data)]);
    }

    public function install(Request $request, GameServer $gameServer): JsonResponse
    {
        $data = $request->validate([
            'version_id' => ['required_without:project_id', 'nullable', 'string', 'max:32', 'regex:/^[A-Za-z0-9]{4,32}$/'],
            'project_id' => ['required_without:version_id', 'nullable', 'string', 'max:32', 'regex:/^[A-Za-z0-9]{4,32}$/'],
            'game_version' => $this->gameVersionRules(),
            'include_dependencies' => ['sometimes', 'boolean'],
        ]);
        if (empty($data['version_id']) && empty($data['project_id'])) {
            throw ValidationException::withMessages(['version_id' => ['Choose a Modrinth version or project to install.']]);
        }
        $payload = [
            'version_id' => $data['version_id'] ?? null,
            'project_id' => $data['project_id'] ?? null,
            'include_dependencies' => (bool) ($data['include_dependencies'] ?? true),
        ];
        if (array_key_exists('game_version', $data)) {
            $payload['game_version'] = $data['game_version'];
        }
        $result = $this->modrinth->install($gameServer, $payload);

        return response()->json(['data' => $result, 'message' => $result['message']]);
    }

    public function installed(Request $request, GameServer $gameServer): JsonResponse
    {
        return response()->json(['data' => $this->modrinth->installed($gameServer, $request->boolean('check_updates'))]);
    }

    public function uninstall(Request $request, GameServer $gameServer): JsonResponse
    {
        $data = $request->validate(['path' => ['required', 'string', 'max:500']]);
        $result = $this->modrinth->uninstall($gameServer, $data['path']);

        return response()->json(['data' => $result, 'message' => 'Removed '.$result['path'].'. Restart the server to apply the change.']);
    }

    public function modpacks(GameServer $gameServer): JsonResponse
    {
        return response()->json(['data' => $this->modrinth->modpackInstalls($gameServer)]);
    }

    public function installModpack(Request $request, GameServer $gameServer): JsonResponse
    {
        $data = $request->validate([
            'version_id' => ['required', 'string', 'max:32', 'regex:/^[A-Za-z0-9]{4,32}$/'],
        ]);
        $record = $this->modrinth->queueModpackInstall($gameServer, $data['version_id']);

        return response()->json([
            'data' => $record,
            'message' => 'Modpack installation queued. Files are downloaded, verified and uploaded to the server volume in the background.',
        ], 202);
    }
}
