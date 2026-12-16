<?php

namespace Tests\Feature;

use App\Models\Project;
use App\Services\RuntimeService;
use Database\Seeders\RuntimeTemplateSeeder;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Tests\TestCase;

class RuntimeDetectionTest extends TestCase
{
    use RefreshDatabase;

    private string $tmp;

    protected function setUp(): void
    {
        parent::setUp();
        $this->seed(RuntimeTemplateSeeder::class);
        $this->tmp = sys_get_temp_dir().DIRECTORY_SEPARATOR.'cp-detect-'.bin2hex(random_bytes(5));
        mkdir($this->tmp, 0775, true);
    }

    protected function tearDown(): void
    {
        $this->deleteTree($this->tmp);
        parent::tearDown();
    }

    private function deleteTree(string $dir): void
    {
        if (! is_dir($dir)) {
            return;
        }
        foreach (scandir($dir) ?: [] as $entry) {
            if ($entry === '.' || $entry === '..') {
                continue;
            }
            $path = $dir.DIRECTORY_SEPARATOR.$entry;
            is_dir($path) ? $this->deleteTree($path) : @unlink($path);
        }
        @rmdir($dir);
    }

    private function write(string $relative, string $contents): void
    {
        $path = $this->tmp.DIRECTORY_SEPARATOR.str_replace('/', DIRECTORY_SEPARATOR, $relative);
        if (! is_dir(dirname($path))) {
            mkdir(dirname($path), 0775, true);
        }
        file_put_contents($path, $contents);
    }

    public function test_node_runtime_detects_package_manager_install_and_start_commands(): void
    {
        $this->write('package.json', json_encode([
            'name' => 'api',
            'main' => 'src/index.js',
            'dependencies' => ['express' => '^4.0.0'],
            'scripts' => ['start' => 'node src/index.js'],
        ]));
        $this->write('package-lock.json', '{}');

        $detected = app(RuntimeService::class)->detect($this->tmp);
        $this->assertSame('node', $detected['runtime']);
        $this->assertSame('npm', $detected['package_manager']);
        $this->assertSame('npm ci', $detected['install_command']);
        $this->assertSame('npm run start', $detected['start_command']);
        $this->assertNull($detected['build_command']);

        $project = new Project(['name' => 'API', 'slug' => 'api', 'runtime' => 'auto', 'port' => 3000, 'build_config' => []]);
        $this->assertSame('npm run start', app(RuntimeService::class)->resolveStartCommand($project, 'node', $detected));
    }

    public function test_node_runtime_detects_entrypoint_when_no_start_script_exists(): void
    {
        $this->write('package.json', json_encode(['name' => 'bot', 'dependencies' => ['discord.js' => '^14.0.0'], 'scripts' => ['build' => 'tsc']]));
        $this->write('pnpm-lock.yaml', 'lockfileVersion: 9');
        $this->write('server.js', 'console.log("hi")');

        $detected = app(RuntimeService::class)->detect($this->tmp);
        $this->assertSame('node', $detected['runtime']);
        $this->assertSame('pnpm', $detected['package_manager']);
        $this->assertSame('pnpm install --frozen-lockfile', $detected['install_command']);
        $this->assertSame('pnpm run build', $detected['build_command']);
        $this->assertSame('node server.js', $detected['start_command']);
    }

    public function test_vite_vue_frontend_is_detected_as_vue_runtime(): void
    {
        $this->write('package.json', json_encode([
            'dependencies' => ['vue' => '^3.4.0'],
            'devDependencies' => ['vite' => '^5.0.0', '@vitejs/plugin-vue' => '^5.0.0'],
            'scripts' => ['build' => 'vite build'],
        ]));
        $this->write('vite.config.js', "export default { build: { outDir: 'dist' } }");
        $this->write('index.html', '<div id="app"></div>');

        $detected = app(RuntimeService::class)->detect($this->tmp);
        $this->assertSame('vue', $detected['runtime']);
        $this->assertSame('Vue.js', $detected['framework']);
        $this->assertSame('npm install', $detected['install_command']);
        $this->assertSame('npm run build', $detected['build_command']);
        $this->assertSame('dist', $detected['output_directory']);
        $this->assertNull($detected['start_command']);
    }

