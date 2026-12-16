<?php

use Database\Seeders\RuntimeTemplateSeeder;
use Illuminate\Database\Migrations\Migration;
use Illuminate\Support\Facades\DB;

return new class extends Migration
{
    /**
     * Upgrade untouched built-in runtime templates to cache-friendly Dockerfiles:
     * Composer dependencies are installed from composer.json/lock only, and Python
     * dependencies from requirements.txt before the source tree is copied.
     * Customized templates and custom runtimes are left untouched.
     */
    public function up(): void
    {
        $now = now();
        $rows = DB::table('runtime_templates')->where('is_builtin', true)->get()->keyBy('slug');

        foreach ($rows as $slug => $row) {
            $dockerfile = (string) ($row->dockerfile ?? '');
            if ($dockerfile === '') {
                continue;
            }
            $replacement = null;

            if (in_array($slug, ['laravel', 'php'], true)
                && str_contains($dockerfile, 'FROM composer:2 AS vendor')
                && str_contains($dockerfile, 'COPY --from=vendor /app /var/www/html')
                && ! str_contains($dockerfile, '{{COMPOSER_COPY}}')) {
                $replacement = RuntimeTemplateSeeder::phpDockerfile();
            } elseif (in_array($slug, ['python', 'django', 'fastapi', 'flask'], true)
                && str_contains($dockerfile, '{{EXTRA_INSTALL}}')
                && ! str_contains($dockerfile, '{{INSTALL_STEPS}}')) {
                $replacement = RuntimeTemplateSeeder::pythonDockerfile();
            }

            if ($replacement !== null) {
                DB::table('runtime_templates')->where('id', $row->id)->update([
                    'dockerfile' => $replacement,
                    'updated_at' => $now,
                ]);
            }
        }
    }

    public function down(): void
    {
        // Forward-only data upgrade.
    }
};
