<?php

namespace App\Services;

use App\Exceptions\OperationException;
use App\Models\Project;
use App\Models\RuntimeTemplate;

class RuntimeService
{
    public const RUNTIMES = ['auto', 'laravel', 'php', 'node', 'next', 'react', 'vue', 'python', 'django', 'fastapi', 'flask', 'go', 'static', 'dockerfile', 'docker_compose', 'image'];

    /** Core buildable runtimes. Custom runtime templates stored in runtime_templates are also accepted. */
    public const BUILDABLE_RUNTIMES = ['laravel', 'php', 'node', 'next', 'react', 'vue', 'python', 'django', 'fastapi', 'flask', 'go', 'static'];

    /** Built-in bot presets and the language runtime they build on. */
    public const BOT_RUNTIMES = [
        'telegram_bot_node' => 'node',
        'discord_bot_node' => 'node',
        'telegram_bot_python' => 'python',
        'discord_bot_python' => 'python',
    ];

    /** @return list<string> */
    public static function availableRuntimes(): array
    {
        $custom = RuntimeTemplate::query()->pluck('slug')->all();

        return array_values(array_unique(array_merge(self::RUNTIMES, $custom)));
    }

    /**
     * The language runtime a template builds on. Bot presets (and custom
     * templates with config.base_runtime) reuse the Node.js/Python Dockerfiles
     * and runtime-detection rules of their base language.
     */
    public static function baseRuntime(string $runtime, ?RuntimeTemplate $template = null): string
    {
        if (isset(self::BOT_RUNTIMES[$runtime])) {
            return self::BOT_RUNTIMES[$runtime];
        }
        $template ??= RuntimeTemplate::where('slug', $runtime)->first();
        $configured = is_array($template?->config) ? ($template->config['base_runtime'] ?? null) : null;
        if (is_string($configured) && trim($configured) !== '') {
            return trim($configured);
        }

        return $runtime;
    }

    /** Whether deployments of this runtime are long-running bots with no HTTP server. */
    public static function isBotRuntime(string $runtime, ?RuntimeTemplate $template = null): bool
    {
        if (isset(self::BOT_RUNTIMES[$runtime])) {
            return true;
        }
        $template ??= RuntimeTemplate::where('slug', $runtime)->first();
        $configured = is_array($template?->config) ? ($template->config['process_only'] ?? false) : false;

        return $configured === true || $configured === 'true' || $configured === 1;
    }

