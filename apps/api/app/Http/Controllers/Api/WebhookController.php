<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\Project;
use App\Services\DeploymentService;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Symfony\Component\HttpKernel\Exception\ConflictHttpException;

class WebhookController extends Controller
{
    public function __construct(private readonly DeploymentService $deployments) {}

    /**
     * GitHub push webhook for automatic deployments. Authenticated with the
     * project's per-project HMAC secret (X-Hub-Signature-256), never a session.
     */
    public function github(Request $request, Project $project): JsonResponse
    {
        $secret = (string) $project->webhook_secret;
        $signature = (string) $request->header('X-Hub-Signature-256', '');
        $raw = $request->getContent();
        if ($secret === '' || ! str_starts_with($signature, 'sha256=')) {
            return response()->json(['message' => 'Invalid webhook signature.'], 401);
        }
        $expected = 'sha256='.hash_hmac('sha256', $raw, $secret);
        if (! hash_equals($expected, $signature)) {
            return response()->json(['message' => 'Invalid webhook signature.'], 401);
        }
        $event = (string) $request->header('X-GitHub-Event', '');
        if ($event === 'ping') {
            return response()->json(['message' => 'pong']);
        }
        if ($event !== 'push') {
            return response()->json(['message' => "Event [{$event}] ignored."], 202);
        }
        if (! $project->auto_deploy || $project->deployment_method !== 'github') {
            return response()->json(['message' => 'Auto-deploy is disabled for this project.'], 202);
        }
        $payload = json_decode($raw, true);
        $ref = is_array($payload) ? (string) ($payload['ref'] ?? '') : '';
        $branch = str_replace('refs/heads/', '', $ref);
        if ($branch !== (string) $project->repo_branch) {
            return response()->json(['message' => "Push to [{$branch}] ignored; tracking [{$project->repo_branch}]."], 202);
        }
        try {
            $deployment = $this->deployments->queue($project, 'github-webhook', [
                'commit_sha' => $payload['after'] ?? null,
                'pusher' => $payload['pusher']['name'] ?? null,
            ]);
        } catch (ConflictHttpException $e) {
            return response()->json(['message' => 'A deployment is already in progress; webhook ignored.'], 202);
        } catch (\App\Exceptions\OperationException $e) {
            return response()->json(['message' => 'Deployment could not be queued: '.$e->getMessage()], 202);
        }

        return response()->json(['message' => 'Deployment queued.', 'data' => ['deployment_id' => $deployment->id, 'number' => $deployment->number]], 202);
    }

    /**
     * Secret Deploy Hook URL for CI/CD (GitHub Actions, GitLab CI, custom scripts).
     * Authenticated solely by the per-project random token in the URL.
     */
    public function deployHook(Request $request, string $token): JsonResponse
    {
        if (strlen($token) < 32) {
            return response()->json(['message' => 'Invalid deploy hook token.'], 401);
        }
        $project = Project::query()->where('deploy_hook_token', $token)->first();
        if (! $project) {
            return response()->json(['message' => 'Invalid deploy hook token.'], 401);
        }
        try {
            $deployment = $this->deployments->queue($project, 'deploy-hook', [
                'ip' => $request->ip(),
                'note' => is_string($request->input('note')) ? mb_substr($request->input('note'), 0, 120) : null,
            ]);
        } catch (ConflictHttpException $e) {
            return response()->json(['message' => 'A deployment is already in progress.'], 409);
        } catch (\App\Exceptions\OperationException $e) {
            return response()->json(['message' => 'Deployment could not be queued: '.$e->getMessage()], 422);
        }

        return response()->json([
            'message' => 'Deployment queued.',
            'data' => [
                'project' => $project->slug,
                'deployment_id' => $deployment->id,
                'number' => $deployment->number,
            ],
        ], 202);
    }
}
