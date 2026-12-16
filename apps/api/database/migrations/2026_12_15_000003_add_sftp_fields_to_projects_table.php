<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        Schema::table('projects', function (Blueprint $table) {
            if (! Schema::hasColumn('projects', 'sftp_username')) {
                $table->string('sftp_username')->nullable();
            }
            if (! Schema::hasColumn('projects', 'sftp_password')) {
                $table->text('sftp_password')->nullable();
            }
            if (! Schema::hasColumn('projects', 'sftp_port')) {
                $table->unsignedInteger('sftp_port')->nullable();
            }
            if (! Schema::hasColumn('projects', 'sftp_container_name')) {
                $table->string('sftp_container_name')->nullable();
            }
        });
    }

    public function down(): void
    {
        Schema::table('projects', function (Blueprint $table) {
            foreach (['sftp_username', 'sftp_password', 'sftp_port', 'sftp_container_name'] as $column) {
                if (Schema::hasColumn('projects', $column)) {
                    $table->dropColumn($column);
                }
            }
        });
    }
};