    /**
     * Inspect a source tree and infer its framework, package manager and the
     * install / build / start commands that fit the files that are present.
     *
     * @return array{
     *     runtime: string, package_manager: string|null, install_command: string|null,
     *     build_command: string|null, start_command: string|null, output_directory: string|null,
     *     entrypoint: string|null, has_build_script: bool|null, has_start_script: bool|null,
     *     main: string|null, detected_files: list<string>, commit_sha: string|null
     * }
     */
    public function detect(string $workspace): array
    {
        $exists = fn (string $file) => is_file($workspace.'/'.$file);
        $isDir = fn (string $path) => is_dir($workspace.'/'.$path);
        $read = fn (string $file) => $exists($file) ? (string) @file_get_contents($workspace.'/'.$file) : '';

        $packageJson = json_decode($read('package.json'), true);
        $packageJson = is_array($packageJson) ? $packageJson : [];
        $deps = array_merge(
            is_array($packageJson['dependencies'] ?? null) ? $packageJson['dependencies'] : [],
            is_array($packageJson['devDependencies'] ?? null) ? $packageJson['devDependencies'] : [],
        );
        $scripts = is_array($packageJson['scripts'] ?? null) ? $packageJson['scripts'] : [];

        $runtime = 'static';
        $framework = null;
        $packageManager = null;
        $hasBuild = null;
        $hasStart = null;
        $main = null;
        $installCommand = null;
        $buildCommand = null;
        $startCommand = null;
        $outputDirectory = null;
        $entrypoint = null;
        $defaultPort = null;
        $healthPath = null;
        $isWorker = false;
        $detectedFiles = [];

        $procfileCommand = $this->procfileCommand($read('Procfile'));

        // Laravel and Django projects often ship a package.json for asset bundling;
        // detect the backend framework first so it is not mistaken for a Node app.
        $isLaravelApp = $exists('artisan') && $exists('composer.json');
        $isDjangoApp = $exists('manage.py');
        $packageIsApp = false;
        $assetToolingOnly = false;

        if ($exists('package.json') && ! $isLaravelApp && ! $isDjangoApp) {
            $packageIsApp = true;
            $detectedFiles[] = 'package.json';
            if ($exists('pnpm-lock.yaml')) {
                $packageManager = 'pnpm';
                $detectedFiles[] = 'pnpm-lock.yaml';
            } elseif ($exists('yarn.lock')) {
                $packageManager = 'yarn';
                $detectedFiles[] = 'yarn.lock';
            } elseif ($exists('package-lock.json')) {
                $packageManager = 'npm';
                $detectedFiles[] = 'package-lock.json';
            } else {
                $packageManager = 'npm';
            }
            if ($packageManager === 'npm' && is_string($packageJson['packageManager'] ?? null)) {
                if (str_starts_with($packageJson['packageManager'], 'pnpm@')) {
                    $packageManager = 'pnpm';
                } elseif (str_starts_with($packageJson['packageManager'], 'yarn@')) {
                    $packageManager = 'yarn';
                }
            }

            $hasBuild = isset($scripts['build']) && is_string($scripts['build']) && trim($scripts['build']) !== '';
            $hasStart = isset($scripts['start']) && is_string($scripts['start']) && trim($scripts['start']) !== '';
            $main = is_string($packageJson['main'] ?? null) && trim($packageJson['main']) !== '' ? trim($packageJson['main']) : null;

            $hasNextConfig = $exists('next.config.js') || $exists('next.config.mjs') || $exists('next.config.ts') || $exists('next.config.cjs');
            $hasNuxtConfig = $exists('nuxt.config.js') || $exists('nuxt.config.ts') || $exists('nuxt.config.mjs');
            $hasSvelteNode = isset($deps['@sveltejs/kit']) && (isset($deps['@sveltejs/adapter-node']) || str_contains($read('svelte.config.js').$read('svelte.config.ts'), 'adapter-node'));
            $hasAstroNode = isset($deps['astro']) && (isset($deps['@astrojs/node']) || str_contains($read('astro.config.mjs').$read('astro.config.ts').$read('astro.config.js'), '@astrojs/node'));
            $hasRemix = isset($deps['@remix-run/serve']) || isset($deps['@remix-run/node']) || isset($deps['@react-router/serve']);
            $hasVueMarkers = isset($deps['vue']) || isset($deps['@vitejs/plugin-vue']) || isset($deps['@vue/cli-service']) || $exists('vue.config.js') || $exists('vue.config.ts');
            $hasReactMarkers = isset($deps['react']) || isset($deps['react-dom']) || isset($deps['@vitejs/plugin-react']) || isset($deps['@vitejs/plugin-react-swc']) || isset($deps['react-scripts']);
            $frontendMarkers = ['vite', '@vitejs/plugin-react', '@vitejs/plugin-vue', 'react-scripts', '@vue/cli-service', 'vue', 'svelte', '@sveltejs/kit', 'astro', 'solid-js', '@angular/core'];
            $hasFrontendTool = false;
            foreach ($frontendMarkers as $marker) {
                if (isset($deps[$marker])) {
                    $hasFrontendTool = true;
                    break;
                }
            }

            if ($hasNextConfig || isset($deps['next'])) {
                $runtime = 'next';
                $framework = 'Next.js';
                $defaultPort = 3000;
                $healthPath = '/';
            } elseif ($hasNuxtConfig || isset($deps['nuxt'])) {
                $runtime = 'node';
                $framework = 'Nuxt';
                $defaultPort = 3000;
                $healthPath = '/';
            } elseif ($hasSvelteNode) {
                $runtime = 'node';
                $framework = 'SvelteKit (SSR)';
                $defaultPort = 3000;
                $healthPath = '/';
            } elseif ($hasAstroNode) {
                $runtime = 'node';
                $framework = 'Astro (SSR)';
                $defaultPort = 3000;
                $healthPath = '/';
            } elseif ($hasRemix) {
                $runtime = 'node';
                $framework = isset($deps['@react-router/serve']) ? 'React Router' : 'Remix';
                $defaultPort = 3000;
                $healthPath = '/';
            } elseif ($hasVueMarkers && ! $hasReactMarkers && ($hasBuild || isset($deps['vite']) || isset($deps['@vue/cli-service']))) {
                $runtime = 'vue';
                $framework = 'Vue.js';
                $defaultPort = 8080;
                $healthPath = '/';
            } elseif ($hasReactMarkers && ($hasBuild || isset($deps['vite']) || isset($deps['react-scripts']))) {
                $runtime = 'react';
                $framework = isset($deps['vite']) ? 'React (Vite)' : (isset($deps['react-scripts']) ? 'Create React App' : 'React');
                $defaultPort = 8080;
                $healthPath = '/';
            } elseif ($hasFrontendTool && ($hasBuild || isset($deps['vite']))) {
                $runtime = 'react';
                $framework = isset($deps['svelte']) ? 'Svelte' : (isset($deps['astro']) ? 'Astro' : (isset($deps['@angular/core']) ? 'Angular' : 'Vite SPA'));
                $defaultPort = 8080;
                $healthPath = '/';
            } else {
                $runtime = 'node';
                $defaultPort = 3000;
                $healthPath = '/';
                if (isset($deps['@nestjs/core'])) {
                    $framework = 'NestJS';
                } elseif (isset($deps['@strapi/strapi'])) {
                    $framework = 'Strapi';
                    $defaultPort = 1337;
                } elseif (isset($deps['@adonisjs/core'])) {
                    $framework = 'AdonisJS';
                    $defaultPort = 3333;
                } elseif (isset($deps['express'])) {
                    $framework = 'Express';
                } elseif (isset($deps['fastify'])) {
                    $framework = 'Fastify';
                } elseif (isset($deps['hono'])) {
                    $framework = 'Hono';
                } elseif (isset($deps['koa'])) {
                    $framework = 'Koa';
                } else {
                    $framework = 'Node.js';
                }
            }

            // package.json is frequently present only for asset tooling (Tailwind,
            // Sass, ...) on plain PHP or static HTML sites. Without a start script
            // and without any server entry file, keep the site on its real runtime
            // instead of trying to run `node server.js` on it.
            if ($runtime === 'node' && ! $hasStart && $this->existingNodeEntry($workspace, $main) === null
                && ($exists('composer.json') || $this->containsPhpFiles($workspace) || $exists('index.html'))) {
                $assetToolingOnly = true;
                $runtime = 'static';
                $packageManager = null;
                $hasBuild = null;
                $hasStart = null;
                $main = null;
                // Drop the package.json entries collected above; the real runtime detection below re-adds its own.
                $detectedFiles = [];
            }

            if (! $assetToolingOnly) {
                // Long-running chat/queue bots (Discord, Telegram, ...) usually have no
                // HTTP server. They must not be probed with an HTTP health check that
                // can never succeed; the deployer verifies process stability instead.
                $nodeWorkerLibraries = ['telegraf', 'grammy', 'node-telegram-bot-api', 'telegram', 'discord.js', '@discordjs/core', '@discordjs/voice', 'whatsapp-web.js', 'venom-bot', 'mineflayer', '@slack/bolt', 'slack-bolt'];
                $nodeWebLibraries = ['express', 'fastify', 'koa', 'hono', '@hapi/hapi', 'restify'];
                $hasWorkerLibrary = false;
                foreach ($nodeWorkerLibraries as $marker) {
                    if (isset($deps[$marker])) {
                        $hasWorkerLibrary = true;
                        break;
                    }
                }
                $hasWebLibrary = false;
                foreach ($nodeWebLibraries as $marker) {
                    if (isset($deps[$marker])) {
                        $hasWebLibrary = true;
                        break;
                    }
                }
                if ($runtime === 'node' && $hasWorkerLibrary && ! $hasWebLibrary) {
                    $isWorker = true;
                }
                if ($packageManager === 'pnpm') {
                    $installCommand = $exists('pnpm-lock.yaml') ? 'pnpm install --frozen-lockfile' : 'pnpm install';
                } elseif ($packageManager === 'yarn') {
                    $installCommand = $exists('yarn.lock') ? 'yarn install --frozen-lockfile' : 'yarn install';
                } else {
                    $installCommand = $exists('package-lock.json') ? 'npm ci' : 'npm install';
                }

                if ($runtime === 'next') {
                    $buildCommand = $hasBuild ? "{$packageManager} run build" : 'npx next build';
                    $nextConfigContent = $read('next.config.ts').$read('next.config.mjs').$read('next.config.js').$read('next.config.cjs');
                    $isStandalone = (bool) preg_match('/output\s*:\s*[\'"]standalone[\'"]/', $nextConfigContent);
                    if ($isStandalone) {
                        $startCommand = 'HOSTNAME=0.0.0.0 PORT={{PORT}} node .next/standalone/server.js';
                        $entrypoint = '.next/standalone/server.js';
                    } elseif ($hasStart) {
                        $startScript = (string) ($scripts['start'] ?? '');
                        if (preg_match('/(?:\s-p\b|--port\b|\$PORT|\$\{PORT\})/', $startScript)) {
                            $startCommand = "{$packageManager} run start";
                        } else {
                            $startCommand = "{$packageManager} run start -- -p {{PORT}} -H 0.0.0.0";
                        }
                        $entrypoint = '.next';
                    } else {
                        $startCommand = 'npx next start -p {{PORT}} -H 0.0.0.0';
                        $entrypoint = '.next';
                    }
                } elseif (in_array($runtime, ['react', 'vue'], true)) {
                    $buildCommand = $hasBuild ? "{$packageManager} run build" : 'npx vite build';
                    $outputDirectory = $this->detectNodeOutputDirectory($read, $deps, $isDir);
                } else {
                    $buildCommand = $hasBuild ? "{$packageManager} run build" : null;
                    if ($framework === 'Nuxt') {
                        $startCommand = $hasStart ? "{$packageManager} run start" : 'HOST=0.0.0.0 PORT={{PORT}} node .output/server/index.mjs';
                        $entrypoint = '.output/server/index.mjs';
                    } elseif ($framework === 'SvelteKit (SSR)') {
                        $startCommand = $hasStart ? "{$packageManager} run start" : 'HOST=0.0.0.0 PORT={{PORT}} node build/index.js';
                        $entrypoint = 'build/index.js';
                    } elseif ($framework === 'Astro (SSR)') {
                        $startCommand = $hasStart ? "{$packageManager} run start" : 'HOST=0.0.0.0 PORT={{PORT}} node ./dist/server/entry.mjs';
                        $entrypoint = 'dist/server/entry.mjs';
                    } elseif ($framework === 'Remix' || $framework === 'React Router') {
                        $startCommand = $hasStart
                            ? "{$packageManager} run start"
                            : (isset($deps['@react-router/serve']) ? 'npx react-router-serve ./build/server/index.js' : 'npx remix-serve ./build/server/index.js');
                        $entrypoint = 'build/server/index.js';
                    } elseif ($framework === 'AdonisJS') {
                        $startCommand = $hasStart ? "{$packageManager} run start" : 'node build/bin/server.js';
                        $entrypoint = 'build/bin/server.js';
                    } elseif (isset($deps['@nestjs/core']) && isset($scripts['start:prod']) && is_string($scripts['start:prod']) && trim($scripts['start:prod']) !== '') {
                        $startCommand = "{$packageManager} run start:prod";
                        $entrypoint = 'dist/main.js';
                    } elseif (isset($deps['@nestjs/core']) && ! $hasStart) {
                        $startCommand = 'node dist/main.js';
                        $entrypoint = 'dist/main.js';
                    } elseif ($hasStart) {
                        $startCommand = "{$packageManager} run start";
                        $entrypoint = $main;
                    } elseif (isset($scripts['serve']) && is_string($scripts['serve']) && trim($scripts['serve']) !== '') {
                        $startCommand = "{$packageManager} run serve";
                        $entrypoint = $main;
                    } elseif (isset($scripts['bot']) && is_string($scripts['bot']) && trim($scripts['bot']) !== '') {
                        $startCommand = "{$packageManager} run bot";
                        $entrypoint = $main;
                    } else {
                        $entry = $this->detectNodeEntry($workspace, $main, $read, $hasBuild);
                        $startCommand = 'node '.$entry;
                        $entrypoint = $entry;
                    }
                }
                if ($hasBuild) {
                    $detectedFiles[] = 'build script';
                }
                if ($hasStart) {
                    $detectedFiles[] = 'start script';
                }
            }
        }

        if (! $packageIsApp || $assetToolingOnly) {
            if ($exists('composer.json')) {
                $runtime = $exists('artisan') ? 'laravel' : 'php';
                $framework = $runtime === 'laravel' ? 'Laravel' : 'PHP';
                $defaultPort = 8080;
                $detectedFiles[] = 'composer.json';
                if ($exists('composer.lock')) {
                    $detectedFiles[] = 'composer.lock';
                }
                if ($exists('artisan')) {
                    $detectedFiles[] = 'artisan';
                }
                $composerJson = json_decode($read('composer.json'), true);
                $composerRequire = is_array($composerJson['require'] ?? null) ? $composerJson['require'] : [];
                $installCommand = $exists('composer.lock')
                    ? 'composer install --no-dev --no-interaction --prefer-dist --optimize-autoloader --no-scripts --ignore-platform-reqs'
                    : 'composer update --no-dev --no-interaction --prefer-dist --optimize-autoloader --no-scripts --ignore-platform-reqs';
                $outputDirectory = $exists('public/index.php') || $isDir('public') ? 'public' : '.';
                if ($runtime === 'laravel') {
                    $bootstrapApp = $read('bootstrap/app.php');
                    $healthPath = str_contains($bootstrapApp, '/up') || (isset($composerRequire['laravel/framework']) && preg_match('/\b(11|12)\b/', (string) $composerRequire['laravel/framework']))
                        ? '/up'
                        : '/';
                    if (isset($composerRequire['laravel/octane'])) {
                        $startCommand = 'php artisan octane:start --host=0.0.0.0 --port={{PORT}}';
                        $entrypoint = 'artisan (Octane)';
                    } else {
                        $entrypoint = 'public/index.php (PHP-FPM + Nginx)';
                    }
                } else {
                    $healthPath = '/';
                    $entrypoint = $exists('public/index.php') ? 'public/index.php' : 'index.php';
                }
            } elseif ($this->containsPhpFiles($workspace)) {
                $runtime = 'php';
                $framework = 'PHP';
                $defaultPort = 8080;
                $healthPath = '/';
                $outputDirectory = $isDir('public') ? 'public' : '.';
                $entry = $exists('public/index.php') ? 'public/index.php' : ($exists('index.php') ? 'index.php' : $this->firstPhpFile($workspace));
                if ($entry !== null) {
                    $detectedFiles[] = $entry;
                    $entrypoint = $entry;
                }
            } elseif ($exists('go.mod')) {
                $runtime = 'go';
                $framework = 'Go';
                $defaultPort = 8080;
                $healthPath = '/';
                $detectedFiles[] = 'go.mod';
                $installCommand = 'go mod download';
                $mainPackage = $this->detectGoMainPackage($workspace);
                $buildCommand = 'CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/app '.$mainPackage;
                $entrypoint = $mainPackage;
            } elseif ($exists('manage.py')) {
                $runtime = 'django';
                $framework = 'Django';
                $defaultPort = 8000;
                $healthPath = '/';
                $detectedFiles[] = 'manage.py';
                $installCommand = $this->pythonInstallCommand($exists);
                if ($exists('requirements.txt')) {
                    $detectedFiles[] = 'requirements.txt';
                } elseif ($exists('pyproject.toml')) {
                    $detectedFiles[] = 'pyproject.toml';
                }
                $module = $this->detectDjangoModule($workspace);
                $buildCommand = 'python manage.py collectstatic --noinput || true';
                $startCommand = "gunicorn {$module}:application --bind 0.0.0.0:{{PORT}} --workers 2 --timeout 120";
                $entrypoint = "{$module}:application";
                $outputDirectory = 'staticfiles';
            } else {
                $requirements = strtolower($read('requirements.txt').' '.$read('pyproject.toml').' '.$read('Pipfile').' '.$read('setup.py'));
                $pythonEntry = $this->detectPythonEntry($workspace, $read);
                $pythonMarker = $exists('requirements.txt') || $exists('pyproject.toml') || $exists('Pipfile') || $exists('setup.py')
                    || $pythonEntry !== null || $this->containsPythonFiles($workspace);

                if ($pythonMarker) {
                    $installCommand = $this->pythonInstallCommand($exists);
                    foreach (['requirements.txt', 'pyproject.toml', 'Pipfile', 'setup.py'] as $marker) {
                        if ($exists($marker)) {
                            $detectedFiles[] = $marker;
                            break;
                        }
                    }
                    $isFastApi = str_contains($requirements, 'fastapi') || ($pythonEntry['framework'] ?? null) === 'fastapi';
                    $isFlask = str_contains($requirements, 'flask') || ($pythonEntry['framework'] ?? null) === 'flask';
                    $isStreamlit = str_contains($requirements, 'streamlit');
                    $isGradio = str_contains($requirements, 'gradio');
                    $isStarlette = str_contains($requirements, 'starlette') || str_contains($requirements, 'litestar');

                    if (str_contains($requirements, 'django') && $pythonEntry === null) {
                        $runtime = 'django';
                        $framework = 'Django';
                        $defaultPort = 8000;
                        $healthPath = '/';
                        $module = $this->detectDjangoModule($workspace);
                        $startCommand = "gunicorn {$module}:application --bind 0.0.0.0:{{PORT}} --workers 2 --timeout 120";
                        $entrypoint = "{$module}:application";
                    } elseif ($isFastApi) {
                        $runtime = 'fastapi';
                        $framework = 'FastAPI';
                        $defaultPort = 8000;
                        $healthPath = '/docs';
                        $module = $pythonEntry['module'] ?? 'main';
                        $variable = $pythonEntry['variable'] ?? 'app';
                        $startCommand = "uvicorn {$module}:{$variable} --host 0.0.0.0 --port {{PORT}}";
                        $entrypoint = "{$module}:{$variable}";
                    } elseif ($isFlask) {
                        $runtime = 'flask';
                        $framework = 'Flask';
                        $defaultPort = 8000;
                        $healthPath = '/';
                        $module = $pythonEntry['module'] ?? 'app';
                        $variable = $pythonEntry['variable'] ?? 'app';
                        $startCommand = "gunicorn {$module}:{$variable} --bind 0.0.0.0:{{PORT}} --workers 2";
                        $entrypoint = "{$module}:{$variable}";
                    } elseif ($isStreamlit) {
                        $runtime = 'python';
                        $framework = 'Streamlit';
                        $defaultPort = 8501;
                        $healthPath = '/_stcore/health';
                        $entryFile = $pythonEntry['file'] ?? $this->firstExisting($exists, ['app.py', 'main.py', 'streamlit_app.py']) ?? 'app.py';
                        $startCommand = "streamlit run {$entryFile} --server.port {{PORT}} --server.address 0.0.0.0 --server.headless true";
                        $entrypoint = $entryFile;
                        $detectedFiles[] = $entryFile;
                    } elseif ($isGradio) {
                        $runtime = 'python';
                        $framework = 'Gradio';
                        $defaultPort = 7860;
                        $healthPath = '/';
                        $entryFile = $pythonEntry['file'] ?? $this->firstExisting($exists, ['app.py', 'main.py']) ?? 'app.py';
                        $startCommand = "GRADIO_SERVER_NAME=0.0.0.0 GRADIO_SERVER_PORT={{PORT}} python {$entryFile}";
                        $entrypoint = $entryFile;
                        $detectedFiles[] = $entryFile;
                    } elseif ($isStarlette && $pythonEntry !== null) {
                        $runtime = 'fastapi';
                        $framework = str_contains($requirements, 'litestar') ? 'Litestar' : 'Starlette';
                        $defaultPort = 8000;
                        $healthPath = '/';
                        $module = $pythonEntry['module'];
                        $variable = $pythonEntry['variable'];
                        $startCommand = "uvicorn {$module}:{$variable} --host 0.0.0.0 --port {{PORT}}";
                        $entrypoint = "{$module}:{$variable}";
                    } else {
                        $runtime = 'python';
                        $framework = 'Python';
                        $defaultPort = 8000;
                        $entryFile = $pythonEntry['file'] ?? $this->firstExisting($exists, ['main.py', 'app.py', 'server.py', 'run.py', 'bot.py', 'worker.py', 'src/main.py', 'src/bot.py']) ?? 'app.py';
                        $startCommand = 'python '.$entryFile;
                        $entrypoint = $entryFile;
                        $detectedFiles[] = $entryFile;
                        if ($this->pythonLooksLikeWorker($entryFile, $requirements, $read)) {
                            $isWorker = true;
                            $healthPath = '';
                        } else {
                            $healthPath = '/';
                        }
                    }
                } elseif ($exists('docker-compose.yml') || $exists('docker-compose.yaml') || $exists('compose.yml')) {
                    $runtime = 'docker_compose';
                    $framework = 'Docker Compose';
                    $composeFile = $exists('docker-compose.yml') ? 'docker-compose.yml' : ($exists('docker-compose.yaml') ? 'docker-compose.yaml' : 'compose.yml');
                    $detectedFiles[] = $composeFile;
                    $composeMeta = $this->inspectComposeFile($workspace.'/'.$composeFile);
                    $entrypoint = $composeMeta['service'];
                    $startCommand = $composeMeta['command'];
                    $defaultPort = $composeMeta['port'] ?? 3000;
                    $healthPath = '/';
                } elseif ($exists('Dockerfile')) {
                    $runtime = 'dockerfile';
                    $framework = 'Dockerfile';
                    $detectedFiles[] = 'Dockerfile';
                    $dfMeta = $this->inspectDockerfile($read('Dockerfile'));
                    $startCommand = $dfMeta['command'];
                    $defaultPort = $dfMeta['port'] ?? 3000;
                    $healthPath = '/';
                } elseif ($exists('index.html')) {
                    $runtime = 'static';
                    $framework = 'Static HTML';
                    $defaultPort = 8080;
                    $healthPath = '/';
                    $detectedFiles[] = 'index.html';
                    $outputDirectory = '.';
                } else {
                    $runtime = 'static';
                    $framework = 'Static';
                    $defaultPort = 8080;
                    $healthPath = '/';
                    $outputDirectory = '.';
                }
                }
            }

        if ($runtime === 'static') {
            $outputDirectory = $outputDirectory ?: '.';
        }

        // A Procfile is an explicit contract from the project; prefer its web/worker command.
        if ($procfileCommand !== null && $runtime !== 'dockerfile') {
            $startCommand = $procfileCommand['command'];
            if ($procfileCommand['type'] === 'worker' || $procfileCommand['type'] === 'bot') {
                $isWorker = true;
                $healthPath = '';
            }
            $detectedFiles[] = 'Procfile';
        }

        // Effective startup command is ALWAYS populated for display/preview across every runtime.
        $effectiveStartCommand = $startCommand ?: match ($runtime) {
            'laravel', 'php' => '/usr/local/bin/start-app.sh (PHP-FPM + Nginx)',
            'react', 'vue', 'static' => 'nginx -g "daemon off;"',
            'go' => '/usr/local/bin/app',
            'dockerfile' => 'Dockerfile CMD / ENTRYPOINT',
            'docker_compose' => 'docker compose up',
            default => null,
        };

        return [
            'runtime' => $runtime,
            'framework' => $framework,
            'package_manager' => $packageManager,
            'install_command' => $installCommand,
            'build_command' => $buildCommand,
            'start_command' => $startCommand,
            'effective_start_command' => $effectiveStartCommand,
            'output_directory' => $outputDirectory,
            'entrypoint' => $entrypoint,
            'default_port' => $defaultPort,
            'health_path' => $healthPath,
            'has_build_script' => $hasBuild,
            'has_start_script' => $hasStart,
            'main' => $main,
            'is_worker' => $isWorker,
            'detected_files' => array_values(array_unique($detectedFiles)),
            'commit_sha' => null,
        ];
    }

