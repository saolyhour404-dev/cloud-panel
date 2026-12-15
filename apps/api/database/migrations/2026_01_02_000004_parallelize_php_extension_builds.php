<?php

use Database\Seeders\RuntimeTemplateSeeder;
use Illuminate\Database\Migrations\Migration;
use Illuminate\Support\Facades\DB;

return new class extends Migration
{
    /**
     * Restore parallel compilation for the PHP extensions once mbstring/opcache
     * are skipped when the base image already ships them. Built-in images whose
     * Dockerfile is still the generated j1 variant are upgraded; custom edits
     * are left untouched.
     */
    public function up(): void
    {
        $dockerfile = RuntimeTemplateSeeder::phpDockerfile();
        $rows = DB::table('runtime_templates')
            ->where('is_builtin', true)
            ->whereIn('slug', ['laravel', 'php'])
            ->get();

        foreach ($rows as $row) {
            $current = (string) $row->dockerfile;
            if (str_contains($current, 'docker-php-ext-install -j1 pdo_mysql pdo_pgsql bcmath gd zip intl pcntl')) {
                DB::table('runtime_templates')->where('id', $row->id)->update([
                    'dockerfile' => $dockerfile,
                    'updated_at' => now(),
                ]);
            }
        }
    }

    public function down(): void
    {
        // Forward-only.
    }
};
