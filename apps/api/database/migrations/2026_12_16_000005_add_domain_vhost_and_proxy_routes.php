<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        Schema::table('domains', function (Blueprint $table) {
            if (! Schema::hasColumn('domains', 'aliases')) {
                $table->json('aliases')->nullable()->after('host');
            }
            if (! Schema::hasColumn('domains', 'proxy_routes')) {
                $table->json('proxy_routes')->nullable()->after('path_prefix');
            }
        });
    }

    public function down(): void
    {
        Schema::table('domains', function (Blueprint $table) {
            $columns = [];
            if (Schema::hasColumn('domains', 'aliases')) {
                $columns[] = 'aliases';
            }
            if (Schema::hasColumn('domains', 'proxy_routes')) {
                $columns[] = 'proxy_routes';
            }
            if ($columns !== []) {
                $table->dropColumn($columns);
            }
        });
    }
};