    /**
     * Quickly inspect a ZIP archive without extracting all files by reading only
     * manifest/config/entry files into a temporary directory and running detect().
     *
     * @return array<string, mixed>
     */
    public function detectFromZip(string $zipPath): array
    {
        $zip = new \ZipArchive();
        if ($zip->open($zipPath) !== true) {
            throw new OperationException('The uploaded file is not a readable ZIP archive.');
        }

        $tmp = sys_get_temp_dir().DIRECTORY_SEPARATOR.'cp-inspect-'.bin2hex(random_bytes(6));
        mkdir($tmp, 0775, true);

        $interestingRoot = [
            'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'tsconfig.json',
            'composer.json', 'composer.lock', 'artisan',
            'next.config.js', 'next.config.mjs', 'next.config.ts', 'next.config.cjs',
            'nuxt.config.js', 'nuxt.config.ts', 'nuxt.config.mjs',
            'svelte.config.js', 'svelte.config.ts', 'astro.config.mjs', 'astro.config.ts', 'astro.config.js',
            'vite.config.js', 'vite.config.ts', 'vite.config.mjs', 'vite.config.mts',
            'vue.config.js', 'vue.config.ts',
            'go.mod', 'manage.py', 'requirements.txt', 'pyproject.toml', 'pipfile', 'setup.py',
            'dockerfile', 'docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'procfile',
            'index.html', 'index.php', 'server.js', 'index.js', 'app.js', 'main.js', 'bot.js', 'worker.js',
            'index.ts', 'server.ts', 'bot.ts',
            'main.py', 'app.py', 'server.py', 'api.py', 'run.py', 'bot.py', 'streamlit_app.py',
        ];
        $interestingSub = [
            'public/index.php', 'bootstrap/app.php',
            'src/server.js', 'src/index.js', 'src/app.js', 'src/bot.js',
            'src/main.ts', 'src/server.ts', 'src/index.ts', 'src/app.ts', 'src/bot.ts',
            'dist/main.js', 'dist/server.js', 'dist/index.js',
            'src/main.py', 'src/app.py', 'src/bot.py', 'app/main.py', 'backend/main.py',
        ];

        try {
            // Detect single top-level wrapper folder (common in GitHub ZIPs and addFromString archives).
            $topEntries = [];
            $allHaveSubpath = true;
            for ($i = 0; $i < $zip->numFiles; $i++) {
                $name = ltrim(str_replace('\\', '/', (string) $zip->getNameIndex($i)), '/');
                if ($name === '' || str_starts_with($name, '__MACOSX/')) {
                    continue;
                }
                $first = explode('/', $name)[0] ?? '';
                if ($first !== '') {
                    $topEntries[$first] = true;
                }
                if (! str_contains($name, '/')) {
                    $allHaveSubpath = false;
                }
                if (count($topEntries) > 2) {
                    break;
                }
            }
            $prefix = '';
            if (count($topEntries) === 1 && $allHaveSubpath) {
                $prefix = ((string) array_key_first($topEntries)).'/';
            }

            for ($i = 0; $i < $zip->numFiles; $i++) {
                $rawName = (string) $zip->getNameIndex($i);
                $norm = ltrim(str_replace('\\', '/', $rawName), '/');
                if ($prefix !== '' && str_starts_with($norm, $prefix)) {
                    $norm = substr($norm, strlen($prefix));
                }
                if ($norm === '' || str_ends_with($norm, '/') || str_contains($norm, '..')) {
                    continue;
                }
                $lower = strtolower($norm);
                $isInteresting = in_array($lower, $interestingRoot, true)
                    || in_array($lower, $interestingSub, true)
                    || str_ends_with($lower, '/wsgi.py')
                    || (substr_count($lower, '/') === 0 && (str_ends_with($lower, '.go') || str_ends_with($lower, '.php') || str_ends_with($lower, '.py')));
                if (! $isInteresting) {
                    continue;
                }
                $stat = $zip->statIndex($i);
                // Skip huge files (> 512 KB) during manifest inspection.
                if (! $stat || (int) $stat['size'] > 524288) {
                    continue;
                }
                $target = $tmp.DIRECTORY_SEPARATOR.str_replace('/', DIRECTORY_SEPARATOR, $norm);
                if (! is_dir(dirname($target))) {
                    mkdir(dirname($target), 0775, true);
                }
                $contents = $zip->getFromIndex($i);
                if ($contents !== false) {
                    file_put_contents($target, $contents);
                }
            }

            $detected = $this->detect($tmp);
            $template = RuntimeTemplate::where('slug', $detected['runtime'])->first();
            if ($detected['default_port'] === null) {
                $detected['default_port'] = $template?->default_port ?? 3000;
            }
            if ($detected['health_path'] === null) {
                $detected['health_path'] = $template?->health_path ?? '/';
            }
            if ($detected['is_worker']) {
                $detected['health_path'] = '';
            }
            $detected['default_version'] = $template?->default_version;

            return $detected;
        } finally {
            $zip->close();
            \Illuminate\Support\Facades\File::deleteDirectory($tmp);
        }
    }

