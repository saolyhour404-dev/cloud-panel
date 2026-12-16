<?php

use Database\Seeders\RuntimeTemplateSeeder;
use Illuminate\Database\Migrations\Migration;
use Illuminate\Support\Facades\DB;

return new class extends Migration
{
    /**
     * Add the built-in Telegram/Discord bot presets for Node.js and Python on
     * existing installations. Existing templates (including customized ones)
     * are left untouched.
     */
    public function up(): void
    {
        $now = now();

        foreach (RuntimeTemplateSeeder::botRuntimeTemplates() as $template) {
            if (DB::table('runtime_templates')->where('slug', $template['slug'])->exists()) {
                continue;
            }
            DB::table('runtime_templates')->insert([
                'slug' => $template['slug'],
                'name' => $template['name'],
                'category' => $template['category'],
                'description' => $template['description'],
                'icon' => $template['icon'],
                'dockerfile' => $template['dockerfile'],
                'build_command' => $template['build_command'],
                'start_command' => $template['start_command'],
                'default_port' => $template['default_port'],
                'health_path' => $template['health_path'],
                'version_options' => json_encode($template['version_options']),
                'default_version' => $template['default_version'],
                'config' => json_encode($template['config']),
                'is_builtin' => true,
                'created_at' => $now,
                'updated_at' => $now,
            ]);
        }
    }

    public function down(): void
    {
        // Forward-only data migration: bot presets may already be in use by projects.
    }
};
