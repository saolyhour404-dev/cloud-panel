<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\GameServer;
use App\Models\GameTemplate;
use App\Models\Project;
use App\Models\RuntimeTemplate;
use App\Services\ActivityLogger;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Validation\Rule;
use Illuminate\Validation\ValidationException;

class TemplateController extends Controller
{
    public function runtimeIndex(): JsonResponse
    {
        return response()->json(['data' => RuntimeTemplate::orderBy('category')->orderBy('name')->get()]);
    }

    public function runtimeShow(RuntimeTemplate $runtimeTemplate): JsonResponse
    {
        return response()->json(['data' => $runtimeTemplate]);
    }

    public function runtimeStore(Request $request): JsonResponse
    {
        $data = $this->validateRuntime($request, true);
        if (RuntimeTemplate::where('slug', $data['slug'])->exists()) {
            throw ValidationException::withMessages(['slug' => ['A runtime template with this slug already exists.']]);
        }
        $template = RuntimeTemplate::create(array_merge([
            'category' => 'application', 'default_port' => 3000, 'version_options' => [], 'is_builtin' => false,
        ], $data, ['slug' => strtolower($data['slug']), 'is_builtin' => false]));
        ActivityLogger::log('runtime_template.created', "Runtime template {$template->name} created", $template, ['slug' => $template->slug]);

        return response()->json(['data' => $template], 201);
    }

    public function runtimeUpdate(Request $request, RuntimeTemplate $runtimeTemplate): JsonResponse
    {
        $data = $this->validateRuntime($request, false);
        unset($data['slug']);
        $runtimeTemplate->update($data);
        ActivityLogger::log('runtime_template.updated', "Runtime template {$runtimeTemplate->name} updated", $runtimeTemplate, ['slug' => $runtimeTemplate->slug]);

        return response()->json(['data' => $runtimeTemplate->fresh(), 'message' => 'Runtime template updated. New deployments use the updated template.']);
    }

    public function runtimeDestroy(RuntimeTemplate $runtimeTemplate): JsonResponse
    {
        if ($runtimeTemplate->is_builtin) {
            throw ValidationException::withMessages(['template' => ['Built-in runtime templates cannot be deleted. You can edit their Dockerfile, commands and versions instead.']]);
        }
        if (Project::where('runtime', $runtimeTemplate->slug)->exists()) {
            throw ValidationException::withMessages(['template' => ['Projects still use this runtime. Change their runtime before deleting the template.']]);
        }
        $name = $runtimeTemplate->name;
        $runtimeTemplate->delete();
        ActivityLogger::log('runtime_template.deleted', "Runtime template {$name} deleted", null, ['name' => $name]);

        return response()->json(['data' => ['deleted' => true]]);
    }

    public function gameStore(Request $request): JsonResponse
    {
        $data = $this->validateGameTemplate($request, true);
        if (GameTemplate::where('slug', $data['slug'])->exists()) {
            throw ValidationException::withMessages(['slug' => ['A game template with this slug already exists.']]);
        }
        $template = GameTemplate::create(array_merge([
            'protocol' => 'tcp', 'additional_ports' => [], 'variables' => [], 'docker_images' => [],
            'supports_players' => false, 'supports_rcon' => false, 'is_builtin' => false,
        ], $data, ['slug' => strtolower($data['slug']), 'is_builtin' => false]));
        ActivityLogger::log('game_template.created', "Game template {$template->name} created", $template, ['slug' => $template->slug]);

        return response()->json(['data' => $template], 201);
    }

    public function gameUpdate(Request $request, GameTemplate $gameTemplate): JsonResponse
    {
        $data = $this->validateGameTemplate($request, false);
        unset($data['slug']);
        $gameTemplate->update($data);
        ActivityLogger::log('game_template.updated', "Game template {$gameTemplate->name} updated", $gameTemplate, ['slug' => $gameTemplate->slug]);

        return response()->json(['data' => $gameTemplate->fresh(), 'message' => 'Game template updated. Existing servers keep their current image until reinstalled.']);
    }

    public function gameDestroy(GameTemplate $gameTemplate): JsonResponse
    {
        if ($gameTemplate->is_builtin) {
            throw ValidationException::withMessages(['template' => ['Built-in game templates cannot be deleted, but you can edit their image, startup command and variables.']]);
        }
        if (GameServer::where('game_template_id', $gameTemplate->id)->exists()) {
            throw ValidationException::withMessages(['template' => ['Game servers still use this template. Delete them before removing the template.']]);
        }
        $name = $gameTemplate->name;
        $gameTemplate->delete();
        ActivityLogger::log('game_template.deleted', "Game template {$name} deleted", null, ['name' => $name]);

        return response()->json(['data' => ['deleted' => true]]);
    }