    public function test_nextjs_standalone_and_detect_from_zip_auto_detect_startup_command(): void
    {
        $zipPath = $this->tmp.DIRECTORY_SEPARATOR.'next-app.zip';
        $zip = new \ZipArchive();
        $zip->open($zipPath, \ZipArchive::CREATE | \ZipArchive::OVERWRITE);
        $zip->addFromString('my-next-app/package.json', json_encode([
            'name' => 'my-next-app',
            'dependencies' => ['next' => '15.2.0', 'react' => '19.0.0'],
            'scripts' => ['build' => 'next build', 'start' => 'next start'],
        ]));
        $zip->addFromString('my-next-app/next.config.mjs', "export default { output: 'standalone' };\n");
        $zip->close();

        $detected = app(RuntimeService::class)->detectFromZip($zipPath);
        $this->assertSame('next', $detected['runtime']);
        $this->assertSame('Next.js', $detected['framework']);
        $this->assertSame('npm run build', $detected['build_command']);
        $this->assertSame('HOSTNAME=0.0.0.0 PORT={{PORT}} node .next/standalone/server.js', $detected['start_command']);
        $this->assertSame(3000, $detected['default_port']);
    }

    public function test_fastapi_detects_module_and_variable_for_uvicorn_and_resolves_port(): void
    {
        $this->write('requirements.txt', "fastapi==0.115.0\nuvicorn\n");
        $this->write('main.py', "from fastapi import FastAPI\napi = FastAPI()\n");

        $detected = app(RuntimeService::class)->detect($this->tmp);
        $this->assertSame('fastapi', $detected['runtime']);
        $this->assertSame('pip install -r requirements.txt', $detected['install_command']);
        $this->assertSame('uvicorn main:api --host 0.0.0.0 --port {{PORT}}', $detected['start_command']);
        $this->assertSame('main:api', $detected['entrypoint']);

        $project = new Project(['name' => 'API', 'slug' => 'api', 'runtime' => 'auto', 'port' => 9123, 'build_config' => []]);
        $this->assertSame('uvicorn main:api --host 0.0.0.0 --port 9123', app(RuntimeService::class)->resolveStartCommand($project, 'fastapi', $detected));
    }

    public function test_flask_and_python_entrypoints_are_detected(): void
    {
        $this->write('app.py', "from flask import Flask\napplication = Flask(__name__)\n");
        $detected = app(RuntimeService::class)->detect($this->tmp);
        $this->assertSame('flask', $detected['runtime']);
        $this->assertSame('gunicorn app:application --bind 0.0.0.0:{{PORT}} --workers 2', $detected['start_command']);

        @unlink($this->tmp.DIRECTORY_SEPARATOR.'app.py');
        $this->write('main.py', "print('worker')\n");
        $python = app(RuntimeService::class)->detect($this->tmp);
        $this->assertSame('python', $python['runtime']);
        $this->assertSame('python main.py', $python['start_command']);
    }

    public function test_django_detects_wsgi_module_and_go_detects_main_package(): void
    {
        $this->write('manage.py', "#!/usr/bin/env python\n");
        $this->write('requirements.txt', "django==5.1\n");
        $this->write('mysite/wsgi.py', "application = None\n");
        $django = app(RuntimeService::class)->detect($this->tmp);
        $this->assertSame('django', $django['runtime']);
        $this->assertSame('gunicorn mysite.wsgi:application --bind 0.0.0.0:{{PORT}} --workers 2 --timeout 120', $django['start_command']);

        $goDir = $this->tmp.DIRECTORY_SEPARATOR.'goapp';
        mkdir($goDir.'/cmd/server', 0775, true);
        file_put_contents($goDir.'/go.mod', "module example.com/app\n\ngo 1.23\n");
        file_put_contents($goDir.'/cmd/server/main.go', "package main\nfunc main() {}\n");
        $go = app(RuntimeService::class)->detect($goDir);
        $this->assertSame('go', $go['runtime']);
        $this->assertSame('go mod download', $go['install_command']);
        $this->assertStringContainsString('./cmd/server', (string) $go['build_command']);
        $this->deleteTree($goDir);
    }

