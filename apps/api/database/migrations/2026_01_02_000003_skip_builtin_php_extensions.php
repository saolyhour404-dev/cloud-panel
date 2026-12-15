<?php

use Database\Seeders\RuntimeTemplateSeeder;
use Illuminate\Database\Migrations\Migration;
use Illuminate\Support\Facades\DB;

return new class extends Migration
{
    /**
     * Official PHP 8.5/8.6 images already ship mbstring and Zend OPcache. Trying
     * to docker-php-ext-install them again fails during the install-modules step.
     * Build them only when `php -m` does not already report them (PHP 8.1–8.4).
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
            if (str_contains($current, 'docker-php-ext-install') && ! str_contains($current, "grep -qi '^mbstring$'")) {
                DB::table('runtime_templates')->where('id', $row->id)->update([
                    'dockerfile' => $dockerfile,
                    'updated_at' => now(),
                ]);
            }
        }
    }

    public function down(): void
    {
        // Forward-only fix.
    }
};