    /**
     * Detect long-running Python workers/bots that do not expose an HTTP server
     * (Telegram/Discord bots, queue consumers, schedulers, ...).
     */
    protected function pythonLooksLikeWorker(string $entryFile, string $requirements, callable $read): bool
    {
        $source = strtolower($read($entryFile));
        $evidence = $source.' '.$requirements;
        $workerLibraries = [
            'aiogram', 'python-telegram-bot', 'telegram.ext', 'from telegram import', 'telebot',
            'pytelegrambotapi', 'discord', 'nextcord', 'disnake', 'py-cord', 'pycord', 'hikari',
            'pyrogram', 'telethon', 'slack_bolt', 'slack_sdk', 'celery', 'dramatiq', 'apscheduler',
        ];
        foreach ($workerLibraries as $library) {
            if (str_contains($evidence, $library)) {
                return true;
            }
        }
        $basename = strtolower(basename($entryFile));
        if (! in_array($basename, ['bot.py', 'worker.py', 'consumer.py', 'scheduler.py', 'cron.py', 'daemon.py', 'listener.py'], true)) {
            return false;
        }
        foreach (['http.server', 'socketserver', 'aiohttp.web', 'uvicorn.run', 'from flask', 'from fastapi', 'starlette', 'tornado', 'bottle', 'werkzeug'] as $httpMarker) {
            if (str_contains($source, $httpMarker)) {
                return false;
            }
        }

        return true;
    }

    /** @return array{type: string, command: string}|null */
    protected function procfileCommand(string $contents): ?array
    {
        if (trim($contents) === '') {
            return null;
        }
        $fallback = null;
        foreach (preg_split('/\r\n|\r|\n/', $contents) ?: [] as $line) {
            if (preg_match('/^\s*(web|worker|bot)\s*:\s*(.+)$/i', $line, $match)) {
                $type = strtolower($match[1]);
                $command = trim($match[2]);
                if ($command === '') {
                    continue;
                }
                if ($type === 'web') {
                    return ['type' => 'web', 'command' => $command];
                }
                $fallback ??= ['type' => $type, 'command' => $command];
            }
        }

        return $fallback;
    }

    /** @return array{command: string|null, port: int|null} */
    protected function inspectDockerfile(string $contents): array
    {
        $port = null;
        $entrypoint = null;
        $cmd = null;
        foreach (preg_split('/\r\n|\r|\n/', $contents) ?: [] as $line) {
            $trimmed = trim($line);
            if ($trimmed === '' || str_starts_with($trimmed, '#')) {
                continue;
            }
            if (preg_match('/^EXPOSE\s+(\d{1,5})\b/i', $trimmed, $m)) {
                $candidate = (int) $m[1];
                if ($candidate >= 1 && $candidate <= 65535) {
                    $port = $candidate;
                }
            } elseif (preg_match('/^ENTRYPOINT\s+(.+)$/i', $trimmed, $m)) {
                $entrypoint = $this->parseDockerCommand($m[1]);
            } elseif (preg_match('/^CMD\s+(.+)$/i', $trimmed, $m)) {
                $cmd = $this->parseDockerCommand($m[1]);
            }
        }
        $combined = trim(($entrypoint ?? '').' '.($cmd ?? ''));

        return [
            'command' => $combined !== '' ? $combined : null,
            'port' => $port,
        ];
    }