    public function test_procfile_web_command_overrides_runtime_start_command(): void
    {
        $this->write('package.json', json_encode(['name' => 'app', 'dependencies' => ['express' => '^4.0.0']]));
        $this->write('Procfile', "web: node custom-entry.js\nworker: node worker.js\n");

        $detected = app(RuntimeService::class)->detect($this->tmp);
        $this->assertSame('node custom-entry.js', $detected['start_command']);
        $project = new Project(['name' => 'App', 'slug' => 'app', 'runtime' => 'auto', 'port' => 3000, 'build_config' => []]);
        $this->assertSame('node custom-entry.js', app(RuntimeService::class)->resolveStartCommand($project, 'node', $detected));
    }

    public function test_laravel_with_frontend_package_json_and_plain_php_are_detected(): void
    {
        $this->write('artisan', "#!/usr/bin/env php\n");
        $this->write('composer.json', '{"require":{"laravel/framework":"^12.0"}}');
        $this->write('composer.lock', '{}');
        $this->write('package.json', json_encode(['devDependencies' => ['vite' => '^5.0.0'], 'scripts' => ['build' => 'vite build']]));
        $this->write('public/index.php', '<?php echo "ok";');

        $laravel = app(RuntimeService::class)->detect($this->tmp);
        $this->assertSame('laravel', $laravel['runtime']);
        $this->assertStringContainsString('composer install --no-dev', (string) $laravel['install_command']);
        $this->assertSame('public', $laravel['output_directory']);

        $plainPhp = $this->tmp.DIRECTORY_SEPARATOR.'plain-php';
        mkdir($plainPhp, 0775, true);
        file_put_contents($plainPhp.'/index.php', '<?php phpinfo();');
        $detected = app(RuntimeService::class)->detect($plainPhp);
        $this->assertSame('php', $detected['runtime']);
        $this->assertSame('index.php', $detected['detected_files'][0]);
        $this->deleteTree($plainPhp);
    }

    public function test_asset_only_package_json_keeps_static_html_and_plain_php_on_their_real_runtimes(): void
    {
        $html = $this->tmp.DIRECTORY_SEPARATOR.'tailwind-html';
        mkdir($html, 0775, true);
        file_put_contents($html.'/package.json', json_encode([
            'devDependencies' => ['tailwindcss' => '^4.0.0'],
            'scripts' => ['build' => 'tailwindcss -i in.css -o out.css'],
        ]));
        file_put_contents($html.'/index.html', '<h1>Static HTML</h1>');
        $static = app(RuntimeService::class)->detect($html);
        $this->assertSame('static', $static['runtime']);
        $this->assertNull($static['start_command']);
        $this->assertNull($static['install_command']);
        $this->assertContains('index.html', $static['detected_files']);
        $this->deleteTree($html);

        $php = $this->tmp.DIRECTORY_SEPARATOR.'php-assets';
        mkdir($php, 0775, true);
        file_put_contents($php.'/package.json', json_encode([
            'devDependencies' => ['tailwindcss' => '^4.0.0'],
            'scripts' => ['build' => 'tailwindcss build'],
        ]));
        file_put_contents($php.'/index.php', '<?php echo "ok";');
        $plainPhp = app(RuntimeService::class)->detect($php);
        $this->assertSame('php', $plainPhp['runtime']);
        $this->assertNull($plainPhp['start_command']);
        $this->assertNull($plainPhp['install_command']);
        $this->assertNull($plainPhp['build_command']);
        $this->assertContains('index.php', $plainPhp['detected_files']);
        $this->deleteTree($php);

        // A real Node app (start script or server entry file) is still a Node runtime.
        $node = $this->tmp.DIRECTORY_SEPARATOR.'node-app';
        mkdir($node, 0775, true);
        file_put_contents($node.'/package.json', json_encode(['scripts' => ['start' => 'node server.js']]));
        file_put_contents($node.'/index.html', '<h1>not just static</h1>');
        $this->assertSame('node', app(RuntimeService::class)->detect($node)['runtime']);
        $this->deleteTree($node);
    }

