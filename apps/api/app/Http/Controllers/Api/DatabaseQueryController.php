<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\DatabaseInstance;
use App\Services\ActivityLogger;
use App\Services\Agent\AgentClient;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Throwable;

class DatabaseQueryController extends Controller
{
    public function execute(Request $request, DatabaseInstance $database): JsonResponse
    {
        $data = $request->validate([
            'query' => ['required', 'string', 'max:20000'],
            'database_name' => ['nullable', 'string', 'max:128'],
        ]);

        if ($database->status !== 'running' || ! $database->node) {
            return response()->json(['message' => 'Database must be running on an online node to run queries.'], 422);
        }

        $query = trim($data['query']);
        $defaultCred = $database->credentials()->where('is_default', true)->first() ?? $database->credentials()->first();
        $dbName = trim((string) ($data['database_name'] ?? '')) ?: ($defaultCred?->database_name ?: $database->name);
        $start = microtime(true);

        try {
            $agent = AgentClient::for($database->node);
            $container = $database->containerName();

            if ($database->engine === 'postgresql') {
                $user = $defaultCred?->username ?: 'postgres';
                $pass = (string) ($defaultCred?->password ?: $database->root_password);
                $res = $agent->exec(
                    $container,
                    ['psql', '-U', $user, '-d', $dbName, '-v', 'ON_ERROR_STOP=1', '-P', 'pager=off', '-c', $query],
                    ['PGPASSWORD' => $pass],
                    null,
                    30000,
                    40,
                );
            } elseif (in_array($database->engine, ['mysql', 'mariadb'], true)) {
                $bin = $database->engine === 'mariadb' ? 'mariadb' : 'mysql';
                $pass = (string) $database->root_password;
                $res = $agent->exec(
                    $container,
                    [$bin, '-u', 'root', $dbName, '--table', '-e', $query],
                    ['MYSQL_PWD' => $pass],
                    null,
                    30000,
                    40,
                );
            } elseif ($database->engine === 'redis') {
                $pass = (string) $database->root_password;
                // Tokenize redis command safely respecting quotes
                preg_match_all('/"(?:\\\\.|[^"\\\\])*"|\'(?:\\\\.|[^\'\\\\])*\'|\S+/', $query, $m);
                $args = array_map(fn ($tok) => trim($tok, "\"'"), $m[0] ?? []);
                if ($args === []) {
                    return response()->json(['message' => 'Enter a Redis command (e.g. INFO keyspace or KEYS *).'], 422);
                }
                $cmd = ['redis-cli', '--no-auth-warning'];
                if ($pass !== '') {
                    $cmd[] = '-a';
                    $cmd[] = $pass;
                }
                $cmd = array_merge($cmd, $args);
                $res = $agent->exec($container, $cmd, [], null, 15000, 25);
            } else {
                return response()->json(['message' => "Query runner is not supported for engine [{$database->engine}]."], 422);
            }

            $durationMs = (int) round((microtime(true) - $start) * 1000);
            $exitCode = (int) ($res['exit_code'] ?? $res['exitCode'] ?? 0);
            $output = (string) ($res['output'] ?? trim(((string) ($res['stdout'] ?? ''))."\n".((string) ($res['stderr'] ?? ''))));

            ActivityLogger::log('database.query_executed', "Executed query on {$database->name}", $database, [
                'engine' => $database->engine,
                'exit_code' => $exitCode,
                'duration_ms' => $durationMs,
            ]);

            return response()->json([
                'data' => [
                    'exit_code' => $exitCode,
                    'output' => mb_substr($output, 0, 100000),
                    'duration_ms' => $durationMs,
                ],
            ]);
        } catch (Throwable $e) {
            return response()->json(['message' => 'Query failed: '.$e->getMessage()], 422);
        }
    }
}