    protected function parseDockerCommand(string $raw): string
    {
        $raw = trim($raw);
        if (str_starts_with($raw, '[')) {
            $decoded = json_decode($raw, true);
            if (is_array($decoded)) {
                return implode(' ', array_map(fn ($p) => (string) $p, $decoded));
            }
        }

        return $raw;
    }

    /** @return array{service: string|null, command: string|null, port: int|null} */
    protected function inspectComposeFile(string $path): array
    {
        try {
            $parsed = \Symfony\Component\Yaml\Yaml::parseFile($path);
            $services = is_array($parsed['services'] ?? null) ? $parsed['services'] : [];
            if ($services === []) {
                return ['service' => null, 'command' => null, 'port' => null];
            }
            $serviceName = (string) array_key_first($services);
            $def = is_array($services[$serviceName] ?? null) ? $services[$serviceName] : [];
            $cmd = null;
            if (isset($def['command'])) {
                $cmd = is_array($def['command']) ? implode(' ', $def['command']) : (string) $def['command'];
            }
            $port = null;
            foreach ((array) ($def['ports'] ?? []) as $p) {
                if (is_string($p) && preg_match('/:(\d{1,5})(?:\/|$)/', $p, $m)) {
                    $port = (int) $m[1];
                    break;
                } elseif (is_numeric($p)) {
                    $port = (int) $p;
                    break;
                }
            }

            return ['service' => $serviceName, 'command' => $cmd, 'port' => $port];
        } catch (\Throwable) {
            return ['service' => null, 'command' => null, 'port' => null];
        }
    }

    protected function pythonInstallCommand(callable $exists): ?string
    {
        if ($exists('requirements.txt')) {
            return 'pip install -r requirements.txt';
        }
        if ($exists('pyproject.toml')) {
            return 'pip install .';
        }
        if ($exists('Pipfile')) {
            return 'pip install pipenv && pipenv install --system --deploy';
        }
        if ($exists('setup.py')) {
            return 'pip install .';
        }

        return null;
    }

    protected function detectNodeEntry(string $workspace, ?string $main, ?callable $read = null, ?bool $hasBuild = null): string
    {
        $existing = $this->existingNodeEntry($workspace, $main);
        if ($existing !== null) {
            return $existing;
        }
        // TypeScript project with a build script: infer compiled JS output in outDir (e.g. dist/index.js).
        if ($hasBuild && is_file($workspace.'/tsconfig.json')) {
            $tsconfig = $read ? $read('tsconfig.json') : (string) @file_get_contents($workspace.'/tsconfig.json');
            $outDir = 'dist';
            if (preg_match('/"outDir"\s*:\s*"([^"]+)"/', $tsconfig, $m)) {
                $cleanOut = trim(str_replace('\\', '/', $m[1]), './');
                if ($cleanOut !== '' && ! str_contains($cleanOut, '..') && preg_match('/^[a-zA-Z0-9._\/-]+$/', $cleanOut)) {
                    $outDir = $cleanOut;
                }
            }
            foreach (['src/main.ts', 'src/server.ts', 'src/index.ts', 'src/app.ts', 'src/bot.ts', 'index.ts', 'server.ts', 'bot.ts'] as $tsEntry) {
                if (is_file($workspace.'/'.$tsEntry)) {
                    $base = preg_replace('/\.ts$/', '.js', basename($tsEntry));

                    return $outDir.'/'.$base;
                }
            }
        }

        return $this->safeNodeMain($main) ?? 'server.js';
    }

    /** Return the first Node entry file that actually exists in the workspace, if any. */
    protected function existingNodeEntry(string $workspace, ?string $main): ?string
    {
        $candidates = [];
        if (($safeMain = $this->safeNodeMain($main)) !== null) {
            $candidates[] = $safeMain;
        }
        array_push(
            $candidates,
            'server.js', 'index.js', 'app.js', 'main.js', 'bot.js', 'worker.js',
            'dist/main.js', 'dist/server.js', 'dist/index.js', 'dist/app.js', 'dist/bot.js',
            'build/server.js', 'build/index.js',
            'src/server.js', 'src/index.js', 'src/app.js', 'src/bot.js',
        );
        foreach ($candidates as $candidate) {
            if (is_file($workspace.'/'.$candidate)) {
                return $candidate;
            }
        }

        return null;
    }

    protected function safeNodeMain(?string $main): ?string
    {
        return $main !== null && preg_match('/^[a-zA-Z0-9._\/-]+$/', $main) && ! str_contains($main, '..') ? $main : null;
    }

    protected function detectNodeOutputDirectory(callable $read, array $deps, callable $isDir): string
    {
        foreach (['vite.config.ts', 'vite.config.js', 'vite.config.mjs', 'vite.config.mts'] as $config) {
            $contents = $read($config);
            if ($contents !== '' && preg_match('/outDir\s*:\s*[\'"]([^\'"]+)[\'"]/', $contents, $match)) {
                $out = trim(str_replace('\\', '/', $match[1]), './');
                if ($out !== '' && ! str_contains($out, '..') && preg_match('/^[a-zA-Z0-9._\/-]+$/', $out)) {
                    return $out;
                }
            }
        }
        foreach (['dist', 'build', 'out'] as $dir) {
            if ($isDir($dir)) {
                return $dir;
            }
        }
        if (isset($deps['react-scripts']) && ! isset($deps['vite'])) {
            return 'build';
        }

        return 'dist';
    }

    protected function detectGoMainPackage(string $workspace): string
    {
        if (is_dir($workspace.'/cmd')) {
            $entries = @scandir($workspace.'/cmd') ?: [];
            foreach ($entries as $entry) {
                if ($entry === '.' || $entry === '..') {
                    continue;
                }
                if (is_dir($workspace.'/cmd/'.$entry) && glob($workspace.'/cmd/'.$entry.'/*.go')) {
                    return './cmd/'.$entry;
                }
            }
        }
        foreach (glob($workspace.'/*.go') ?: [] as $file) {
            if (preg_match('/^\s*package\s+main\b/m', (string) @file_get_contents($file))) {
                return '.';
            }
        }
        foreach (glob($workspace.'/*', GLOB_ONLYDIR) ?: [] as $dir) {
            $name = basename($dir);
            if (in_array($name, ['vendor', '.git', 'node_modules', 'testdata'], true)) {
                continue;
            }
            foreach (glob($dir.'/*.go') ?: [] as $file) {
                if (preg_match('/^\s*package\s+main\b/m', (string) @file_get_contents($file))) {
                    return './'.$name;
                }
            }
        }

        return '.';
    }

    protected function detectDjangoModule(string $workspace): string
    {
        $candidates = [];
        $walk = function (string $dir, int $depth) use (&$walk, &$candidates, $workspace): void {
            if ($depth > 4) {
                return;
            }
            $entries = @scandir($dir) ?: [];
            foreach ($entries as $entry) {
                if ($entry === '.' || $entry === '..' || in_array($entry, ['node_modules', 'vendor', '.git', '.venv', 'venv', 'env', '__pycache__'], true)) {
                    continue;
                }
                $full = $dir.DIRECTORY_SEPARATOR.$entry;
                if (is_file($full) && $entry === 'wsgi.py') {
                    $relative = str_replace('\\', '/', substr($full, strlen($workspace) + 1));
                    $module = str_replace('/', '.', preg_replace('/\.py$/', '', $relative));
                    $candidates[] = $module;
                } elseif (is_dir($full)) {
                    $walk($full, $depth + 1);
                }
            }
        };
        $walk($workspace, 0);
        sort($candidates);

        return $candidates[0] ?? 'config.wsgi';
    }

    protected function containsPythonFiles(string $workspace): bool
    {
        foreach (glob($workspace.'/*.py') ?: [] as $file) {
            if (is_file($file)) {
                return true;
            }
        }

        return false;
    }

    protected function containsPhpFiles(string $workspace): bool
    {
        return $this->firstPhpFile($workspace) !== null;
    }

    protected function firstPhpFile(string $workspace): ?string
    {
        foreach (['public/index.php', 'index.php'] as $candidate) {
            if (is_file($workspace.'/'.$candidate)) {
                return $candidate;
            }
        }
        foreach (glob($workspace.'/*.php') ?: [] as $file) {
            if (is_file($file)) {
                return basename($file);
            }
        }
        foreach (glob($workspace.'/src/*.php') ?: [] as $file) {
            if (is_file($file)) {
                return 'src/'.basename($file);
            }
        }

        return null;
    }

