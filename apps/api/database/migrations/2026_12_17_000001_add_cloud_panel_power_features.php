<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        if (! Schema::hasColumn('projects', 'deploy_hook_token')) {
            Schema::table('projects', function (Blueprint $table) {
                $table->string('deploy_hook_token', 80)->nullable()->unique()->after('webhook_secret');
            });
        }

        if (! Schema::hasTable('env_groups')) {
            Schema::create('env_groups', function (Blueprint $table) {
                $table->uuid('id')->primary();
                $table->string('name', 120)->unique();
                $table->string('description', 255)->nullable();
                $table->timestamps();
            });
        }

        if (! Schema::hasTable('env_group_variables')) {
            Schema::create('env_group_variables', function (Blueprint $table) {
                $table->uuid('id')->primary();
                $table->foreignUuid('env_group_id')->constrained('env_groups')->cascadeOnDelete();
                $table->string('key', 128);
                $table->text('value');
                $table->boolean('is_secret')->default(false);
                $table->boolean('build_time')->default(false);
                $table->timestamps();
                $table->unique(['env_group_id', 'key']);
            });
        }

        if (! Schema::hasTable('env_group_project')) {
            Schema::create('env_group_project', function (Blueprint $table) {
                $table->foreignUuid('env_group_id')->constrained('env_groups')->cascadeOnDelete();
                $table->foreignUuid('project_id')->constrained('projects')->cascadeOnDelete();
                $table->timestamps();
                $table->primary(['env_group_id', 'project_id']);
            });
        }

        if (! Schema::hasTable('uptime_monitors')) {
            Schema::create('uptime_monitors', function (Blueprint $table) {
                $table->uuid('id')->primary();
                $table->string('name', 120);
                $table->string('url', 500);
                $table->string('method', 10)->default('GET');
                $table->unsignedInteger('interval_seconds')->default(60);
                $table->unsignedInteger('timeout_seconds')->default(10);
                $table->unsignedSmallInteger('expected_status')->default(200);
                $table->string('keyword', 200)->nullable();
                $table->boolean('enabled')->default(true);
                $table->string('status', 20)->default('pending');
                $table->unsignedSmallInteger('last_status_code')->nullable();
                $table->unsignedInteger('last_latency_ms')->nullable();
                $table->text('last_error')->nullable();
                $table->timestamp('ssl_expires_at')->nullable();
                $table->float('uptime_24h')->nullable();
                $table->unsignedInteger('consecutive_failures')->default(0);
                $table->timestamp('last_checked_at')->nullable();
                $table->foreignUuid('project_id')->nullable()->constrained('projects')->nullOnDelete();
                $table->timestamps();
            });
        }

        if (! Schema::hasTable('uptime_checks')) {
            Schema::create('uptime_checks', function (Blueprint $table) {
                $table->id();
                $table->foreignUuid('uptime_monitor_id')->constrained('uptime_monitors')->cascadeOnDelete();
                $table->string('status', 16);
                $table->unsignedSmallInteger('status_code')->nullable();
                $table->unsignedInteger('latency_ms')->nullable();
                $table->text('error_message')->nullable();
                $table->timestamp('checked_at')->index();
            });
        }

        if (! Schema::hasTable('scheduled_tasks')) {
            Schema::create('scheduled_tasks', function (Blueprint $table) {
                $table->uuid('id')->primary();
                $table->string('name', 120);
                $table->string('target_type', 24); // project | game_server
                $table->uuid('target_id');
                $table->text('command');
                $table->string('cron_expression', 64);
                $table->boolean('enabled')->default(true);
                $table->unsignedInteger('timeout_seconds')->default(120);
                $table->string('last_status', 24)->nullable();
                $table->timestamp('last_run_at')->nullable();
                $table->timestamp('next_run_at')->nullable();
                $table->timestamps();
                $table->index(['target_type', 'target_id']);
            });
        }

        if (! Schema::hasTable('scheduled_task_runs')) {
            Schema::create('scheduled_task_runs', function (Blueprint $table) {
                $table->uuid('id')->primary();
                $table->foreignUuid('scheduled_task_id')->constrained('scheduled_tasks')->cascadeOnDelete();
                $table->string('status', 24); // running | succeeded | failed
                $table->integer('exit_code')->nullable();
                $table->longText('output')->nullable();
                $table->unsignedInteger('duration_ms')->nullable();
                $table->string('triggered_by', 32)->default('schedule');
                $table->timestamp('started_at');
                $table->timestamp('finished_at')->nullable();
            });
        }
    }

    public function down(): void
    {
        Schema::dropIfExists('scheduled_task_runs');
        Schema::dropIfExists('scheduled_tasks');
        Schema::dropIfExists('uptime_checks');
        Schema::dropIfExists('uptime_monitors');
        Schema::dropIfExists('env_group_project');
        Schema::dropIfExists('env_group_variables');
        Schema::dropIfExists('env_groups');
        if (Schema::hasColumn('projects', 'deploy_hook_token')) {
            Schema::table('projects', function (Blueprint $table) {
                $table->dropColumn('deploy_hook_token');
            });
        }
    }
};