    public function test_render_uses_cache_friendly_python_and_php_layers_and_project_port(): void
    {
        $service = app(RuntimeService::class);

        $pyWorkspace = $this->tmp.DIRECTORY_SEPARATOR.'py';
        mkdir($pyWorkspace, 0775, true);
        file_put_contents($pyWorkspace.'/requirements.txt', "flask\n");
        $pyProject = new Project(['name' => 'Py', 'slug' => 'py', 'runtime' => 'flask', 'runtime_version' => '3.13', 'port' => 8123, 'build_config' => []]);
        $rendered = $service->render($pyProject, 'flask', $pyWorkspace, []);
        $dockerfile = $rendered['dockerfile'];
        $this->assertStringContainsString('COPY requirements.txt ./', $dockerfile);
        $this->assertLessThan(strpos($dockerfile, 'COPY . .'), strpos($dockerfile, 'COPY requirements.txt ./'));
        $this->assertStringContainsString('pip install --no-cache-dir gunicorn', $dockerfile);
        $this->assertStringNotContainsString('{{', $dockerfile);

        $phpWorkspace = $this->tmp.DIRECTORY_SEPARATOR.'php';
        mkdir($phpWorkspace, 0775, true);
        file_put_contents($phpWorkspace.'/composer.json', '{"require":{}}');
        $phpProject = new Project(['name' => 'PHP', 'slug' => 'php', 'runtime' => 'php', 'runtime_version' => '8.5', 'port' => 8001, 'build_config' => []]);
        $phpRendered = $service->render($phpProject, 'php', $phpWorkspace, []);
        $this->assertStringContainsString('COPY composer.json composer.lock* ./', $phpRendered['dockerfile']);
        $this->assertStringContainsString('COPY --from=vendor /app/vendor ./vendor', $phpRendered['dockerfile']);
        $this->assertStringContainsString('listen 8001;', (string) file_get_contents($phpWorkspace.'/.cloud-panel/nginx-app.conf'));

        $staticWorkspace = $this->tmp.DIRECTORY_SEPARATOR.'static';
        mkdir($staticWorkspace, 0775, true);
        file_put_contents($staticWorkspace.'/index.html', '<h1>hi</h1>');
        $staticProject = new Project(['name' => 'Static', 'slug' => 'static-one', 'runtime' => 'static', 'port' => 4321, 'build_config' => []]);
        $service->render($staticProject, 'static', $staticWorkspace, []);
        $this->assertStringContainsString('listen 4321;', (string) file_get_contents($staticWorkspace.'/.cloud-panel/nginx-static.conf'));
    }

    public function test_python_telegram_bot_is_detected_as_worker_but_web_frameworks_are_not(): void
    {
        $bot = $this->tmp.DIRECTORY_SEPARATOR.'telegram-bot';
        mkdir($bot, 0775, true);
        file_put_contents($bot.'/requirements.txt', "aiogram==3.13.0\n");
        file_put_contents($bot.'/bot.py', "import asyncio\nfrom aiogram import Bot, Dispatcher\n\nasync def main():\n    bot = Bot('123:abc')\n    await bot.delete_webhook(drop_pending_updates=True)\n\nif __name__ == '__main__':\n    asyncio.run(main())\n");
        $detected = app(RuntimeService::class)->detect($bot);
        $this->assertSame('python', $detected['runtime']);
        $this->assertSame('python bot.py', $detected['start_command']);
        $this->assertTrue($detected['is_worker']);
        $this->deleteTree($bot);

        $api = $this->tmp.DIRECTORY_SEPARATOR.'fastapi-app';
        mkdir($api, 0775, true);
        file_put_contents($api.'/requirements.txt', "fastapi\n");
        file_put_contents($api.'/main.py', "from fastapi import FastAPI\napp = FastAPI()\n");
        $this->assertFalse(app(RuntimeService::class)->detect($api)['is_worker']);
        $this->deleteTree($api);

        $plain = $this->tmp.DIRECTORY_SEPARATOR.'plain-python';
        mkdir($plain, 0775, true);
        file_put_contents($plain.'/main.py', "print('hello')\n");
        $this->assertFalse(app(RuntimeService::class)->detect($plain)['is_worker']);
        $this->deleteTree($plain);
    }

