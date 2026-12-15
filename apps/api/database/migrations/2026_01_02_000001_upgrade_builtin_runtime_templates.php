<?php

use Database\Seeders\RuntimeTemplateSeeder;
use Illuminate\Database\Migrations\Migration;
use Illuminate\Support\Facades\DB;

return new class extends Migration
{
    /**
     * Upgrade untouched built-in runtime templates on existing installations.
     * Customizations are preserved: Dockerfiles are only replaced when they still
     * match the previous generated template, and custom templates are never touched.
     */
    public function up(): void
    {
        $now = now();

        $versions = [
            'laravel' => ['versions' => RuntimeTemplateSeeder::PHP_FRAMEWORK_VERSIONS, 'default' => '8.5'],
            'php' => ['versions' => RuntimeTemplateSeeder::PHP_VERSIONS, 'default' => '8.5'],
            'node' => ['versions' => RuntimeTemplateSeeder::NODE_VERSIONS, 'default' => '24'],
            'next' => ['versions' => RuntimeTemplateSeeder::NODE_VERSIONS, 'default' => '24'],
            'react' => ['versions' => RuntimeTemplateSeeder::NODE_VERSIONS, 'default' => '24'],
            'python' => ['versions' => RuntimeTemplateSeeder::PYTHON_VERSIONS, 'default' => '3.13'],
            'django' => ['versions' => RuntimeTemplateSeeder::PYTHON_VERSIONS, 'default' => '3.13'],
            'fastapi' => ['versions' => RuntimeTemplateSeeder::PYTHON_VERSIONS, 'default' => '3.13'],
            'flask' => ['versions' => RuntimeTemplateSeeder::PYTHON_VERSIONS, 'default' => '3.13'],
            'go' => ['versions' => RuntimeTemplateSeeder::GO_VERSIONS, 'default' => '1.27'],
        ];

        $rows = DB::table('runtime_templates')->where('is_builtin', true)->get()->keyBy('slug');

        foreach ($versions as $slug => $config) {
            $row = $rows->get($slug);
            if (! $row) {
                continue;
            }
            DB::table('runtime_templates')->where('id', $row->id)->update([
                'version_options' => json_encode($config['versions']),
                'default_version' => $config['default'],
                'updated_at' => $now,
            ]);
        }

        foreach ($rows as $slug => $row) {
            $dockerfile = (string) ($row->dockerfile ?? '');
            if ($dockerfile === '') {
                continue;
            }
            $replacement = null;

            if (in_array($slug, ['laravel', 'php'], true)
                && str_contains($dockerfile, 'pdo_mysql pdo_pgsql bcmath gd zip intl opcache pcntl')
                && ! str_contains($dockerfile, 'mbstring')) {
                $replacement = RuntimeTemplateSeeder::phpDockerfile();
            } elseif (in_array($slug, ['node', 'next'], true) && str_contains($dockerfile, 'corepack enable')) {
                $replacement = RuntimeTemplateSeeder::nodeDockerfile();
            } elseif ($slug === 'react' && str_contains($dockerfile, 'corepack enable')) {
                $replacement = RuntimeTemplateSeeder::frontendDockerfile();
            } elseif (in_array($slug, ['python', 'django', 'fastapi', 'flask'], true)
                && ! str_contains($dockerfile, '{{EXTRA_INSTALL}}')) {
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
        // Forward-only data upgrade; previous version lists are not restored.
    }
};