    protected function validateRuntime(Request $request, bool $creating): array
    {
        $data = $request->validate([
            'slug' => [$creating ? 'required' : 'sometimes', 'string', 'min:2', 'max:40', 'regex:/^[a-z][a-z0-9_-]*$/', Rule::notIn(['auto', 'dockerfile', 'docker_compose', 'image'])],
            'name' => [$creating ? 'required' : 'sometimes', 'string', 'max:80'],
            'category' => ['sometimes', Rule::in(['application', 'bot', 'static', 'custom'])],
            'description' => ['sometimes', 'nullable', 'string', 'max:1000'],
            'icon' => ['sometimes', 'nullable', 'string', 'max:60'],
            'dockerfile' => [$creating ? 'required' : 'sometimes', 'nullable', 'string', 'max:100000'],
            'build_command' => ['sometimes', 'nullable', 'string', 'max:2000'],
            'start_command' => ['sometimes', 'nullable', 'string', 'max:2000'],
            'default_port' => ['sometimes', 'integer', 'min:1', 'max:65535'],
            'health_path' => ['sometimes', 'nullable', 'string', 'max:255', 'regex:/^(\/[a-zA-Z0-9._~\/+?=-]*)?$/'],
            'version_options' => ['sometimes', 'array', 'max:40'],
            'version_options.*' => ['string', 'max:32', 'regex:/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/'],
            'default_version' => ['sometimes', 'nullable', 'string', 'max:32', 'regex:/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/'],
            'config' => ['sometimes', 'array'],
        ]);
        foreach (['build_command', 'start_command'] as $key) {
            if (! empty($data[$key]) && (str_contains($data[$key], "\n") || str_contains($data[$key], "\r"))) {
                throw ValidationException::withMessages([$key => ['Commands must be a single line.']]);
            }
        }
        if (! empty($data['dockerfile']) && ! str_contains($data['dockerfile'], 'FROM')) {
            throw ValidationException::withMessages(['dockerfile' => ['A Dockerfile must contain a FROM instruction.']]);
        }

        return $data;
    }

    protected function validateGameTemplate(Request $request, bool $creating): array
    {
        return $request->validate([
            'slug' => [$creating ? 'required' : 'sometimes', 'string', 'min:2', 'max:40', 'regex:/^[a-z][a-z0-9_-]*$/'],
            'name' => [$creating ? 'required' : 'sometimes', 'string', 'max:100'],
            'game' => [$creating ? 'required' : 'sometimes', 'string', 'max:60'],
            'description' => ['sometimes', 'nullable', 'string', 'max:1000'],
            'icon' => ['sometimes', 'nullable', 'string', 'max:60'],
            'docker_images' => ['sometimes', 'array', 'max:20'],
            'docker_images.*' => ['string', 'max:300', 'regex:/^[a-zA-Z0-9][a-zA-Z0-9._\/:@-]*$/'],
            'default_image' => [$creating ? 'required' : 'sometimes', 'string', 'max:300', 'regex:/^[a-zA-Z0-9][a-zA-Z0-9._\/:@-]*$/'],
            'default_port' => [$creating ? 'required' : 'sometimes', 'integer', 'min:1', 'max:65535'],
            'additional_ports' => ['sometimes', 'array', 'max:20'],
            'additional_ports.*.port' => ['required', 'integer', 'min:1', 'max:65535'],
            'additional_ports.*.protocol' => ['sometimes', Rule::in(['tcp', 'udp', 'both'])],
            'additional_ports.*.purpose' => ['sometimes', 'nullable', 'string', 'max:60'],
            'protocol' => ['sometimes', Rule::in(['tcp', 'udp', 'both'])],
            'startup_command' => ['sometimes', 'nullable', 'string', 'max:1000'],
            'stop_command' => ['sometimes', 'nullable', 'string', 'max:200'],
            'working_dir' => ['sometimes', 'nullable', 'string', 'max:512', 'regex:/^\/[a-zA-Z0-9._\/-]*$/'],
            'variables' => ['sometimes', 'array', 'max:80'],
            'variables.*.key' => ['required', 'string', 'max:64', 'regex:/^[A-Z0-9_]+$/'],
            'variables.*.label' => ['required', 'string', 'max:100'],
            'variables.*.default' => ['sometimes', 'nullable'],
            'variables.*.description' => ['sometimes', 'nullable', 'string', 'max:500'],
            'variables.*.required' => ['sometimes', 'boolean'],
            'variables.*.secret' => ['sometimes', 'boolean'],
            'variables.*.type' => ['sometimes', Rule::in(['string', 'number', 'boolean', 'select'])],
            'variables.*.options' => ['sometimes', 'array', 'max:60'],
            'supports_players' => ['sometimes', 'boolean'],
            'supports_rcon' => ['sometimes', 'boolean'],
            'default_version' => ['sometimes', 'nullable', 'string', 'max:64'],
            'version_options' => ['sometimes', 'array', 'max:60'],
            'version_options.*' => ['string', 'max:64'],
        ]);
    }
}
