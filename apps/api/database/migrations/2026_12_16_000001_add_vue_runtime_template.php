<?php

use App\Models\RuntimeTemplate;
use Database\Seeders\RuntimeTemplateSeeder;
use Illuminate\Database\Migrations\Migration;

return new class extends Migration
{
    public function up(): void
    {
        RuntimeTemplate::firstOrCreate(
            ['slug' => 'vue'],
            [
                'name' => 'Vue.js / Vite',
                'category' => 'application',
                'icon' => 'Vue',
                'description' => 'Vue 3 / Vite or Vue CLI production build served by Nginx with SPA fallback. Auto-detects npm, pnpm or yarn and builds into dist/. Supports Node.js 18, 20, 22, 24 and 26.',
                'dockerfile' => RuntimeTemplateSeeder::frontendDockerfile(),
                'build_command' => 'npm run build',
                'start_command' => null,
                'default_port' => 8080,
                'health_path' => '/',
                'default_version' => '24',
                'version_options' => RuntimeTemplateSeeder::NODE_VERSIONS,
                'is_builtin' => true,
                'config' => ['output_directory' => 'dist', 'spa_fallback' => true],
            ],
        );
    }

    public function down(): void
    {
        RuntimeTemplate::where('slug', 'vue')->where('is_builtin', true)->delete();
    }
};
