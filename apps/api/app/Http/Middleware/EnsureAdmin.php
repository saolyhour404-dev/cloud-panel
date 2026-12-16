<?php

namespace App\Http\Middleware;

use Closure;
use Illuminate\Http\Request;
use Laravel\Sanctum\PersonalAccessToken;
use Symfony\Component\HttpFoundation\Response;

class EnsureAdmin
{
    /**
     * This is a private, single-operator panel. Every authenticated account is
     * an administrator, but the check is kept explicit so non-admin accounts
     * can never access infrastructure endpoints if one is ever created.
     *
     * For Sanctum personal access tokens (not SPA cookie sessions), also enforce
     * the token's scoped abilities (`read`, `deploy`, `manage`, or `*`).
     */
    public function handle(Request $request, Closure $next): Response
    {
        $user = $request->user();
        if (! $user || ! $user->is_admin) {
            abort(403, 'Administrator access is required.');
        }

        $token = $user->currentAccessToken();
        if ($token instanceof PersonalAccessToken && $token->exists && ! $token->can('*')) {
            $required = $this->requiredAbility($request);
            if ($required !== null) {
                $allowed = match ($required) {
                    'read' => $token->can('read') || $token->can('deploy') || $token->can('manage'),
                    'deploy' => $token->can('deploy') || $token->can('manage'),
                    'manage' => $token->can('manage'),
                    default => false,
                };
                if (! $allowed) {
                    abort(403, "This API token lacks the '{$required}' ability required for this action.");
                }
            }
        }

        return $next($request);
    }

    protected function requiredAbility(Request $request): ?string
    {
        $method = strtoupper($request->method());
        $path = trim($request->path(), '/');

        if ($path === 'api/auth/me' || $path === 'api/auth/logout') {
            return null;
        }

        // Sensitive reads, credential reveals, exports, terminal sessions, and token/session management require 'manage'.
        if (preg_match('#/(reveal|export|credentials|terminal|tokens|sessions)(/|$)#', '/'.$path) || str_starts_with($path, 'api/auth/')) {
            return 'manage';
        }

        if (in_array($method, ['GET', 'HEAD', 'OPTIONS'], true)) {
            return 'read';
        }

        // Project deployment & runtime control actions are permitted for 'deploy' tokens.
        if (preg_match('#^api/projects/[^/]+/(deploy|deploy-from-files|redeploy|rebuild|rollback|start|stop|restart|source|detect)$#', $path)
            || preg_match('#^api/projects/[^/]+/deployments/[^/]+/cancel$#', $path)
            || preg_match('#^api/projects/detect-(archive|source)$#', $path)) {
            return 'deploy';
        }

        return 'manage';
    }
}