    public function test_node_chat_bot_without_web_framework_is_worker_but_express_app_is_not(): void
    {
        $bot = $this->tmp.DIRECTORY_SEPARATOR.'node-bot';
        mkdir($bot, 0775, true);
        file_put_contents($bot.'/package.json', json_encode([
            'name' => 'node-bot',
            'main' => 'bot.js',
            'dependencies' => ['grammy' => '^1.30.0'],
        ]));
        file_put_contents($bot.'/bot.js', "console.log('bot starting');\n");
        $detected = app(RuntimeService::class)->detect($bot);
        $this->assertSame('node', $detected['runtime']);
        $this->assertSame('node bot.js', $detected['start_command']);
        $this->assertTrue($detected['is_worker']);
        $this->deleteTree($bot);

        $express = $this->tmp.DIRECTORY_SEPARATOR.'express-app';
        mkdir($express, 0775, true);
        file_put_contents($express.'/package.json', json_encode([
            'name' => 'express-app',
            'dependencies' => ['express' => '^4.0.0', 'telegraf' => '^4.0.0'],
            'scripts' => ['start' => 'node server.js'],
        ]));
        file_put_contents($express.'/server.js', "require('express')();\n");
        $web = app(RuntimeService::class)->detect($express);
        $this->assertSame('node', $web['runtime']);
        $this->assertFalse($web['is_worker']);
        $this->deleteTree($express);
    }

    public function test_universal_startup_command_auto_detection_across_all_frameworks_and_runtimes(): void
    {
        $service = app(RuntimeService::class);

        // 1. TypeScript Node app without start script -> infers dist/server.js from tsconfig outDir
        $tsDir = $this->tmp.DIRECTORY_SEPARATOR.'ts-app';
        mkdir($tsDir.'/src', 0775, true);
        file_put_contents($tsDir.'/package.json', json_encode(['name' => 'ts-api', 'dependencies' => ['fastify' => '^5.0.0'], 'scripts' => ['build' => 'tsc']]));
        file_put_contents($tsDir.'/tsconfig.json', json_encode(['compilerOptions' => ['outDir' => './build']]));
        file_put_contents($tsDir.'/src/server.ts', 'console.log("ts");');
        $ts = $service->detect($tsDir);
        $this->assertSame('Fastify', $ts['framework']);
        $this->assertSame('node build/server.js', $ts['start_command']);
        $this->assertSame('node build/server.js', $ts['effective_start_command']);

        // 2. NestJS app -> start:prod
        $nestDir = $this->tmp.DIRECTORY_SEPARATOR.'nest-app';
        mkdir($nestDir, 0775, true);
        file_put_contents($nestDir.'/package.json', json_encode(['dependencies' => ['@nestjs/core' => '^10.0.0'], 'scripts' => ['build' => 'nest build', 'start:prod' => 'node dist/main']]));
        $nest = $service->detect($nestDir);
        $this->assertSame('NestJS', $nest['framework']);
        $this->assertSame('npm run start:prod', $nest['start_command']);

        // 3. Nuxt SSR
        $nuxtDir = $this->tmp.DIRECTORY_SEPARATOR.'nuxt-app';
        mkdir($nuxtDir, 0775, true);
        file_put_contents($nuxtDir.'/package.json', json_encode(['dependencies' => ['nuxt' => '^3.14.0'], 'scripts' => ['build' => 'nuxt build']]));
        $nuxt = $service->detect($nuxtDir);
        $this->assertSame('Nuxt', $nuxt['framework']);
        $this->assertSame('HOST=0.0.0.0 PORT={{PORT}} node .output/server/index.mjs', $nuxt['start_command']);

        // 4. SvelteKit SSR
        $svelteDir = $this->tmp.DIRECTORY_SEPARATOR.'svelte-app';
        mkdir($svelteDir, 0775, true);
        file_put_contents($svelteDir.'/package.json', json_encode(['devDependencies' => ['@sveltejs/kit' => '^2.0.0', '@sveltejs/adapter-node' => '^5.0.0'], 'scripts' => ['build' => 'vite build']]));
        $svelte = $service->detect($svelteDir);
        $this->assertSame('SvelteKit (SSR)', $svelte['framework']);
        $this->assertSame('HOST=0.0.0.0 PORT={{PORT}} node build/index.js', $svelte['start_command']);

        // 5. Laravel Octane vs Standard Laravel
        $octaneDir = $this->tmp.DIRECTORY_SEPARATOR.'octane-app';
        mkdir($octaneDir, 0775, true);
        file_put_contents($octaneDir.'/artisan', '#!/usr/bin/env php');
        file_put_contents($octaneDir.'/composer.json', json_encode(['require' => ['laravel/framework' => '^12.0', 'laravel/octane' => '^2.0']]));
        $octane = $service->detect($octaneDir);
        $this->assertSame('laravel', $octane['runtime']);
        $this->assertSame('php artisan octane:start --host=0.0.0.0 --port={{PORT}}', $octane['start_command']);
        $this->assertSame('/up', $octane['health_path']);

        // 6. Streamlit Python app
        $stDir = $this->tmp.DIRECTORY_SEPARATOR.'streamlit-app';
        mkdir($stDir, 0775, true);
        file_put_contents($stDir.'/requirements.txt', "streamlit==1.40.0\n");
        file_put_contents($stDir.'/app.py', "import streamlit as st\nst.title('Hi')\n");
        $st = $service->detect($stDir);
        $this->assertSame('Streamlit', $st['framework']);
        $this->assertSame('streamlit run app.py --server.port {{PORT}} --server.address 0.0.0.0 --server.headless true', $st['start_command']);
        $this->assertSame(8501, $st['default_port']);

        // 7. Custom Dockerfile EXPOSE + CMD extraction
        $dfDir = $this->tmp.DIRECTORY_SEPARATOR.'df-app';
        mkdir($dfDir, 0775, true);
        file_put_contents($dfDir.'/Dockerfile', "FROM alpine:3.20\nEXPOSE 4000\nCMD [\"./my-server\", \"--port\", \"4000\"]\n");
        $df = $service->detect($dfDir);
        $this->assertSame('dockerfile', $df['runtime']);
        $this->assertSame('./my-server --port 4000', $df['start_command']);
        $this->assertSame(4000, $df['default_port']);

        // 8. Docker Compose primary service + command + port
        $dcDir = $this->tmp.DIRECTORY_SEPARATOR.'dc-app';
        mkdir($dcDir, 0775, true);
        file_put_contents($dcDir.'/docker-compose.yml', "services:\n  api:\n    image: node:22\n    command: node index.js\n    ports:\n      - '8080:5000'\n");
        $dc = $service->detect($dcDir);
        $this->assertSame('docker_compose', $dc['runtime']);
        $this->assertSame('api', $dc['entrypoint']);
        $this->assertSame('node index.js', $dc['start_command']);
        $this->assertSame(5000, $dc['default_port']);

        // 9. Static / Vue / PHP / Go always populate effective_start_command
        $staticDir = $this->tmp.DIRECTORY_SEPARATOR.'static-app';
        mkdir($staticDir, 0775, true);
        file_put_contents($staticDir.'/index.html', '<h1>hi</h1>');
        $static = $service->detect($staticDir);
        $this->assertSame('nginx -g "daemon off;"', $static['effective_start_command']);
    }