    /** @return array{file: string, module: string, variable: string, framework: string|null}|null */
    protected function detectPythonEntry(string $workspace, callable $read): ?array
    {
        $candidates = [
            'main.py', 'app.py', 'server.py', 'api.py', 'run.py', 'application.py', 'bot.py', 'asgi.py', 'wsgi.py',
            'src/main.py', 'src/app.py', 'app/main.py', 'backend/main.py', 'backend/app.py',
        ];
        $fallback = null;
        foreach ($candidates as $file) {
            if (! is_file($workspace.'/'.$file)) {
                continue;
            }
            $contents = $read($file);
            $framework = null;
            if (preg_match('/\bFastAPI\s*\(/', $contents) || preg_match('/from\s+fastapi\s+import|import\s+fastapi\b/', $contents)) {
                $framework = 'fastapi';
            } elseif (preg_match('/\bFlask\s*\(/', $contents) || preg_match('/from\s+flask\s+import|import\s+flask\b/', $contents)) {
                $framework = 'flask';
            }
            $variable = 'app';
            if (preg_match('/^([A-Za-z_][A-Za-z0-9_]*)\s*(?::\s*[^=\n]+)?=\s*(?:fastapi\.)?(?:FastAPI|Flask)\s*\(/m', $contents, $match)) {
                $variable = $match[1];
            } elseif ($framework === 'flask' && preg_match('/^def\s+create_app\s*\(/m', $contents)) {
                $variable = 'create_app()';
            } elseif (preg_match('/^application\s*=/m', $contents)) {
                $variable = 'application';
            }
            $module = str_replace('/', '.', preg_replace('/\.py$/', '', $file));
            $info = ['file' => $file, 'module' => $module, 'variable' => $variable, 'framework' => $framework];
            if ($framework !== null) {
                return $info;
            }
            if ($fallback === null) {
                $fallback = $info;
            }
        }

        return $fallback;
    }

    protected function firstExisting(callable $exists, array $files): ?string
    {
        foreach ($files as $file) {
            if ($exists($file)) {
                return $file;
            }
        }

        return null;
    }

    public function resolveRuntime(Project $project, array $detected): string
    {
        $projectRuntime = $project->runtime ?: 'auto';
        if ($projectRuntime !== 'auto') {
            return $projectRuntime;
        }
        if (in_array($project->deployment_method, ['dockerfile'], true)) {
            return 'dockerfile';
        }
        if (in_array($project->deployment_method, ['docker_compose'], true)) {
            return 'docker_compose';
        }
        if (in_array($project->deployment_method, ['image'], true)) {
            return 'image';
        }

        return $detected['runtime'] ?? 'static';
    }

    public function explicitStartCommand(Project $project): ?string
    {
        $config = $project->build_config ?? [];
        $command = $project->start_command ?: ($config['start_command'] ?? null);

        return is_string($command) && trim($command) !== '' ? trim($command) : null;
    }

    protected function detectedValue(string $runtime, ?array $detected, string $key): ?string
    {
        if (! is_array($detected)) {
            return null;
        }
        $detectedRuntime = $detected['runtime'] ?? null;
        if (is_string($detectedRuntime) && $detectedRuntime !== '' && $detectedRuntime !== $runtime) {
            return null;
        }
        $value = $detected[$key] ?? null;

        return is_string($value) && trim($value) !== '' ? trim($value) : null;
    }

    /**
     * Resolve the startup command (executed through /bin/sh inside the isolated
     * container). Returns null to let the image's own CMD run.
     */
    public function resolveStartCommand(Project $project, string $runtime, ?array $detected = null): ?string
    {
        $port = (int) ($project->port ?: 3000);
        $config = $project->build_config ?? [];
        $template = RuntimeTemplate::where('slug', $runtime)->first();
        $baseRuntime = self::baseRuntime($runtime, $template);
        $isBot = self::isBotRuntime($runtime, $template);
        $explicit = $this->explicitStartCommand($project);
        if ($explicit !== null) {
            return $this->sanitizeCommand(str_replace('{{PORT}}', (string) $port, $explicit));
        }
        if (in_array($baseRuntime, ['laravel', 'php', 'react', 'vue', 'static', 'go', 'dockerfile', 'docker_compose', 'image'], true)) {
            // Allow Laravel Octane auto-detected start command if present.
            if ($baseRuntime === 'laravel') {
                $detectedStart = $this->detectedValue($baseRuntime, $detected, 'start_command');
                if ($detectedStart !== null) {
                    return $this->sanitizeCommand(str_replace(['{{PORT}}', '${PORT}'], (string) $port, $detectedStart));
                }
            }

            return null;
        }

        // Commands inferred from the project files by RuntimeService::detect().
        // Bot presets reuse the detection of their base language runtime.
        $detectedStart = $this->detectedValue($baseRuntime, $detected, 'start_command');
        if ($detectedStart !== null) {
            return $this->sanitizeCommand(str_replace(['{{PORT}}', '${PORT}'], (string) $port, $detectedStart));
        }

        $pm = $detected['package_manager'] ?? ($config['package_manager'] ?? null);
        if (! in_array($pm, ['npm', 'pnpm', 'yarn'], true)) {
            $pm = 'npm';
        }

        if ($baseRuntime === 'next') {
            return "{$pm} run start -- -p {$port} -H 0.0.0.0";
        }
        if ($baseRuntime === 'node') {
            // A bot preset whose source could not be inspected (for example an
            // empty repository) falls back to the template's default entrypoint.
            if ($isBot && ($detected['runtime'] ?? null) !== 'node') {
                $fallback = $template?->start_command;
                if (is_string($fallback) && trim($fallback) !== '') {
                    return $this->sanitizeCommand(str_replace(['{{PORT}}', '${PORT}'], (string) $port, trim($fallback)));
                }
            }
            if (($detected['has_start_script'] ?? true) === false) {
                $main = (string) ($detected['main'] ?? 'server.js');
                if (! preg_match('/^[a-zA-Z0-9._\/-]+$/', $main) || str_contains($main, '..')) {
                    $main = 'server.js';
                }

                return 'node '.$main;
            }

            return "{$pm} run start";
        }

        $default = $template?->start_command;
        if (! is_string($default) || trim($default) === '') {
            return null;
        }
        $default = str_replace('npm', $pm, $default);

        return $this->sanitizeCommand(str_replace(['{{PORT}}', '${PORT}'], (string) $port, $default));
    }

    public function sanitizeCommand(string $command, int $maxLength = 4000): string
    {
        $command = trim($command);
        if ($command === '' || strlen($command) > $maxLength) {
            throw new OperationException('Start/build command is empty or too long');
        }
        if (preg_match('/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/', $command) || str_contains($command, "\n") || str_contains($command, "\r")) {
            throw new OperationException('Commands must be a single line without control characters');
        }

        return $command;
    }

