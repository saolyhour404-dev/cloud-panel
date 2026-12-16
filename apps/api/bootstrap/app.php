<?php

use App\Http\Middleware\EnsureAdmin;
use Illuminate\Foundation\Application;
use Illuminate\Foundation\Configuration\Exceptions;
use Illuminate\Foundation\Configuration\Middleware;
use Illuminate\Http\Request;

return Application::configure(basePath: dirname(__DIR__))
    ->withRouting(
        web: __DIR__.'/../routes/web.php',
        api: __DIR__.'/../routes/api.php',
        commands: __DIR__.'/../routes/console.php',
        health: '/up',
    )
    ->withMiddleware(function (Middleware $middleware) {
        // The API is only reachable behind the bundled Traefik reverse proxy in
        // production (or directly on localhost in development).
        $middleware->trustProxies(at: '*');
        $middleware->statefulApi();
        $middleware->alias([
            'admin' => EnsureAdmin::class,
        ]);
    })
    ->withExceptions(function (Exceptions $exceptions) {
        $exceptions->shouldRenderJsonWhen(function (Request $request) {
            return $request->is('api/*') || $request->expectsJson();
        });
        $exceptions->render(function (\App\Exceptions\OperationException $e, Request $request) {
            if ($request->is('api/*')) {
                return response()->json(['message' => $e->getMessage(), 'code' => 'operation_failed'], 422);
            }

            return null;
        });
        $exceptions->render(function (\App\Services\Agent\AgentException $e, Request $request) {
            if ($request->is('api/*')) {
                // Preserve client-side 4xx outcomes (missing files, validation, conflicts, size limits)
                // instead of masking them as gateway 502 errors.
                $status = in_array($e->status, [400, 403, 404, 409, 413, 422], true) ? $e->status : 502;

                return response()->json([
                    'message' => $e->getMessage(),
                    'code' => $e->errorCode ?: 'agent_error',
                    'logs' => $e->logs !== '' ? mb_substr($e->logs, -20000) : null,
                ], $status);
            }

            return null;
        });
    })->create();
