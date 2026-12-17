<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Concerns\HasUuids;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;
use Illuminate\Database\Eloquent\Relations\BelongsToMany;
use Illuminate\Database\Eloquent\Relations\HasMany;

class Project extends Model
{
    use HasUuids;

    protected $fillable = [
        'name', 'slug', 'description', 'type', 'runtime', 'runtime_version', 'deployment_method',
        'repo_url', 'repo_branch', 'image', 'source_token', 'registry_password', 'source_archive_path', 'build_config', 'start_command',
        'working_directory', 'port', 'host_port', 'expose_host_port', 'health_path', 'health_check_grace_seconds', 'cpu_limit',
        'memory_limit_mb', 'storage_limit_mb', 'status', 'desired_state', 'node_id', 'active_deployment_id',
        'compose_service', 'compose_directory', 'auto_deploy', 'auto_domain', 'webhook_secret', 'deploy_hook_token', 'backup_schedule',
        'backup_retention_days', 'detected_meta', 'addons',
        'sftp_username', 'sftp_password', 'sftp_port', 'sftp_container_name',
    ];

    protected $attributes = [
        'expose_host_port' => true,
        'auto_domain' => true,
    ];

    protected $hidden = ['source_token', 'webhook_secret', 'deploy_hook_token', 'registry_password', 'compose_directory', 'sftp_password'];

    protected function casts(): array
    {
        return [
            'source_token' => 'encrypted',
            'registry_password' => 'encrypted',
            'webhook_secret' => 'encrypted',
            'sftp_password' => 'encrypted',
            'build_config' => 'array',
            'detected_meta' => 'array',
            'addons' => 'array',
            'cpu_limit' => 'float',
            'port' => 'integer',
            'host_port' => 'integer',
            'expose_host_port' => 'boolean',
            'sftp_port' => 'integer',
            'health_check_grace_seconds' => 'integer',
            'memory_limit_mb' => 'integer',
            'storage_limit_mb' => 'integer',
            'auto_deploy' => 'boolean',
            'auto_domain' => 'boolean',
        ];
    }

    public function node(): BelongsTo
    {
        return $this->belongsTo(Node::class);
    }

    public function activeDeployment(): BelongsTo
    {
        return $this->belongsTo(ProjectDeployment::class, 'active_deployment_id');
    }

    public function deployments(): HasMany
    {
        return $this->hasMany(ProjectDeployment::class)->orderByDesc('number');
    }

    public function latestDeployment(): \Illuminate\Database\Eloquent\Relations\HasOne
    {
        return $this->hasOne(ProjectDeployment::class)->latestOfMany('number');
    }

    public function environmentVariables(): HasMany
    {
        return $this->hasMany(EnvironmentVariable::class);
    }

    public function domains(): HasMany
    {
        return $this->hasMany(Domain::class);
    }

    public function backups(): HasMany
    {
        return $this->hasMany(Backup::class);
    }

    public function containers(): HasMany
    {
        return $this->hasMany(Container::class);
    }

    public function jobs(): HasMany
    {
        return $this->hasMany(DeploymentJob::class);
    }

    public function databases(): BelongsToMany
    {
        return $this->belongsToMany(DatabaseInstance::class, 'project_database_connections')
            ->using(ProjectDatabaseConnection::class)
            ->withPivot(['id', 'database_credential_id', 'env_prefix'])
            ->withTimestamps();
    }

    public function envGroups(): BelongsToMany
    {
        return $this->belongsToMany(EnvGroup::class, 'env_group_project')->withTimestamps();
    }

    public function toArray(): array
    {
        $array = parent::toArray();
        $array['has_deploy_hook'] = ! empty($this->deploy_hook_token);
        // Always serialise these maps as JSON objects (never empty arrays) for the TypeScript clients.
        if (array_key_exists('build_config', $array) && ($array['build_config'] === [] || $array['build_config'] === null)) {
            $array['build_config'] = new \stdClass();
        }
        if (! array_key_exists('addons', $array) || ! is_array($array['addons'])) {
            $array['addons'] = [];
        }

        return $array;
    }

    /** @return list<string> Normalized add-on ids selected for this project. */
    public function addonIds(): array
    {
        $addons = $this->addons;
        if (! is_array($addons)) {
            $addons = [];
        }

        return \App\Services\AddonService::normalize($addons);
    }

    public function volumeName(): string
    {
        return 'cp-proj-'.$this->slug;
    }

    public function containerNameFor(string $deploymentId): string
    {
        return 'cp-'.$this->slug.'-'.substr(str_replace('-', '', $deploymentId), 0, 10);
    }

    public function envMap(bool $includeBuildTime = true): array
    {
        return $this->environmentVariables
            ->when(! $includeBuildTime, fn ($c) => $c->where('build_time', false))
            ->mapWithKeys(fn (EnvironmentVariable $v) => [$v->key => $v->value])
            ->all();
    }
}