    /**
     * Render the runtime Dockerfile and support files into the build workspace.
     *
     * @return array{dockerfile: string, dockerfile_relative: string, runtime: string, version: string, support_files: string[]}
     */
    public function render(Project $project, string $runtime, string $workspace, array $detected = []): array
    {
        $template = RuntimeTemplate::where('slug', $runtime)->first();
        if (! $template) {
            throw new OperationException("Runtime template [{$runtime}] is not installed. Run the database seeder or create a custom template.");
        }
        if (in_array($runtime, ['dockerfile', 'docker_compose', 'image'], true) || ! $template->dockerfile) {
            throw new OperationException("Runtime [{$runtime}] does not use a generated Dockerfile.");
        }
        $addonIds = $project->addonIds();
        if ($addonIds !== [] && ! AddonService::supportsRuntime($runtime, $template)) {
            throw new OperationException("Add-ons are not available for the [{$runtime}] runtime. Use a bot or server runtime such as Node.js, Python, PHP or Go, or remove the add-ons.");
        }

        $config = $project->build_config ?? [];
        $baseRuntime = self::baseRuntime($runtime, $template);
        $port = (int) ($project->port ?: $template->default_port ?: 3000);
        $version = $this->sanitizeVersion((string) ($project->runtime_version ?: $template->default_version ?: 'latest'));
        $pm = $detected['package_manager'] ?? ($config['package_manager'] ?? 'npm');
        if (! in_array($pm, ['npm', 'pnpm', 'yarn'], true)) {
            $pm = 'npm';
        }

        $buildSteps = $this->buildSteps($baseRuntime, $template, $config, $pm, $detected);
        $detectedOutput = $this->detectedValue($baseRuntime, $detected, 'output_directory');
        $outputDir = $this->sanitizeRelativeDirectory((string) ($config['output_directory'] ?? $detectedOutput ?? $template->config['output_directory'] ?? 'dist'));

        $extraInstall = match ($baseRuntime) {
            'django', 'flask' => 'RUN pip install --no-cache-dir gunicorn',
            'fastapi' => 'RUN pip install --no-cache-dir "uvicorn[standard]"',
            default => '',
        };

        $installSteps = '';
        $installAfterCopy = '';
        if (in_array($baseRuntime, ['python', 'django', 'fastapi', 'flask'], true)) {
            if (is_file($workspace.'/requirements.txt')) {
                $installSteps = "COPY requirements.txt ./\nRUN pip install --no-cache-dir -r requirements.txt";
            } elseif (is_file($workspace.'/Pipfile')) {
                $installSteps = "COPY Pipfile ./\nRUN pip install --no-cache-dir pipenv && pipenv install --system --deploy";
            } elseif (is_file($workspace.'/pyproject.toml')) {
                $installAfterCopy = 'RUN pip install --no-cache-dir .';
            } elseif (is_file($workspace.'/setup.py')) {
                $installAfterCopy = 'RUN pip install --no-cache-dir .';
            }
        }

        $composerCopy = '';
        if (in_array($baseRuntime, ['laravel', 'php'], true) && is_file($workspace.'/composer.json')) {
            $composerCopy = 'COPY composer.json composer.lock* ./';
        }

        $replacements = [
            '{{PHP_VERSION}}' => $version,
            '{{NODE_VERSION}}' => $version,
            '{{PYTHON_VERSION}}' => $version,
            '{{GO_VERSION}}' => $version,
            '{{PORT}}' => (string) $port,
            '{{BUILD_COMMAND}}' => $buildSteps ?? 'true',
            '{{BUILD_STEPS}}' => $buildSteps ? 'RUN '.$buildSteps : '',
            '{{EXTRA_INSTALL}}' => $extraInstall,
            '{{INSTALL_STEPS}}' => $installSteps,
            '{{INSTALL_AFTER_COPY}}' => $installAfterCopy,
            '{{COMPOSER_COPY}}' => $composerCopy,
            '{{OUTPUT_DIR}}' => $outputDir,
        ];
        $dockerfile = strtr($template->dockerfile, $replacements);
        if (str_contains($dockerfile, '{{')) {
            throw new OperationException('Runtime template contains unresolved placeholders');
        }

        // Laravel full-stack auto-build: when package.json defines a "build" script (Vite/Mix)
        // and build_assets is not explicitly disabled, build frontend assets in an isolated Node
        // stage and copy public/build into the PHP runtime image.
        if ($baseRuntime === 'laravel' && ($config['build_assets'] ?? true) !== false && is_file($workspace.'/package.json')) {
            $pkg = json_decode((string) @file_get_contents($workspace.'/package.json'), true);
            $hasAssetBuild = is_array($pkg) && isset($pkg['scripts']['build']) && is_string($pkg['scripts']['build']) && trim($pkg['scripts']['build']) !== '';
            if ($hasAssetBuild && ! str_contains($dockerfile, 'AS assets')) {
                $assetPm = is_file($workspace.'/pnpm-lock.yaml') ? 'pnpm' : (is_file($workspace.'/yarn.lock') ? 'yarn' : 'npm');
                $assetInstall = match ($assetPm) {
                    'pnpm' => 'npm install -g pnpm && (pnpm install --frozen-lockfile || pnpm install)',
                    'yarn' => 'npm install -g yarn && (yarn install --frozen-lockfile || yarn install)',
                    default => is_file($workspace.'/package-lock.json') ? '(npm ci || npm install)' : 'npm install',
                };
                $hasVendorStage = (bool) preg_match('/^FROM\s+[^\r\n]+\bAS\s+vendor\b/mi', $dockerfile, $vendorMatch, PREG_OFFSET_CAPTURE);
                $vendorCopyLine = $hasVendorStage ? "\nCOPY --from=vendor /app/vendor ./vendor" : '';
                $assetsStage = <<<DOCKER
FROM node:22-alpine AS assets
WORKDIR /assets
COPY package*.json pnpm-lock.yaml* yarn.lock* .npmrc* ./
RUN {$assetInstall}
COPY . .{$vendorCopyLine}
RUN {$assetPm} run build && mkdir -p /assets/public/build
DOCKER;
                // Copy built assets into the PHP runtime stage BEFORE inserting the assets stage
                // so the replacement only targets the runtime stage and not the assets stage itself.
                $dockerfile = str_replace(
                    'COPY --from=vendor /app/vendor ./vendor',
                    "COPY --from=vendor /app/vendor ./vendor\nCOPY --from=assets /assets/public/build ./public/build",
                    $dockerfile,
                );
                // Place the assets stage after the Composer vendor stage (before the PHP runtime stage)
                // so Vite/Tailwind/Filament builds can resolve imports from ./vendor.
                $inserted = false;
                if ($hasVendorStage) {
                    $afterVendor = $vendorMatch[0][1] + strlen($vendorMatch[0][0]);
                    if (preg_match('/\r?\nFROM\s+/i', $dockerfile, $nextFrom, PREG_OFFSET_CAPTURE, $afterVendor)) {
                        $before = rtrim(substr($dockerfile, 0, $nextFrom[0][1]));
                        $after = ltrim(substr($dockerfile, $nextFrom[0][1]));
                        $dockerfile = $before."\n\n".$assetsStage."\n\n".$after;
                        $inserted = true;
                    }
                }
                if (! $inserted) {
                    $dockerfile = $assetsStage."\n\n".$dockerfile;
                }
            }
        }
        if ($addonIds !== []) {
            $dockerfile = app(AddonService::class)->injectIntoDockerfile($dockerfile, $addonIds);
        }

        $supportFiles = [];
        $realWorkspace = realpath($workspace);
        if ($realWorkspace === false) {
            throw new OperationException('Build workspace directory does not exist.');
        }
        $panelDir = $workspace.'/.cloud-panel';
        if (is_link($panelDir)) {
            @unlink($panelDir);
        }
        if (! is_dir($panelDir) && ! mkdir($panelDir, 0775, true) && ! is_dir($panelDir)) {
            throw new OperationException('Unable to create build support directory');
        }
        $realPanelDir = realpath($panelDir);
        if ($realPanelDir === false || ! str_starts_with($realPanelDir, $realWorkspace.DIRECTORY_SEPARATOR)) {
            throw new OperationException('Build support directory escapes workspace.');
        }
        $put = function (string $relative, string $contents, bool $executable = false) use ($workspace, $realWorkspace, &$supportFiles): void {
            $target = $workspace.'/'.$relative;
            if (is_link($target)) {
                @unlink($target);
            }
            if (! is_dir(dirname($target))) {
                mkdir(dirname($target), 0775, true);
            }
            $realParent = realpath(dirname($target));
            if ($realParent === false || ($realParent !== $realWorkspace && ! str_starts_with($realParent, $realWorkspace.DIRECTORY_SEPARATOR))) {
                throw new OperationException("Support file path [{$relative}] escapes workspace.");
            }
            file_put_contents($target, $contents);
            if ($executable) {
                @chmod($target, 0755);
            }
            $supportFiles[] = $relative;
        };

        $customNginx = is_string($config['custom_nginx_config'] ?? null) ? trim($config['custom_nginx_config']) : '';
        if (in_array($baseRuntime, ['laravel', 'php'], true)) {
            $public = $baseRuntime === 'laravel' || $this->workspaceHasPublicDir($workspace);
            $put('.cloud-panel/nginx-app.conf', $this->nginxAppConfig($public, $port, $customNginx !== '' ? $customNginx : null));
            $put('.cloud-panel/start-app.sh', $this->startAppScript(), true);
        }
        if (in_array($baseRuntime, ['react', 'vue', 'static'], true)) {
            $put('.cloud-panel/nginx-static.conf', $this->nginxStaticConfig(in_array($baseRuntime, ['react', 'vue'], true) || (bool) ($config['spa_fallback'] ?? false), $port, $customNginx !== '' ? $customNginx : null));
        }

        $dockerfileRelative = '.cloud-panel/Dockerfile';
        $put($dockerfileRelative, $dockerfile);

        return [
            'dockerfile' => $dockerfile,
            'dockerfile_relative' => $dockerfileRelative,
            'runtime' => $runtime,
            'version' => $version,
            'addons' => $addonIds,
            'addon_names' => AddonService::labels($addonIds),
            'support_files' => $supportFiles,
        ];
    }

    protected function buildSteps(string $runtime, RuntimeTemplate $template, array $config, string $pm, array $detected): ?string
    {
        $explicit = isset($config['build_command']) && is_string($config['build_command']) && trim($config['build_command']) !== ''
            ? trim($config['build_command']) : null;
        $detectedBuild = $this->detectedValue($runtime, $detected, 'build_command');

        if ($runtime === 'node') {
            if ($explicit !== null) {
                return $this->sanitizeCommand($explicit);
            }
            if ($detectedBuild !== null) {
                return $this->sanitizeCommand($detectedBuild);
            }

            return ($detected['has_build_script'] ?? false) ? "{$pm} run build" : null;
        }
        if (in_array($runtime, ['next', 'react', 'vue'], true)) {
            if ($explicit !== null) {
                return $this->sanitizeCommand($explicit);
            }
            if ($detectedBuild !== null) {
                return $this->sanitizeCommand($detectedBuild);
            }

            return "{$pm} run build";
        }
        if ($explicit !== null) {
            return $this->sanitizeCommand($explicit);
        }
        if ($detectedBuild !== null) {
            return $this->sanitizeCommand($detectedBuild);
        }
        if ($runtime === 'go') {
            $default = $template->config['build_command'] ?? 'CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/app .';

            return $this->sanitizeCommand((string) $default);
        }
        if ($runtime === 'django') {
            return 'python manage.py collectstatic --noinput || true';
        }
        if (is_string($template->build_command) && trim($template->build_command) !== '') {
            return $this->sanitizeCommand($template->build_command);
        }

        return null;
    }

    protected function sanitizeVersion(string $version): string
    {
        if (! preg_match('/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/', $version)) {
            throw new OperationException('Invalid runtime version');
        }

        return $version;
    }

    protected function sanitizeRelativeDirectory(string $path): string
    {
        $path = trim(str_replace('\\', '/', $path), '/');
        if ($path === '' || $path === '.') {
            return '.';
        }
        if (str_contains($path, '..') || ! preg_match('/^[a-zA-Z0-9._\/-]+$/', $path)) {
            throw new OperationException('Invalid build output directory');
        }

        return $path;
    }

    protected function workspaceHasPublicDir(string $workspace): bool
    {
        return is_dir($workspace.'/public');
    }