    public function test_existing_project_detect_endpoint_applies_auto_detected_startup_command(): void
    {
        \Laravel\Sanctum\Sanctum::actingAs(\App\Models\User::factory()->create(['is_admin' => true]));
        $zipPath = $this->tmp.DIRECTORY_SEPARATOR.'fastapi-sample.zip';
        $zip = new \ZipArchive();
        $zip->open($zipPath, \ZipArchive::CREATE | \ZipArchive::OVERWRITE);
        $zip->addFromString('requirements.txt', "fastapi\nuvicorn\n");
        $zip->addFromString('main.py', "from fastapi import FastAPI\napp = FastAPI()\n");
        $zip->close();

        $project = Project::create([
            'name' => 'Detect Existing',
            'slug' => 'detect-existing',
            'type' => 'application',
            'runtime' => 'auto',
            'deployment_method' => 'zip',
            'source_archive_path' => $zipPath,
            'port' => 3000,
            'status' => 'draft',
        ]);

        $this->postJson("/api/projects/{$project->id}/detect", ['apply' => true])
            ->assertOk()
            ->assertJsonPath('data.runtime', 'fastapi')
            ->assertJsonPath('data.start_command', 'uvicorn main:app --host 0.0.0.0 --port {{PORT}}');

        $project->refresh();
        $this->assertSame('uvicorn main:app --host 0.0.0.0 --port {{PORT}}', $project->start_command);
        $this->assertSame(8000, $project->port);
    }
}
