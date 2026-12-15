<?php

namespace App\Services;

use App\Models\Container;
use App\Models\DatabaseCredential;
use App\Models\DatabaseInstance;
use App\Services\Agent\AgentClient;
use App\Services\Agent\AgentException;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Str;
use App\Exceptions\OperationException;

class DatabaseService
{
    public const ENGINES = [
        'postgresql' => ['label' => 'PostgreSQL', 'versions' => ['17', '16', '15'], 'port' => 5432, 'path' => '/var/lib/postgresql/data', 'volume' => '/var/lib/postgresql/data'],
        'mysql' => ['label' => 'MySQL', 'versions' => ['8.4', '8.0'], 'port' => 3306, 'path' => '/var/lib/mysql', 'volume' => '/var/lib/mysql'],
        'mariadb' => ['label' => 'MariaDB', 'versions' => ['11.4', '10.11'], 'port' => 3306, 'path' => '/var/lib/mysql', 'volume' => '/var/lib/mysql'],
        'redis' => ['label' => 'Redis', 'versions' => ['7.4', '7.2'], 'port' => 6379, 'path' => '/data', 'volume' => '/data'],
    ];

    public function __construct(
        private readonly TraefikService $traefik,
        private readonly AlertService $alerts,
        private readonly SettingsService $settings,
    ) {}

    public function imageFor(string $engine, string $version): string
    {
        $this->assertEngineVersion($engine, $version);

        return match ($engine) {
            'postgresql' => "postgres:{$version}-alpine",
            'mysql' => "mysql:{$version}",
            'mariadb' => "mariadb:{$version}",
            'redis' => "redis:{$version}-alpine",
        };
    }

    public function assertEngineVersion(string $engine, string $version): void
    {
        if (! isset(self::ENGINES[$engine])) {
            throw new OperationException('Unsupported database engine.');
        }
        if (! in_array($version, self::ENGINES[$engine]['versions'], true)) {
            throw new OperationException("Version {$version} is not available for {$engine}.");
        }
    }

    public function generatePassword(): string
    {
        return Str::random(40);
    }

    /**
     * Provision the container and default application database/user.
     * Called from ProvisionDatabaseJob.
     */
    public function provision(DatabaseInstance $database): void
    {
        $database->loadMissing(['node', 'credentials']);
        $node = $database->node;
        if (! $node || ! $node->isHealthy()) {
            throw new OperationException('The selected node is not online or is in maintenance mode.');
        }
        if (! $node->hasRole('database') && ! $node->hasRole('general')) {
            throw new OperationException("Node {$node->name} does not have the database or general role.");
        }
        $agent = AgentClient::for($node);
        $containerName = $database->containerName();
        $volumeName = $database->volumeName();

        $database->update(['status' => 'provisioning', 'last_error' => null, 'container_name' => $containerName, 'volume_name' => $volumeName, 'internal_host' => $containerName]);

        try {
            // Recreate flow: remove any previous container with this name first (data stays in the volume).
            try {
                $agent->removeContainer($containerName, true);
            } catch (AgentException $e) {
                if ($e->status !== 404) {
                    throw $e;
                }
            }

            $agent->runContainer($this->containerSpec($database), 600);
            $this->waitUntilHealthy($agent, $containerName, 200);

            $credential = $database->credentials()->where('is_default', true)->first();
            if (! $credential) {
                $credential = $this->bootstrapDefaultCredential($database, $agent);
            }

            $database->update(['status' => 'running', 'health_status' => 'healthy', 'last_health_check_at' => now(), 'last_error' => null]);
            Container::updateOrCreate(
                ['node_id' => $node->id, 'name' => $containerName],
                [
                    'database_instance_id' => $database->id,
                    'image' => $this->imageFor($database->engine, $database->version),
                    'status' => 'running',
                    'state' => 'running',
                    'ports' => [['container' => self::ENGINES[$database->engine]['port'], 'host' => $database->public_exposed ? $database->public_port : null, 'protocol' => 'tcp']],
                    'last_seen_at' => now(),
                ],
            );
            $this->alerts->resolve('database_failed', $database);
            ActivityLogger::log('database.provisioned', "Database {$database->name} ({$database->engine} {$database->version}) is running", $database, ['engine' => $database->engine, 'version' => $database->version, 'credential_id' => $credential->id]);
        } catch (\Throwable $e) {
            $database->update(['status' => 'error', 'health_status' => 'unhealthy', 'last_error' => Str::limit($e->getMessage(), 1000)]);
            $this->alerts->raise('database_failed', 'critical', "Database provisioning failed: {$database->name}", Str::limit($e->getMessage(), 300), $database);
            ActivityLogger::log('database.failed', "Database {$database->name} failed to provision: ".Str::limit($e->getMessage(), 200), $database);
            throw $e;
        }
    }

