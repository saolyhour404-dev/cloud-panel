<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        // Tracks plugins/mods installed from Modrinth and uploaded into the
        // server's data volume (plugins/ or mods/) so they can be listed,
        // updated and removed later without re-downloading anything.
        Schema::create('game_server_modrinth_installs', function (Blueprint $table) {
            $table->id();
            $table->foreignUuid('game_server_id')->constrained('game_servers')->cascadeOnDelete();
            $table->string('project_id', 32);
            $table->string('project_slug', 128)->nullable();
            $table->string('project_title');
            $table->string('project_type', 16)->default('plugin'); // plugin | mod
            $table->string('version_id', 32);
            $table->string('version_number', 80);
            $table->string('version_name')->nullable();
            $table->string('file_name');
            $table->string('file_path', 400);
            $table->string('folder', 32)->default('plugins');
            $table->unsignedBigInteger('file_size')->nullable();
            $table->string('sha1', 40)->nullable();
            $table->string('sha512', 128)->nullable();
            $table->text('icon_url')->nullable();
            $table->timestamp('installed_at')->nullable();
            $table->timestamps();

            $table->unique(['game_server_id', 'file_path']);
            $table->index(['game_server_id', 'project_id']);
        });

        // Queued modpack (.mrpack) installations with live progress for the UI.
        Schema::create('game_server_modpack_installs', function (Blueprint $table) {
            $table->uuid('id')->primary();
            $table->foreignUuid('game_server_id')->constrained('game_servers')->cascadeOnDelete();
            $table->string('project_id', 32);
            $table->string('project_slug', 128)->nullable();
            $table->string('project_title');
            $table->string('version_id', 32);
            $table->string('version_number', 80);
            $table->string('version_name')->nullable();
            $table->text('icon_url')->nullable();
            $table->string('file_name')->nullable();
            $table->string('status', 24)->default('queued')->index();
            $table->unsignedInteger('total_files')->default(0);
            $table->unsignedInteger('completed_files')->default(0);
            $table->string('current_step')->nullable();
            $table->longText('log')->nullable();
            $table->text('error')->nullable();
            $table->json('summary')->nullable();
            $table->timestamp('started_at')->nullable();
            $table->timestamp('finished_at')->nullable();
            $table->timestamps();

            $table->index(['game_server_id', 'created_at']);
        });
    }

    public function down(): void
    {
        Schema::dropIfExists('game_server_modpack_installs');
        Schema::dropIfExists('game_server_modrinth_installs');
    }
};
