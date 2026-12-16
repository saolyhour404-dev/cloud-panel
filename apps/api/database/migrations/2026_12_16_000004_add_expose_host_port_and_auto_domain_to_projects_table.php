<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        Schema::table('projects', function (Blueprint $table) {
            if (! Schema::hasColumn('projects', 'expose_host_port')) {
                $table->boolean('expose_host_port')->default(true)->after('host_port');
            }
            if (! Schema::hasColumn('projects', 'auto_domain')) {
                $table->boolean('auto_domain')->default(true)->after('auto_deploy');
            }
        });
    }

    public function down(): void
    {
        Schema::table('projects', function (Blueprint $table) {
            if (Schema::hasColumn('projects', 'expose_host_port')) {
                $table->dropColumn('expose_host_port');
            }
            if (Schema::hasColumn('projects', 'auto_domain')) {
                $table->dropColumn('auto_domain');
            }
        });
    }
};
