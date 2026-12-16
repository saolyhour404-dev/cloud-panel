<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        Schema::table('domains', function (Blueprint $table) {
            $table->boolean('basic_auth_enabled')->default(false)->after('websocket');
            $table->text('basic_auth_users')->nullable()->after('basic_auth_enabled');
            $table->unsignedInteger('rate_limit_avg')->nullable()->after('basic_auth_users');
            $table->unsignedInteger('rate_limit_burst')->nullable()->after('rate_limit_avg');
            $table->json('ip_allowlist')->nullable()->after('rate_limit_burst');
            $table->boolean('compression_enabled')->default(false)->after('ip_allowlist');
            $table->longText('custom_ssl_cert')->nullable()->after('compression_enabled');
            $table->longText('custom_ssl_key')->nullable()->after('custom_ssl_cert');
        });
    }

    public function down(): void
    {
        Schema::table('domains', function (Blueprint $table) {
            $table->dropColumn([
                'basic_auth_enabled',
                'basic_auth_users',
                'rate_limit_avg',
                'rate_limit_burst',
                'ip_allowlist',
                'compression_enabled',
                'custom_ssl_cert',
                'custom_ssl_key',
            ]);
        });
    }
};
