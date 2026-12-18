<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\Project;
use App\Services\ActivityLogger;
use Illuminate\Http\JsonResponse;
use Illuminate\Support\Str;

class DeployHookController extends Controller
{
    public function show(Project $project): JsonResponse
    {
        return response()->json([
            'data' => [
                'enabled' => ! empty($project->deploy_hook_token),
                'url' => $project->deploy_hook_token
                    ? url('/api/webhooks/deploy/'.$project->deploy_hook_token)
                    : null,
                'webhook_secret' => $project->webhook_secret,
                'deployment_method' => $project->deployment_method,
                'auto_deploy' => (bool) $project->auto_deploy,
                'repo_branch' => $project->repo_branch,
                'github_url' => url('/api/webhooks/github/'.$project->id),
                'gitlab_url' => url('/api/webhooks/gitlab/'.$project->id),
                'generic_url' => url('/api/webhooks/generic/'.$project->id),
            ],
        ]);
    }

    public function rotate(Project $project): JsonResponse
    {
        $token = Str::random(48);
        $project->update(['deploy_hook_token' => $token]);
        ActivityLogger::log('project.deploy_hook_rotated', "Generated deploy hook URL for {$project->name}", $project);

        return response()->json([
            'message' => 'Deploy hook URL generated.',
            'data' => [
                'enabled' => true,
                'url' => url('/api/webhooks/deploy/'.$token),
            ],
        ]);
    }

    public function destroy(Project $project): JsonResponse
    {
        $project->update(['deploy_hook_token' => null]);
        ActivityLogger::log('project.deploy_hook_disabled', "Disabled deploy hook URL for {$project->name}", $project);

        return response()->json([
            'message' => 'Deploy hook disabled.',
            'data' => ['enabled' => false, 'url' => null],
        ]);
    }
}
