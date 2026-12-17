<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\EnvGroup;
use App\Models\EnvGroupVariable;
use App\Models\Project;
use App\Services\ActivityLogger;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Validation\Rule;

class EnvGroupController extends Controller
{
    public function index(): JsonResponse
    {
        $groups = EnvGroup::query()
            ->with(['variables', 'projects:id,name,slug'])
            ->orderBy('name')
            ->get();

        return response()->json(['data' => $groups]);
    }

    public function store(Request $request): JsonResponse
    {
        $data = $request->validate([
            'name' => ['required', 'string', 'max:120', Rule::unique('env_groups', 'name')],
            'description' => ['nullable', 'string', 'max:255'],
        ]);

        $group = EnvGroup::create($data);
        ActivityLogger::log('env_group.created', "Created environment group {$group->name}", $group);

        return response()->json(['data' => $group->load(['variables', 'projects:id,name,slug'])], 201);
    }

    public function update(Request $request, EnvGroup $envGroup): JsonResponse
    {
        $data = $request->validate([
            'name' => ['sometimes', 'string', 'max:120', Rule::unique('env_groups', 'name')->ignore($envGroup->id)],
            'description' => ['nullable', 'string', 'max:255'],
        ]);

        $envGroup->update($data);

        return response()->json(['data' => $envGroup->fresh()->load(['variables', 'projects:id,name,slug'])]);
    }

    public function destroy(EnvGroup $envGroup): JsonResponse
    {
        $name = $envGroup->name;
        $envGroup->delete();
        ActivityLogger::log('env_group.deleted', "Deleted environment group {$name}");

        return response()->json(['message' => 'Environment group deleted.']);
    }

    public function storeVariable(Request $request, EnvGroup $envGroup): JsonResponse
    {
        $data = $request->validate([
            'key' => ['required', 'string', 'max:128', 'regex:/^[A-Za-z_][A-Za-z0-9_]*$/'],
            'value' => ['present', 'nullable', 'string', 'max:10000'],
            'is_secret' => ['sometimes', 'boolean'],
            'build_time' => ['sometimes', 'boolean'],
        ]);

        $var = $envGroup->variables()->updateOrCreate(
            ['key' => $data['key']],
            [
                'value' => (string) ($data['value'] ?? ''),
                'is_secret' => (bool) ($data['is_secret'] ?? false),
                'build_time' => (bool) ($data['build_time'] ?? false),
            ],
        );

        return response()->json(['data' => $var], 201);
    }

    public function destroyVariable(EnvGroup $envGroup, EnvGroupVariable $variable): JsonResponse
    {
        abort_unless($variable->env_group_id === $envGroup->id, 404);
        $variable->delete();

        return response()->json(['message' => 'Variable removed.']);
    }

    public function syncProject(Request $request, Project $project): JsonResponse
    {
        $data = $request->validate([
            'env_group_ids' => ['required', 'array'],
            'env_group_ids.*' => ['uuid', 'exists:env_groups,id'],
        ]);

        $project->envGroups()->sync($data['env_group_ids']);
        ActivityLogger::log('project.env_groups_synced', "Updated shared environment groups for {$project->name}", $project);

        return response()->json(['data' => $project->envGroups()->with('variables')->get()]);
    }

    public function projectGroups(Project $project): JsonResponse
    {
        return response()->json(['data' => $project->envGroups()->with('variables')->get()]);
    }
}