    public function containerSpec(DatabaseInstance $database): array
    {
        $engine = $database->engine;
        $meta = self::ENGINES[$engine] ?? null;
        if (! $meta) {
            throw new OperationException('Unsupported database engine.');
        }
        $password = (string) $database->root_password;
        $env = ['TZ' => 'UTC'];
        $cmd = null;
        $health = null;
        $port = $meta['port'];

        switch ($engine) {
            case 'postgresql':
                $env += ['POSTGRES_USER' => 'postgres', 'POSTGRES_PASSWORD' => $password, 'POSTGRES_DB' => 'postgres', 'PGDATA' => '/var/lib/postgresql/data/pgdata'];
                $health = ['test' => ['CMD-SHELL', 'pg_isready -U postgres -d postgres'], 'intervalMs' => 5000, 'timeoutMs' => 5000, 'retries' => 12, 'startPeriodMs' => 10000];
                break;
            case 'mysql':
                $env += ['MYSQL_ROOT_PASSWORD' => $password];
                $health = ['test' => ['CMD-SHELL', 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysqladmin ping -h 127.0.0.1 -uroot --silent'], 'intervalMs' => 5000, 'timeoutMs' => 5000, 'retries' => 18, 'startPeriodMs' => 20000];
                break;
            case 'mariadb':
                $env += ['MARIADB_ROOT_PASSWORD' => $password];
                $health = ['test' => ['CMD-SHELL', 'MYSQL_PWD="$MARIADB_ROOT_PASSWORD" mariadb-admin ping -h 127.0.0.1 -uroot --silent || MYSQL_PWD="$MARIADB_ROOT_PASSWORD" mysqladmin ping -h 127.0.0.1 -uroot --silent'], 'intervalMs' => 5000, 'timeoutMs' => 5000, 'retries' => 18, 'startPeriodMs' => 30000];
                break;
            case 'redis':
                $cmd = ['redis-server', '--appendonly', 'yes', '--requirepass', $password];
                $env += ['REDIS_PASSWORD' => $password];
                // Use the env var so the password is not embedded in the healthcheck command.
                $health = ['test' => ['CMD-SHELL', 'REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli ping | grep -q PONG'], 'intervalMs' => 5000, 'timeoutMs' => 5000, 'retries' => 12, 'startPeriodMs' => 5000];
                break;
        }

        $ports = [['container' => $port, 'protocol' => 'tcp', 'host' => $database->public_exposed ? (int) $database->public_port : null]];

        return [
            'name' => $database->containerName(),
            'image' => $this->imageFor($engine, $database->version),
            'env' => $env,
            'labels' => [
                'cloud-panel.role' => 'database',
                'cloud-panel.database_id' => $database->id,
                'traefik.enable' => 'false',
            ],
            'cmd' => $cmd,
            'cpuLimit' => (float) $database->cpu_limit,
            'memoryLimitMb' => (int) $database->memory_limit_mb,
            'storageLimitMb' => (int) $database->storage_limit_mb,
            'ports' => $ports,
            'network' => $this->traefik->network(),
            'networkAliases' => [$database->containerName(), 'db-'.$database->id],
            'restartPolicy' => 'unless-stopped',
            'healthcheck' => $health,
            'volumes' => [['name' => $database->volumeName(), 'target' => $meta['volume']]],
        ];
    }

    protected function waitUntilHealthy(AgentClient $agent, string $containerName, int $timeoutSeconds = 180): void
    {
        $deadline = now()->addSeconds($timeoutSeconds);
        while (true) {
            try {
                $status = $agent->containerStatus($containerName, 10);
            } catch (AgentException $e) {
                throw new OperationException('Unable to inspect database container: '.$e->getMessage());
            }
            $health = $status['health'] ?? null;
            $state = $status['state'] ?? 'unknown';
            if ($health === 'healthy') {
                return;
            }
            if (in_array($state, ['exited', 'dead'], true)) {
                $logs = '';
                try {
                    $logs = Str::limit($agent->logs($containerName, 80, false), 1500);
                } catch (\Throwable) {
                }
                throw new OperationException("Database container exited during provisioning (exit code ".($status['exitCode'] ?? '?').'). '.$logs);
            }
            if (now()->greaterThan($deadline)) {
                $logs = '';
                try {
                    $logs = Str::limit($agent->logs($containerName, 80, false), 1500);
                } catch (\Throwable) {
                }
                throw new OperationException("Database did not become healthy within {$timeoutSeconds}s (state: {$state}, health: ".($health ?? 'none').'). '.$logs);
            }
            sleep(3);
        }
    }

    protected function bootstrapDefaultCredential(DatabaseInstance $database, AgentClient $agent): DatabaseCredential
    {
        $agent = AgentClient::for($database->node);
        $password = $this->generatePassword();
        $username = 'app';
        $databaseName = $this->databaseNameFor($database);
        $container = $database->containerName();

        if ($database->engine === 'redis') {
            $credential = $database->credentials()->create([
                'username' => null,
                'password' => $database->root_password,
                'database_name' => '0',
                'privileges' => 'admin',
                'is_default' => true,
            ]);
            $this->runRedisAclCheck($agent, $container, $database->root_password);

            return $credential;
        }

        if ($database->engine === 'postgresql') {
            $sql = $this->pgRoleSql($username, $password, $databaseName, 'admin', true);
            $this->execOrFail($agent, $container, ['psql', '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1'], $sql);
        } else {
            $sql = $this->mysqlUserSql($username, $password, $databaseName, 'admin', true);
            $this->execOrFail($agent, $container, ['mysql', '-uroot'], $sql, ['MYSQL_PWD' => (string) $database->root_password]);
        }

        return $database->credentials()->create([
            'username' => $username,
            'password' => $password,
            'database_name' => $databaseName,
            'privileges' => 'admin',
            'is_default' => true,
        ]);
    }

    protected function runRedisAclCheck(AgentClient $agent, string $container, string $password): void
    {
        $res = $agent->exec($container, ['redis-cli', 'ping'], ['REDISCLI_AUTH' => $password]);
        if (($res['exit_code'] ?? 1) !== 0 || ! str_contains((string) ($res['stdout'] ?? ''), 'PONG')) {
            throw new OperationException('Redis did not answer PING: '.trim((string) ($res['stderr'] ?? '')));
        }
    }

    protected function databaseNameFor(DatabaseInstance $database): string
    {
        $base = strtolower((string) preg_replace('/[^a-zA-Z0-9]+/', '_', $database->name));
        $base = trim($base, '_');
        if ($base === '' || ! preg_match('/^[a-z]/', $base)) {
            $base = 'app_'.$base;
        }

        return substr($base, 0, 48);
    }

    public function addCredential(DatabaseInstance $database, array $data): DatabaseCredential
    {
        if ($database->status !== 'running') {
            throw new OperationException('Start the database before creating users.');
        }
        $username = strtolower(trim((string) ($data['username'] ?? '')));
        if (! preg_match('/^[a-z][a-z0-9_]{1,31}$/', $username)) {
            throw new OperationException('Username must start with a lowercase letter and contain only lowercase letters, digits and underscores.');
        }
        $password = isset($data['password']) && $data['password'] !== '' ? (string) $data['password'] : $this->generatePassword();
        if (! preg_match('/^[A-Za-z0-9_@#%^+=.-]{12,128}$/', $password)) {
            throw new OperationException('Password must be 12-128 characters using letters, digits and _ @ # % ^ + = . - only.');
        }
        $privileges = (string) ($data['privileges'] ?? 'readwrite');
        if (! in_array($privileges, ['readonly', 'readwrite', 'admin'], true)) {
            throw new OperationException('Privileges must be readonly, readwrite or admin.');
        }
        $default = $database->credentials()->where('is_default', true)->first();
        $databaseName = strtolower(trim((string) ($data['database_name'] ?? $default?->database_name ?? 'app')));
        if (! preg_match('/^[a-z][a-z0-9_]{1,47}$/', $databaseName)) {
            throw new OperationException('Database name must start with a lowercase letter and contain only lowercase letters, digits and underscores.');
        }
        if ($database->credentials()->where('username', $username)->exists()) {
            throw new OperationException("A credential named [{$username}] already exists for this database.");
        }

        $agent = AgentClient::for($database->node);
        $container = $database->containerName();

        if ($database->engine === 'redis') {
            $this->execOrFail($agent, $container, ['redis-cli', 'ACL', 'SETUSER', $username, 'on', '>'.$password, '~*', ...$this->redisAclRules($privileges)], ['REDISCLI_AUTH' => (string) $database->root_password]);
            $databaseName = '0';
        } elseif ($database->engine === 'postgresql') {
            $this->execOrFail($agent, $container, ['psql', '-U', 'postgres', '-d', $databaseName, '-v', 'ON_ERROR_STOP=1'], $this->pgRoleSql($username, $password, $databaseName, $privileges, false));
        } else {
            $this->execOrFail($agent, $container, ['mysql', '-uroot'], $this->mysqlUserSql($username, $password, $databaseName, $privileges, false), ['MYSQL_PWD' => (string) $database->root_password]);
        }

        $credential = $database->credentials()->create([
            'username' => $username,
            'password' => $password,
            'database_name' => $databaseName,
            'privileges' => $privileges,
            'is_default' => false,
        ]);
        ActivityLogger::log('database.credential_created', "User {$username} created on database {$database->name}", $database, ['username' => $username, 'privileges' => $privileges]);

        return $credential;
    }

    public function deleteCredential(DatabaseInstance $database, DatabaseCredential $credential): void
    {
        if ($credential->database_instance_id !== $database->id) {
            throw new OperationException('Credential does not belong to this database.');
        }
        if ($credential->is_default) {
            throw new OperationException('The default application credential cannot be deleted.');
        }
        if ($database->status === 'running') {
            $agent = AgentClient::for($database->node);
            $container = $database->containerName();
            $username = (string) $credential->username;
            if ($database->engine === 'redis') {
                $this->execOrFail($agent, $container, ['redis-cli', 'ACL', 'DELUSER', $username], ['REDISCLI_AUTH' => (string) $database->root_password]);
            } elseif ($database->engine === 'postgresql') {
                $sql = 'DROP OWNED BY "'.$this->pgIdentifier($username).'"; DROP ROLE IF EXISTS "'.$this->pgIdentifier($username).'";';
                $this->execOrFail($agent, $container, ['psql', '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1'], $sql);
            } else {
                $sql = "DROP USER IF EXISTS '".$this->mysqlIdentifier($username)."'@'%'; FLUSH PRIVILEGES;";
                $this->execOrFail($agent, $container, ['mysql', '-uroot'], $sql, ['MYSQL_PWD' => (string) $database->root_password]);
            }
        }
        ActivityLogger::log('database.credential_deleted', "User {$credential->username} removed from database {$database->name}", $database, ['username' => $credential->username]);
        $credential->delete();
    }

    protected function pgIdentifier(string $identifier): string
    {
        if (! preg_match('/^[a-zA-Z_][a-zA-Z0-9_]*$/', $identifier)) {
            throw new OperationException('Invalid SQL identifier.');
        }

        return $identifier;
    }

    protected function pgLiteral(string $value): string
    {
        return "'".str_replace("'", "''", $value)."'";
    }

    protected function pgRoleSql(string $username, string $password, string $databaseName, string $privileges, bool $createDatabase): string
    {
        $user = $this->pgIdentifier($username);
        $db = $this->pgIdentifier($databaseName);
        $pwd = $this->pgLiteral($password);
        $sql = "DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '{$user}') THEN CREATE ROLE \"{$user}\" LOGIN PASSWORD {$pwd}; ELSE ALTER ROLE \"{$user}\" WITH LOGIN PASSWORD {$pwd}; END IF; END \$\$;\n";
        if ($createDatabase) {
            $sql .= "SELECT 'CREATE DATABASE \"{$db}\" OWNER \"{$user}\"' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = '{$db}')\\gexec\n";
            $sql .= "ALTER DATABASE \"{$db}\" OWNER TO \"{$user}\";\n";
        }
        $sql .= "GRANT CONNECT ON DATABASE \"{$db}\" TO \"{$user}\";\n";
        if ($privileges === 'admin') {
            $sql .= "GRANT ALL PRIVILEGES ON DATABASE \"{$db}\" TO \"{$user}\";\n";
            $sql .= "GRANT ALL ON SCHEMA public TO \"{$user}\";\n";
        } else {
            $sql .= "GRANT USAGE ON SCHEMA public TO \"{$user}\";\n";
            if ($privileges === 'readwrite') {
                $sql .= "GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO \"{$user}\";\n";
                $sql .= "GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO \"{$user}\";\n";
                $sql .= "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO \"{$user}\";\n";
                $sql .= "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO \"{$user}\";\n";
            } else {
                $sql .= "GRANT SELECT ON ALL TABLES IN SCHEMA public TO \"{$user}\";\n";
                $sql .= "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO \"{$user}\";\n";
            }
        }

        return $sql;
    }

    protected function mysqlIdentifier(string $identifier): string
    {
        if (! preg_match('/^[a-zA-Z_][a-zA-Z0-9_]*$/', $identifier)) {
            throw new OperationException('Invalid SQL identifier.');
        }

        return $identifier;
    }

    protected function mysqlUserSql(string $username, string $password, string $databaseName, string $privileges, bool $createDatabase): string
    {
        $user = $this->mysqlIdentifier($username);
        $db = $this->mysqlIdentifier($databaseName);
        $pwd = str_replace("'", "''", $password);
        $grants = match ($privileges) {
            'admin' => 'ALL PRIVILEGES ON `'.$db.'`.* TO \''.$user.'\'@\'%\' WITH GRANT OPTION',
            'readwrite' => 'SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, DROP, REFERENCES, CREATE TEMPORARY TABLES, LOCK TABLES, EXECUTE, SHOW VIEW ON `'.$db.'`.* TO \''.$user.'\'@\'%\'',
            default => 'SELECT, SHOW VIEW ON `'.$db.'`.* TO \''.$user.'\'@\'%\'',
        };
        $sql = '';
        if ($createDatabase) {
            $sql .= "CREATE DATABASE IF NOT EXISTS `{$db}` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;\n";
        }
        $sql .= "CREATE USER IF NOT EXISTS '{$user}'@'%' IDENTIFIED BY '{$pwd}';\n";
        $sql .= "ALTER USER '{$user}'@'%' IDENTIFIED BY '{$pwd}';\n";
        $sql .= "GRANT {$grants};\n";
        $sql .= "FLUSH PRIVILEGES;\n";

        return $sql;
    }

    /** @return list<string> */
    protected function redisAclRules(string $privileges): array
    {
        return match ($privileges) {
            'admin' => ['+@all'],
            'readwrite' => ['+@read', '+@write', '+@keyspace', '+@transaction', '-@dangerous', '-flushall', '-flushdb', '-config', '-shutdown'],
            default => ['+@read', '-@dangerous'],
        };
    }

    protected function execOrFail(AgentClient $agent, string $container, array $cmd, string $input, array $env = []): array
    {
        try {
            $result = $agent->exec($container, $cmd, $env, $input, 120000, 150);
        } catch (AgentException $e) {
            throw new OperationException('Database command failed: '.$e->getMessage());
        }
        if (($result['exit_code'] ?? 1) !== 0) {
            throw new OperationException('Database command failed: '.trim((string) ($result['stderr'] ?: $result['stdout'] ?: 'unknown error')));
        }

        return $result;
    }

    public function containerAction(DatabaseInstance $database, string $action): DatabaseInstance
    {
        $node = $database->node;
        if (! $node || ! $node->isHealthy()) {
            throw new OperationException('The database node is not available.');
        }
        $agent = AgentClient::for($node);
        $name = $database->containerName();
        if ($action === 'start') {
            $agent->containerAction($name, 'start');
            $database->update(['status' => 'running', 'health_status' => 'healthy', 'last_health_check_at' => now()]);
        } elseif ($action === 'stop') {
            $agent->containerAction($name, 'stop', 60);
            $database->update(['status' => 'stopped', 'health_status' => 'unknown']);
        } elseif ($action === 'restart') {
            $agent->containerAction($name, 'restart', 90);
            $database->update(['status' => 'running', 'health_status' => 'healthy', 'last_health_check_at' => now()]);
        } else {
            throw new OperationException('Unsupported database action.');
        }
        ActivityLogger::log('database.'.$action, "Database {$database->name} {$action}ed", $database);

        return $database->fresh();
    }

    public function destroy(DatabaseInstance $database, bool $removeVolume = true): void
    {
        $node = $database->node;
        if ($node) {
            $agent = AgentClient::for($node);
            try {
                $agent->removeContainer($database->containerName(), true);
            } catch (AgentException $e) {
                if ($e->status !== 404) {
                    throw $e;
                }
            }
            if ($removeVolume) {
                try {
                    $agent->removeVolume($database->volumeName());
                } catch (AgentException $e) {
                    Log::warning('Database volume removal failed', ['database' => $database->id, 'error' => $e->getMessage()]);
                    throw new OperationException('Container removed, but the data volume could not be deleted: '.$e->getMessage());
                }
            }
            Container::where('node_id', $node->id)->where('name', $database->containerName())->delete();
        }
        ActivityLogger::log('database.deleted', "Database {$database->name} deleted", $database, ['engine' => $database->engine, 'volume_removed' => $removeVolume]);
        $database->delete();
    }

    /** Poll live status of a database container and record metrics. */
    public function refreshHealth(DatabaseInstance $database): void
    {
        $node = $database->node;
        if (! $node || ! $node->isHealthy()) {
            if ($database->status !== 'error') {
                $database->update(['health_status' => 'unhealthy']);
            }

            return;
        }
        $agent = AgentClient::for($node);
        try {
            $status = $agent->containerStatus($database->containerName());
            $health = $status['health'] ?? null;
            $running = (bool) ($status['running'] ?? false);
            $statusValue = $running ? 'running' : 'stopped';
            $healthValue = $running ? ($health === 'unhealthy' ? 'unhealthy' : ($health === null || $health === 'healthy' ? 'healthy' : 'unknown')) : 'unknown';
            $database->update(['status' => $statusValue, 'health_status' => $healthValue, 'last_health_check_at' => now()]);
            if ($healthValue === 'unhealthy') {
                $this->alerts->raise('database_unhealthy', 'critical', "Database unhealthy: {$database->name}", "Container health check is failing for {$database->name}.", $database);
            } else {
                $this->alerts->resolve('database_unhealthy', $database);
            }
            if ($running) {
                $stats = $agent->stats($database->containerName());
                \App\Models\MonitoringMetric::insert([
                    ['database_instance_id' => $database->id, 'metric' => 'cpu_percent', 'value' => (float) ($stats['cpu_percent'] ?? 0), 'unit' => '%', 'recorded_at' => now()],
                    ['database_instance_id' => $database->id, 'metric' => 'memory_used_mb', 'value' => (float) ($stats['memory_usage_mb'] ?? 0), 'unit' => 'MB', 'recorded_at' => now()],
                ]);
            }
        } catch (AgentException $e) {
            $database->update(['health_status' => 'unknown', 'last_health_check_at' => now()]);
        }
    }
}
