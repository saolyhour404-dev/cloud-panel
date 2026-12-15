<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        Schema::create('infrastructure_providers', function (Blueprint $table) {
            $table->uuid('id')->primary();
            $table->string('name');
            $table->string('driver'); // hetzner, digitalocean, generic-ssh, ...
            $table->text('credentials')->nullable(); // encrypted JSON
            $table->json('config')->nullable();
            $table->string('status', 24)->default('inactive');
            $table->timestamps();
        });

        Schema::create('nodes', function (Blueprint $table) {
            $table->uuid('id')->primary();
            $table->string('name')->unique();
            $table->string('hostname')->nullable();
            $table->string('agent_url');
            $table->text('agent_token'); // encrypted
            $table->string('status', 24)->default('pending')->index();
            $table->json('roles')->nullable();
            $table->json('labels')->nullable();
            $table->string('location')->nullable();
            $table->unsignedInteger('cpu_cores')->nullable();
            $table->unsignedBigInteger('memory_total_mb')->nullable();
            $table->unsignedBigInteger('disk_total_mb')->nullable();
            $table->json('metrics')->nullable();
            $table->boolean('is_local')->default(false);
            $table->boolean('maintenance_mode')->default(false);
            $table->timestamp('last_heartbeat_at')->nullable();
            $table->string('agent_version')->nullable();
            $table->foreignUuid('infrastructure_provider_id')->nullable()->constrained('infrastructure_providers')->nullOnDelete();
            $table->timestamps();
        });

        Schema::create('node_agents', function (Blueprint $table) {
            $table->uuid('id')->primary();
            $table->foreignUuid('node_id')->constrained('nodes')->cascadeOnDelete();
            $table->string('name');
            $table->string('token_hash', 64)->unique();
            $table->string('version')->nullable();
            $table->timestamp('last_seen_at')->nullable();
            $table->timestamp('revoked_at')->nullable();
            $table->json('metadata')->nullable();
            $table->timestamps();
        });

        Schema::create('ssh_credentials', function (Blueprint $table) {
            $table->uuid('id')->primary();
            $table->foreignUuid('node_id')->nullable()->constrained('nodes')->cascadeOnDelete();
            $table->string('name');
            $table->string('username')->default('root');
            $table->unsignedInteger('port')->default(22);
            $table->string('host')->nullable();
            $table->text('private_key'); // encrypted
            $table->string('public_key_fingerprint')->nullable();
            $table->timestamps();
        });

        Schema::create('cloudflare_accounts', function (Blueprint $table) {
            $table->uuid('id')->primary();
            $table->string('name');
            $table->string('account_email')->nullable();
            $table->text('api_token'); // encrypted
            $table->string('token_last_four', 8)->nullable();
            $table->string('status', 24)->default('unverified');
            $table->timestamp('last_verified_at')->nullable();
            $table->string('last_error')->nullable();
            $table->timestamps();
        });

        Schema::create('runtime_templates', function (Blueprint $table) {
            $table->id();
            $table->string('slug')->unique();
            $table->string('name');
            $table->string('category', 24)->default('application');
            $table->text('description')->nullable();
            $table->string('icon')->nullable();
            $table->longText('dockerfile')->nullable();
            $table->string('build_command')->nullable();
            $table->string('start_command')->nullable();
            $table->unsignedInteger('default_port')->default(3000);
            $table->string('health_path')->nullable();
            $table->json('version_options')->nullable();
            $table->string('default_version')->nullable();
            $table->json('config')->nullable();
            $table->boolean('is_builtin')->default(false);
            $table->timestamps();
        });

        Schema::create('game_templates', function (Blueprint $table) {
            $table->id();
            $table->string('slug')->unique();
            $table->string('name');
            $table->string('game');
            $table->text('description')->nullable();
            $table->string('icon')->nullable();
            $table->json('docker_images')->nullable();
            $table->string('default_image');
            $table->unsignedInteger('default_port');
            $table->json('additional_ports')->nullable();
            $table->string('protocol', 8)->default('tcp');
            $table->text('startup_command')->nullable();
            $table->string('stop_command')->nullable();
            $table->string('working_dir')->nullable();
            $table->json('variables')->nullable();
            $table->boolean('is_builtin')->default(false);
            $table->boolean('supports_players')->default(false);
            $table->boolean('supports_rcon')->default(false);
            $table->string('default_version')->nullable();
            $table->json('version_options')->nullable();
            $table->timestamps();
        });

        Schema::create('projects', function (Blueprint $table) {
            $table->uuid('id')->primary();
            $table->string('name');
            $table->string('slug')->unique();
            $table->text('description')->nullable();
            $table->string('type', 24)->default('application');
            $table->string('runtime', 48)->default('auto');
            $table->string('runtime_version', 32)->nullable();
            $table->string('deployment_method', 32)->default('git');
            $table->text('repo_url')->nullable();
            $table->string('repo_branch')->default('main');
            $table->string('image')->nullable();
            $table->text('source_token')->nullable(); // encrypted
            $table->text('registry_password')->nullable(); // encrypted
            $table->string('source_archive_path')->nullable();
            $table->json('build_config')->nullable();
            $table->text('start_command')->nullable();
            $table->string('working_directory')->nullable();
            $table->unsignedInteger('port')->default(3000);
            $table->string('health_path')->nullable();
            $table->unsignedInteger('health_check_grace_seconds')->default(60);
            $table->decimal('cpu_limit', 6, 2)->default(1);
            $table->unsignedInteger('memory_limit_mb')->default(512);
            $table->unsignedInteger('storage_limit_mb')->default(1024);
            $table->string('status', 24)->default('draft')->index();
            $table->string('desired_state', 16)->default('running');
            $table->foreignUuid('node_id')->nullable()->constrained('nodes')->nullOnDelete();
            $table->uuid('active_deployment_id')->nullable();
            $table->string('compose_service')->nullable();
            $table->string('compose_directory')->nullable();
            $table->boolean('auto_deploy')->default(false);
            $table->text('webhook_secret')->nullable(); // encrypted
            $table->string('backup_schedule', 24)->nullable();
            $table->unsignedInteger('backup_retention_days')->nullable();
            $table->json('detected_meta')->nullable();
            $table->timestamps();
        });

        Schema::create('environment_variables', function (Blueprint $table) {
            $table->uuid('id')->primary();
            $table->foreignUuid('project_id')->constrained('projects')->cascadeOnDelete();
            $table->string('key', 128);
            $table->text('value'); // encrypted
            $table->boolean('is_secret')->default(false);
            $table->boolean('build_time')->default(false);
            $table->timestamps();
            $table->unique(['project_id', 'key']);
        });

        Schema::create('project_deployments', function (Blueprint $table) {
            $table->uuid('id')->primary();
            $table->foreignUuid('project_id')->constrained('projects')->cascadeOnDelete();
            $table->unsignedInteger('number');
            $table->string('status', 24)->default('queued')->index();
            $table->string('step', 64)->nullable();
            $table->unsignedTinyInteger('progress')->default(0);
            $table->string('commit_sha', 64)->nullable();
            $table->string('commit_message')->nullable();
            $table->string('image_tag')->nullable();
            $table->string('container_name')->nullable();
            $table->longText('build_logs')->nullable();
            $table->text('error_message')->nullable();
            $table->uuid('rollback_of_id')->nullable();
            $table->string('triggered_by')->nullable();
            $table->json('meta')->nullable();
            $table->timestamp('started_at')->nullable();
            $table->timestamp('finished_at')->nullable();
            $table->timestamps();
            $table->unique(['project_id', 'number']);
        });

        Schema::table('projects', function (Blueprint $table) {
            $table->foreign('active_deployment_id')->references('id')->on('project_deployments')->nullOnDelete();
        });

        Schema::create('deployment_jobs', function (Blueprint $table) {
            $table->uuid('id')->primary();
            $table->foreignUuid('project_id')->nullable()->constrained('projects')->cascadeOnDelete();
            $table->foreignUuid('project_deployment_id')->nullable()->constrained('project_deployments')->cascadeOnDelete();
            $table->string('type', 48); // deploy, rollback, start, stop, restart, rebuild, backup, restore
            $table->string('status', 24)->default('queued')->index();
            $table->json('payload')->nullable();
            $table->text('error_message')->nullable();
            $table->unsignedInteger('attempts')->default(0);
            $table->timestamp('started_at')->nullable();
            $table->timestamp('finished_at')->nullable();
            $table->timestamps();
        });

        Schema::create('database_instances', function (Blueprint $table) {
            $table->uuid('id')->primary();
            $table->string('name')->unique();
            $table->string('engine', 24);
            $table->string('version', 32);
            $table->foreignUuid('node_id')->constrained('nodes')->restrictOnDelete();
            $table->string('status', 24)->default('provisioning')->index();
            $table->string('container_name')->nullable();
            $table->string('volume_name')->nullable();
            $table->string('internal_host')->nullable();
            $table->unsignedInteger('internal_port');
            $table->boolean('public_exposed')->default(false);
            $table->unsignedInteger('public_port')->nullable();
            $table->decimal('cpu_limit', 6, 2)->default(1);
            $table->unsignedInteger('memory_limit_mb')->default(512);
            $table->unsignedInteger('storage_limit_mb')->default(5120);
            $table->string('health_status', 24)->default('unknown');
            $table->text('root_password'); // encrypted
            $table->string('backup_schedule')->nullable();
            $table->unsignedInteger('backup_retention_days')->default(14);
            $table->timestamp('last_backup_at')->nullable();
            $table->timestamp('last_health_check_at')->nullable();
            $table->text('last_error')->nullable();
            $table->timestamps();
        });

        Schema::create('database_credentials', function (Blueprint $table) {
            $table->uuid('id')->primary();
            $table->foreignUuid('database_instance_id')->constrained('database_instances')->cascadeOnDelete();
            $table->string('username')->nullable();
            $table->text('password'); // encrypted
            $table->string('database_name')->nullable();
            $table->string('privileges')->nullable();
            $table->boolean('is_default')->default(false);
            $table->timestamps();
        });

        Schema::create('project_database_connections', function (Blueprint $table) {
            $table->uuid('id')->primary();
            $table->foreignUuid('project_id')->constrained('projects')->cascadeOnDelete();
            $table->foreignUuid('database_instance_id')->constrained('database_instances')->cascadeOnDelete();
            $table->foreignUuid('database_credential_id')->nullable()->constrained('database_credentials')->nullOnDelete();
            $table->string('env_prefix', 32)->default('DB');
            $table->timestamps();
            $table->unique(['project_id', 'database_instance_id'], 'project_database_unique');
        });

        Schema::create('game_servers', function (Blueprint $table) {
            $table->uuid('id')->primary();
            $table->string('name');
            $table->foreignUuid('node_id')->constrained('nodes')->restrictOnDelete();
            $table->foreignId('game_template_id')->constrained('game_templates')->restrictOnDelete();
            $table->foreignUuid('project_id')->nullable()->constrained('projects')->nullOnDelete();
            $table->string('container_name')->nullable();
            $table->string('volume_name')->nullable();
            $table->string('image')->nullable();
            $table->string('version', 64)->nullable();
            $table->string('status', 24)->default('installing')->index();
            $table->string('install_status', 24)->default('pending');
            $table->decimal('cpu_limit', 6, 2)->default(2);
            $table->unsignedInteger('memory_limit_mb')->default(2048);
            $table->unsignedInteger('disk_limit_mb')->default(10240);
            $table->unsignedInteger('port');
            $table->json('additional_ports')->nullable();
            $table->unsignedInteger('host_port')->nullable();
            $table->text('startup_command')->nullable();
            $table->string('working_dir')->nullable();
            $table->json('environment')->nullable(); // encrypted cast
            $table->json('variables')->nullable();
            $table->unsignedInteger('player_count')->nullable();
            $table->unsignedInteger('max_players')->nullable();
            $table->string('sftp_username')->nullable();
            $table->text('sftp_password')->nullable(); // encrypted
            $table->unsignedInteger('sftp_port')->nullable();
            $table->string('sftp_container_name')->nullable();
            $table->string('backup_schedule', 24)->nullable();
            $table->unsignedInteger('backup_retention_days')->nullable();
            $table->timestamp('last_status_at')->nullable();
            $table->text('last_error')->nullable();
            $table->timestamps();
        });

        Schema::create('containers', function (Blueprint $table) {
            $table->uuid('id')->primary();
            $table->foreignUuid('node_id')->nullable()->constrained('nodes')->nullOnDelete();
            $table->foreignUuid('project_id')->nullable()->constrained('projects')->nullOnDelete();
            $table->foreignUuid('game_server_id')->nullable()->constrained('game_servers')->nullOnDelete();
            $table->foreignUuid('database_instance_id')->nullable()->constrained('database_instances')->nullOnDelete();
            $table->string('name');
            $table->string('docker_id')->nullable();
            $table->string('image')->nullable();
            $table->string('status', 24)->default('unknown');
            $table->string('state')->nullable();
            $table->json('ports')->nullable();
            $table->json('stats')->nullable();
            $table->timestamp('last_seen_at')->nullable();
            $table->timestamps();
            $table->unique(['node_id', 'name']);
        });

        Schema::create('domains', function (Blueprint $table) {
            $table->uuid('id')->primary();
            $table->foreignUuid('project_id')->constrained('projects')->cascadeOnDelete();
            $table->string('host')->unique();
            $table->string('type', 24)->default('custom');
            $table->unsignedInteger('target_port');
            $table->string('protocol', 8)->default('http');
            $table->string('redirect_to')->nullable();
            $table->boolean('redirect_https')->default(true);
            $table->boolean('ssl_enabled')->default(true);
            $table->string('path_prefix')->nullable();
            $table->json('custom_headers')->nullable();
            $table->boolean('websocket')->default(true);
            $table->string('health_path')->nullable();
            $table->string('verification_token', 64)->nullable();
            $table->timestamp('verified_at')->nullable();
            $table->string('status', 24)->default('pending')->index();
            $table->string('dns_mode', 16)->default('manual');
            $table->foreignUuid('cloudflare_account_id')->nullable()->constrained('cloudflare_accounts')->nullOnDelete();
            $table->string('cloudflare_zone_id')->nullable();
            $table->string('cloudflare_zone_name')->nullable();
            $table->boolean('proxied')->default(false);
            $table->string('router_name')->nullable();
            $table->string('dns_target')->nullable();
            $table->text('error_message')->nullable();
            $table->timestamp('last_checked_at')->nullable();
            $table->timestamps();
        });

        Schema::create('dns_records', function (Blueprint $table) {
            $table->uuid('id')->primary();
            $table->foreignUuid('domain_id')->nullable()->constrained('domains')->cascadeOnDelete();
            $table->foreignUuid('cloudflare_account_id')->nullable()->constrained('cloudflare_accounts')->nullOnDelete();
            $table->string('zone_id');
            $table->string('cloudflare_record_id')->nullable();
            $table->string('type', 8);
            $table->string('name');
            $table->text('content');
            $table->unsignedInteger('ttl')->default(1);
            $table->boolean('proxied')->default(false);
            $table->string('status', 24)->default('pending');
            $table->timestamp('synced_at')->nullable();
            $table->text('last_error')->nullable();
            $table->timestamps();
        });

        Schema::create('ssl_certificates', function (Blueprint $table) {
            $table->uuid('id')->primary();
            $table->foreignUuid('domain_id')->nullable()->constrained('domains')->cascadeOnDelete();
            $table->foreignUuid('project_id')->nullable()->constrained('projects')->cascadeOnDelete();
            $table->string('primary_domain');
            $table->json('domains')->nullable();
            $table->string('issuer')->nullable();
            $table->string('status', 24)->default('pending')->index();
            $table->timestamp('issued_at')->nullable();
            $table->timestamp('expires_at')->nullable();
            $table->string('renewal_status', 24)->default('idle');
            $table->timestamp('last_checked_at')->nullable();
            $table->text('error_message')->nullable();
            $table->timestamps();
        });

        Schema::create('backups', function (Blueprint $table) {
            $table->uuid('id')->primary();
            $table->string('name');
            $table->string('type', 24); // project, database, game_server, volume
            $table->string('status', 24)->default('pending')->index();
            // Backups outlive the workloads they protect; records are kept when a workload is deleted.
            $table->foreignUuid('project_id')->nullable()->constrained('projects')->nullOnDelete();
            $table->foreignUuid('database_instance_id')->nullable()->constrained('database_instances')->nullOnDelete();
            $table->foreignUuid('game_server_id')->nullable()->constrained('game_servers')->nullOnDelete();
            $table->string('volume_name')->nullable();
            $table->string('filename')->nullable();
            $table->string('disk', 32)->default('backups');
            $table->unsignedBigInteger('size_bytes')->nullable();
            $table->string('checksum', 64)->nullable();
            $table->timestamp('verified_at')->nullable();
            $table->timestamp('restored_at')->nullable();
            $table->text('error_message')->nullable();
            $table->text('notes')->nullable();
            $table->string('triggered_by', 32)->default('manual');
            $table->json('meta')->nullable();
            $table->timestamp('completed_at')->nullable();
            $table->timestamps();
        });

        Schema::create('monitoring_metrics', function (Blueprint $table) {
            $table->id();
            $table->foreignUuid('node_id')->nullable()->constrained('nodes')->cascadeOnDelete();
            $table->foreignUuid('project_id')->nullable()->constrained('projects')->cascadeOnDelete();
            $table->foreignUuid('game_server_id')->nullable()->constrained('game_servers')->cascadeOnDelete();
            $table->foreignUuid('database_instance_id')->nullable()->constrained('database_instances')->cascadeOnDelete();
            $table->string('metric', 48);
            $table->double('value');
            $table->string('unit', 24)->nullable();
            $table->json('labels')->nullable();
            $table->timestamp('recorded_at')->index();
            $table->index(['metric', 'recorded_at']);
            $table->index(['node_id', 'metric', 'recorded_at']);
        });

        Schema::create('alerts', function (Blueprint $table) {
            $table->uuid('id')->primary();
            $table->string('type', 48);
            $table->string('severity', 16)->default('warning');
            $table->string('title');
            $table->text('message');
            $table->string('status', 16)->default('open')->index();
            $table->nullableUuidMorphs('alertable');
            $table->json('metadata')->nullable();
            $table->timestamp('triggered_at')->useCurrent();
            $table->timestamp('resolved_at')->nullable();
            $table->timestamps();
            $table->index(['type', 'alertable_type', 'alertable_id', 'status'], 'alerts_dedupe_index');
        });

        Schema::create('activity_logs', function (Blueprint $table) {
            $table->id();
            $table->foreignId('user_id')->nullable()->constrained('users')->nullOnDelete();
            $table->string('action', 96)->index();
            $table->text('description');
            $table->nullableUuidMorphs('subject');
            $table->string('ip_address', 45)->nullable();
            $table->text('user_agent')->nullable();
            $table->json('properties')->nullable();
            $table->timestamp('created_at')->useCurrent()->index();
        });

        Schema::create('terminal_sessions', function (Blueprint $table) {
            $table->uuid('id')->primary();
            $table->foreignId('user_id')->nullable()->constrained('users')->nullOnDelete();
            $table->foreignUuid('project_id')->nullable()->constrained('projects')->nullOnDelete();
            $table->foreignUuid('game_server_id')->nullable()->constrained('game_servers')->nullOnDelete();
            $table->foreignUuid('node_id')->nullable()->constrained('nodes')->nullOnDelete();
            $table->string('container_name');
            $table->string('mode', 16)->default('shell');
            $table->string('status', 16)->default('pending');
            $table->string('ticket_hash', 64)->nullable()->unique();
            $table->timestamp('ticket_expires_at')->nullable();
            $table->timestamp('started_at')->nullable();
            $table->timestamp('ended_at')->nullable();
            $table->string('end_reason')->nullable();
            $table->string('ip_address', 45)->nullable();
            $table->json('metadata')->nullable();
            $table->timestamps();
        });

        Schema::create('settings', function (Blueprint $table) {
            $table->string('key')->primary();
            $table->text('value')->nullable();
            $table->boolean('encrypted')->default(false);
            $table->timestamps();
        });
    }

    public function down(): void
    {
        Schema::disableForeignKeyConstraints();
        foreach ([
            'settings', 'terminal_sessions', 'activity_logs', 'alerts', 'monitoring_metrics', 'backups',
            'ssl_certificates', 'dns_records', 'domains', 'containers', 'game_servers',
            'project_database_connections', 'database_credentials', 'database_instances', 'deployment_jobs',
        ] as $table) {
            Schema::dropIfExists($table);
        }
        Schema::table('projects', function (Blueprint $table) {
            $table->dropForeign(['active_deployment_id']);
        });
        foreach ([
            'project_deployments', 'environment_variables', 'projects', 'game_templates', 'runtime_templates',
            'cloudflare_accounts', 'infrastructure_providers', 'ssh_credentials', 'node_agents', 'nodes',
        ] as $table) {
            Schema::dropIfExists($table);
        }
        Schema::enableForeignKeyConstraints();
    }
};
