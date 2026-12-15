<?php

namespace App\Services;

use App\Models\DatabaseCredential;
use App\Models\DatabaseInstance;
use App\Models\Project;

class DatabaseEnvService
{
    /**
     * Build environment variables for databases linked to a project. Explicit
     * project environment variables always win over generated ones.
     *
     * @return array<string, string>
     */
    public function envFor(Project $project): array
    {
        $existing = $project->environmentVariables()->pluck('key')->all();
        $env = [];

        $project->loadMissing('databases.credentials');
        foreach ($project->databases as $database) {
            /** @var DatabaseInstance $database */
            if ($database->status !== 'running' || ! $database->internal_host) {
                continue;
            }
            $pivot = $database->pivot;
            $prefix = strtoupper((string) ($pivot?->env_prefix ?: ($database->engine === 'redis' ? 'REDIS' : 'DB')));
            $prefix = preg_replace('/[^A-Z0-9_]/', '_', $prefix) ?: 'DB';
            $credential = null;
            if ($pivot?->database_credential_id) {
                $credential = $database->credentials->firstWhere('id', $pivot->database_credential_id);
            }
            $credential ??= $database->credentials->firstWhere('is_default', true) ?? $database->credentials->first();

            $pairs = [];
            if ($database->engine === 'redis') {
                $pairs = [
                    "{$prefix}_HOST" => $database->internal_host,
                    "{$prefix}_PORT" => (string) $database->internal_port,
                    "{$prefix}_PASSWORD" => $credential?->password ?? '',
                    "{$prefix}_CLIENT" => 'predis',
                ];
            } else {
                $pairs = [
                    "{$prefix}_CONNECTION" => $database->engine === 'postgresql' ? 'pgsql' : 'mysql',
                    "{$prefix}_HOST" => $database->internal_host,
                    "{$prefix}_PORT" => (string) $database->internal_port,
                    "{$prefix}_DATABASE" => $credential?->database_name ?? 'app',
                    "{$prefix}_USERNAME" => $credential?->username ?? 'app',
                    "{$prefix}_PASSWORD" => $credential?->password ?? '',
                ];
            }

            foreach ($pairs as $key => $value) {
                if (! in_array($key, $existing, true) && ! array_key_exists($key, $env)) {
                    $env[$key] = (string) $value;
                }
            }
        }

        return $env;
    }

    /** Connection details for the dashboard (password only included when explicitly revealed). */
    public function details(DatabaseInstance $database, ?DatabaseCredential $credential = null, bool $reveal = false): array
    {
        $credential ??= $database->credentials()->where('is_default', true)->first() ?? $database->credentials()->first();
        if (! $credential) {
            return ['host' => $database->internal_host, 'port' => $database->internal_port, 'username' => null, 'password' => null, 'database' => null, 'connection_string' => null];
        }
        $password = $reveal ? $credential->password : null;
        $scheme = match ($database->engine) {
            'postgresql' => 'postgresql',
            'mysql', 'mariadb' => 'mysql',
            'redis' => 'redis',
            default => 'tcp',
        };
        $auth = $credential->username ? rawurlencode($credential->username).($password ? ':'.rawurlencode($password) : '').'@' : '';
        $db = $credential->database_name ? '/'.rawurlencode($credential->database_name) : '';
        $connection = "{$scheme}://{$auth}{$database->internal_host}:{$database->internal_port}{$db}";

        return [
            'host' => $database->internal_host,
            'port' => $database->internal_port,
            'username' => $credential->username,
            'password' => $password,
            'database' => $credential->database_name,
            'connection_string' => $connection,
            'public' => $database->public_exposed ? ['host' => $database->node?->hostname, 'port' => $database->public_port] : null,
        ];
    }
}
