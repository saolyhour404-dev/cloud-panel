<?php

use Database\Seeders\RuntimeTemplateSeeder;
use Illuminate\Database\Migrations\Migration;
use Illuminate\Support\Facades\DB;

return new class extends Migration
{
    /**
     * PHP 8.5/8.6 Makefiles can race when the install target runs under parallel
     * make, producing "cp: can't stat 'modules/*'". Build PHP extensions
     * sequentially for untouched built-in Laravel/PHP templates.
     */
    public function up(): void
    {
        $dockerfile = RuntimeTemplateSeeder::phpDockerfile();
        $rows = DB::table('runtime_templates')
            ->where('is_builtin', true)
            ->whereIn('slug', ['laravel', 'php'])
            ->get();

        foreach ($rows as $row) {
            if (str_contains((string) $row->dockerfile, 'docker-php-ext-install -j$(nproc)')) {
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