    /**
     * Normalize a user-supplied custom Nginx server block (including CloudPanel
     * templates with {{root}}, {{ssl_certificate}}, listen 80/443, etc.) so it
     * runs cleanly behind Traefik on the container's internal HTTP port.
     */
    protected function adaptCustomNginxServerBlock(string $raw, string $root, int $port): string
    {
        $clean = str_replace(["\0", "\r\n", "\r"], ['', "\n", "\n"], trim($raw));
        // Substitute supported placeholders and drop edge-only CloudPanel placeholders (Traefik terminates TLS).
        $clean = str_replace([
            '{{PORT}}',
            '{{port}}',
            '{{ROOT}}',
            '{{root}}',
            '{{ssl_certificate_key}}',
            '{{ssl_certificate}}',
            '{{nginx_access_log}}',
            '{{nginx_error_log}}',
            '{{settings}}',
        ], [
            (string) $port,
            (string) $port,
            "root {$root};",
            "root {$root};",
            '',
            '',
            '',
            '',
            '',
        ], $clean);

        // Strip TLS listen directives and HTTP->HTTPS scheme rewrites inside the container (Traefik handles TLS).
        $clean = (string) preg_replace('/^[ \t]*listen[ \t]+(?:\[::\]:)?443\b[^;\n]*;[ \t]*\n?/mi', '', $clean);
        $clean = (string) preg_replace('/^[ \t]*if\s*\(\s*\$scheme\s*!=\s*["\']?https["\']?\s*\)\s*\{[^}]*\}[ \t]*\n?/mi', '', $clean);

        // Rewrite `listen 80;` / `listen [::]:80;` to the container's listening port.
        if (! preg_match('/\blisten\s+(?:\[::\]:)?'.preg_quote((string) $port, '/').'\b/', $clean)) {
            $clean = (string) preg_replace('/^([ \t]*listen[ \t]+)80(\b[^;\n]*;)/mi', '${1}'.$port.'${2}', $clean);
            $clean = (string) preg_replace('/^([ \t]*listen[ \t]+\[::\]:)80(\b[^;\n]*;)/mi', '${1}'.$port.'${2}', $clean);
        }

        // Collapse excessive blank lines left after stripping edge directives.
        $clean = (string) preg_replace("/\n{3,}/", "\n\n", $clean);

        return trim($clean)."\n";
    }

    protected function indentNginxBlock(string $snippet, int $spaces = 4): string
    {
        $prefix = str_repeat(' ', $spaces);
        $lines = explode("\n", str_replace(["\0", "\r\n", "\r"], ['', "\n", "\n"], trim($snippet)));

        return implode("\n", array_map(fn (string $l) => trim($l) === '' ? '' : $prefix.$l, $lines));
    }

    protected function nginxAppConfig(bool $publicRoot, int $port = 8080, ?string $customNginx = null): string
    {
        $root = $publicRoot ? '/var/www/html/public' : '/var/www/html';
        $tryFiles = $publicRoot ? '$uri $uri/ /index.php?$query_string' : '$uri $uri/ =404';
        $custom = is_string($customNginx) ? trim($customNginx) : '';

        if ($custom !== '' && preg_match('/\bhttp\s*\{/i', $custom)) {
            return $this->adaptCustomNginxServerBlock($custom, $root, $port);
        }

        if ($custom !== '' && preg_match('/\bserver\s*\{/i', $custom)) {
            $serverBlock = $this->indentNginxBlock($this->adaptCustomNginxServerBlock($custom, $root, $port), 4);

            return <<<NGINX
worker_processes auto;
error_log /dev/stderr warn;
pid /tmp/nginx.pid;

events {
    worker_connections 1024;
}

http {
    include /etc/nginx/mime.types;
    default_type application/octet-stream;
    access_log /dev/stdout;
    client_max_body_size 64m;
    sendfile on;
    keepalive_timeout 65;
    server_tokens off;

{$serverBlock}
}
NGINX;
        }

        $extraLocations = $custom !== '' ? "\n".$this->indentNginxBlock($custom, 8)."\n" : '';

        return <<<NGINX
worker_processes auto;
error_log /dev/stderr warn;
pid /tmp/nginx.pid;

events {
    worker_connections 1024;
}

http {
    include /etc/nginx/mime.types;
    default_type application/octet-stream;
    access_log /dev/stdout;
    client_max_body_size 64m;
    sendfile on;
    keepalive_timeout 65;
    server_tokens off;

    map \$http_x_forwarded_proto \$fastcgi_https {
        default \$https;
        https on;
    }

    server {
        listen {$port};
        server_name _;
        root {$root};
        index index.php index.html index.htm;
{$extraLocations}
        location / {
            try_files {$tryFiles};
        }

        location ~ \.php$ {
            fastcgi_pass 127.0.0.1:9000;
            fastcgi_index index.php;
            include fastcgi_params;
            fastcgi_param SCRIPT_FILENAME \$document_root\$fastcgi_script_name;
            fastcgi_param HTTPS \$fastcgi_https;
            fastcgi_param HTTP_X_FORWARDED_PROTO \$http_x_forwarded_proto;
            fastcgi_param HTTP_PROXY "";
            fastcgi_read_timeout 120s;
        }

        location ~ /\.(?!well-known).* {
            deny all;
        }
    }
}
NGINX;
    }

    protected function nginxStaticConfig(bool $spa, int $port = 8080, ?string $customNginx = null): string
    {
        $root = '/usr/share/nginx/html';
        $tryFiles = $spa ? '$uri $uri/ /index.html' : '$uri $uri.html $uri/ =404';
        $custom = is_string($customNginx) ? trim($customNginx) : '';

        if ($custom !== '' && preg_match('/\bserver\s*\{/i', $custom)) {
            return $this->adaptCustomNginxServerBlock($custom, $root, $port);
        }

        $extraLocations = $custom !== '' ? "\n".$this->indentNginxBlock($custom, 4)."\n" : '';

        return <<<NGINX
server {
    listen {$port};
    listen [::]:{$port};
    server_name _;
    root {$root};
    index index.html;
    server_tokens off;
    client_max_body_size 64m;
{$extraLocations}
    location / {
        try_files {$tryFiles};
    }

    location ~* \.(?:js|css|png|jpg|jpeg|gif|ico|svg|webp|woff2?)$ {
        expires 7d;
        access_log off;
        try_files \$uri =404;
    }

    location ~ /\.(?!well-known).* {
        deny all;
    }
}
NGINX;
    }

    protected function startAppScript(): string
    {
        return <<<'SH'
#!/bin/sh
set -eu
cd /var/www/html

mkdir -p storage/framework/cache storage/framework/sessions storage/framework/views storage/logs bootstrap/cache 2>/dev/null || true

if [ -f artisan ]; then
  rm -f bootstrap/cache/*.php public/hot 2>/dev/null || true
  if [ "${AUTO_APP_KEY:-true}" = "true" ] && [ -z "${APP_KEY:-}" ]; then
    if [ ! -f .env ] || ! grep -q '^APP_KEY=base64:' .env 2>/dev/null; then
      GENERATED_KEY=$(php artisan key:generate --show 2>/dev/null || true)
      if [ -n "$GENERATED_KEY" ]; then
        export APP_KEY="$GENERATED_KEY"
      fi
    fi
  fi
  php artisan package:discover --ansi >/dev/null 2>&1 || true
  if [ -d vendor/filament ]; then
    php artisan filament:assets --no-interaction >/dev/null 2>&1 || true
  fi
  if [ "${RUN_STORAGE_LINK:-true}" = "true" ]; then
    php artisan storage:link --no-interaction 2>/dev/null || true
  fi

  # Wait briefly for an attached MySQL/PostgreSQL container before running DB commands.
  if [ -n "${DB_HOST:-}" ] && [ "${DB_HOST}" != "127.0.0.1" ] && [ "${DB_HOST}" != "localhost" ]; then
    DB_WAIT_PORT="${DB_PORT:-3306}"
    i=0
    while [ "$i" -lt 15 ]; do
      if php -r 'exit(@fsockopen(getenv("DB_HOST"), (int) (getenv("DB_PORT") ?: 3306), $e, $s, 2) ? 0 : 1);' 2>/dev/null; then
        break
      fi
      i=$((i + 1))
      sleep 1
    done
  fi

  if [ "${RUN_DB_SHOW:-true}" = "true" ]; then
    echo "---- Laravel database check (php artisan db:show) ----"
    php artisan db:show --no-interaction || echo "WARN: php artisan db:show failed; check DB_* environment variables" >&2
  fi
  if [ "${RUN_MIGRATIONS:-true}" = "true" ]; then
    echo "---- Laravel migrations (php artisan migrate --force) ----"
    php artisan migrate --force --no-interaction || echo "WARN: database migration failed; continuing with existing schema" >&2
  fi
  if [ "${RUN_OPTIMIZE:-false}" = "true" ]; then
    php artisan optimize || echo "WARN: artisan optimize failed; continuing uncached" >&2
  fi
  if [ "${RUN_QUEUE_WORKER:-false}" = "true" ]; then
    php artisan queue:work --sleep=3 --tries=3 --max-time=3600 &
  fi
  if [ "${RUN_SCHEDULER:-false}" = "true" ]; then
    php artisan schedule:work &
  fi
fi

chown -R www-data:www-data storage bootstrap/cache 2>/dev/null || true

php-fpm -D
exec nginx -g 'daemon off;'
SH;
    }
}
