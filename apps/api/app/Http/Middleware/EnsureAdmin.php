<?php

namespace App\Http\Middleware;

use Closure;
use Illuminate\Http\Request;
use Symfony\Component\HttpFoundation\Response;

class EnsureAdmin
{
    /**
     * This is a private, single-operator panel. Every authenticated account is
     * an administrator, but the check is kept explicit so non-admin accounts
     * can never access infrastructure endpoints if one is ever created.
     */
    public function handle(Request $request, Closure $next): Response
    {
        $user = $request->user();
        if (! $user || ! $user->is_admin) {
            abort(403, 'Administrator access is required.');
        }

        return $next($request);
    }
}
