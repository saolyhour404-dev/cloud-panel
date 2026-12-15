<?php

namespace App\Services;

use App\Models\Project;
use App\Models\RuntimeTemplate;
use App\Exceptions\OperationException;

class RuntimeService
{
    public const RUNTIMES = ['auto', 'laravel', 'php', 'node', 'next', 'react', 'python', 'django', 'fastapi', 'flask', 'go', 'static', 'dockerfile', 'docker_compose', 'image'];

    /** Core buildable runtimes. Custom runtime templates stored in runtime_templates are also accepted. */
    public const BUILDABLE_RUNTIMES = ['laravel', 'php', 'node', 'next', 'react', 'python', 'django', 'fastapi', 'flask', 'go', 'static'];

    /** @return list<string> */
    public static function availableRuntimes(): array
    {
        $custom = RuntimeTemplate::query()->pluck('slug')->all();

        return array_values(array_unique(array_merge(self::RUNTIMES, $custom)));
    }

    /**
     * Inspect a source tree and infer its framework and package manager.
     *
     * @return array{runtime: string, package_manager: string|null, has_build_script: bool|null, has_start_script: bool|null, main: string|null, commit_sha: string|null}
     */
    public function detect(string $workspace): array
    {
        $exists = fn (string $file) => is_file($workspace.'/'.$file);
        $read = fn (string $file) => $exists($file) ? (string) @file_get_contents($workspace.'/'.$file) : '';

        $packageJson = json_decode($read('package.json'), true);
        $packageJson = is_array($packageJson) ? $packageJson : [];
        $deps = array_merge($packageJson['dependencies'] ?? [], $packageJson['devDependencies'] ?? []);
        $scripts = $packageJson['scripts'] ?? [];

        $runtime = 'static';
        $packageManager = null;
        $hasBuild = null;
        $hasStart = null;
        $main = null;

        if ($packageJson !== []) {
            if ($exists('pnpm-lock.yaml')) {
                $packageManager = 'pnpm';
            } elseif ($exists('yarn.lock')) {
                $packageManager = 'yarn';
            } else {
                $packageManager = 'npm';
            }
            $hasBuild = isset($scripts['build']);
            $hasStart = isset($scripts['start']);
            $main = is_string($packageJson['main'] ?? null) ? $packageJson['main'] : null;
            $hasNextConfig = $exists('next.config.js') || $exists('next.config.mjs') || $exists('next.config.ts') || $exists('next.config.cjs');

            if ($hasNextConfig || isset($deps['next'])) {
                $runtime = 'next';
            } elseif (isset($deps['react']) && (isset($deps['vite']) || isset($deps['react-scripts']) || isset($scripts['build']))) {
                $runtime = 'react';
            } else {
                $runtime = 'node';
            }
        } elseif ($exists('artisan') && $exists('composer.json')) {
            $runtime = 'laravel';
        } elseif ($exists('composer.json')) {
            $runtime = 'php';
        } elseif ($exists('go.mod')) {
            $runtime = 'go';
        } elseif ($exists('manage.py')) {
            $runtime = 'django';
        } elseif ($exists('requirements.txt') || $exists('pyproject.toml')) {
            $requirements = strtolower($read('requirements.txt').' '.$read('pyproject.toml'));
            if (str_contains($requirements, 'fastapi') || $exists('main.py') && str_contains(strtolower($read('main.py')), 'fastapi')) {
                $runtime = 'fastapi';
            } elseif (str_contains($requirements, 'flask') || $exists('app.py') && str_contains(strtolower($read('app.py')), 'flask')) {
                $runtime = 'flask';
            } elseif (str_contains($requirements, 'django')) {
                $runtime = 'django';
            } else {
                $runtime = 'python';
            }
        } elseif ($exists('index.html')) {
            $runtime = 'static';
        } else {
            $runtime = 'static';
        }

        return [
            'runtime' => $runtime,
            'package_manager' => $packageManager,
            'has_build_script' => $hasBuild,
            'has_start_script' => $hasStart,
            'main' => $main,
            'commit_sha' => null,
        ];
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

    /**
     * Resolve the startup command (executed through /bin/sh inside the isolated
     * container). Returns null to let the image's own CMD run.
     */
    public function resolveStartCommand(Project $project, string $runtime, ?array $detected = null): ?string
    {
        $port = (int) ($project->port ?: 3000);
        $config = $project->build_config ?? [];
        $explicit = $this->explicitStartCommand($project);
        if ($explicit !== null) {
            return $this->sanitizeCommand(str_replace('{{PORT}}', (string) $port, $explicit));
        }
        if (in_array($runtime, ['laravel', 'php', 'react', 'static', 'go', 'dockerfile', 'docker_compose', 'image'], true)) {
            return null;
        }

        $template = RuntimeTemplate::where('slug', $runtime)->first();
        $pm = $detected['package_manager'] ?? ($config['package_manager'] ?? null);
        if (! in_array($pm, ['npm', 'pnpm', 'yarn'], true)) {
            $pm = 'npm';
        }

        if ($runtime === 'next') {
            return "{$pm} run start -- -p {$port} -H 0.0.0.0";
        }
        if ($runtime === 'node') {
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

        $config = $project->build_config ?? [];
        $port = (int) ($project->port ?: $template->default_port ?: 3000);
        $version = $this->sanitizeVersion((string) ($project->runtime_version ?: $template->default_version ?: 'latest'));
        $pm = $detected['package_manager'] ?? ($config['package_manager'] ?? 'npm');
        if (! in_array($pm, ['npm', 'pnpm', 'yarn'], true)) {
            $pm = 'npm';
        }

        $buildSteps = $this->buildSteps($runtime, $template, $config, $pm, $detected);
        $outputDir = $this->sanitizeRelativeDirectory((string) ($config['output_directory'] ?? $template->config['output_directory'] ?? 'dist'));

        $extraInstall = match ($runtime) {
            'django', 'flask' => 'RUN pip install --no-cache-dir gunicorn',
            'fastapi' => 'RUN pip install --no-cache-dir "uvicorn[standard]"',
            default => '',
        };

        $replacements = [
            '{{PHP_VERSION}}' => $version,
            '{{NODE_VERSION}}' => $version,
            '{{PYTHON_VERSION}}' => $version,
            '{{GO_VERSION}}' => $version,
            '{{PORT}}' => (string) $port,
            '{{BUILD_COMMAND}}' => $buildSteps ?? 'true',
            '{{BUILD_STEPS}}' => $buildSteps ? 'RUN '.$buildSteps : '',
            '{{EXTRA_INSTALL}}' => $extraInstall,
            '{{OUTPUT_DIR}}' => $outputDir,
        ];
        $dockerfile = strtr($template->dockerfile, $replacements);
        if (str_contains($dockerfile, '{{')) {
            throw new OperationException('Runtime template contains unresolved placeholders');
        }

        $supportFiles = [];
        $panelDir = $workspace.'/.cloud-panel';
        if (! is_dir($panelDir) && ! mkdir($panelDir, 0775, true) && ! is_dir($panelDir)) {
            throw new OperationException('Unable to create build support directory');
        }
        $put = function (string $relative, string $contents, bool $executable = false) use ($workspace, &$supportFiles): void {
            $target = $workspace.'/'.$relative;
            if (! is_dir(dirname($target))) {
                mkdir(dirname($target), 0775, true);
            }
            file_put_contents($target, $contents);
            if ($executable) {
                @chmod($target, 0755);
            }
            $supportFiles[] = $relative;
        };

        if (in_array($runtime, ['laravel', 'php'], true)) {
            $public = $runtime === 'laravel' || $this->workspaceHasPublicDir($workspace);
            $put('.cloud-panel/nginx-app.conf', $this->nginxAppConfig($public));
            $put('.cloud-panel/start-app.sh', $this->startAppScript(), true);
        }
        if (in_array($runtime, ['react', 'static'], true)) {
            $put('.cloud-panel/nginx-static.conf', $this->nginxStaticConfig($runtime === 'react' || (bool) ($config['spa_fallback'] ?? false)));
        }

        $dockerfileRelative = '.cloud-panel/Dockerfile';
        $put($dockerfileRelative, $dockerfile);

        return [
            'dockerfile' => $dockerfile,
            'dockerfile_relative' => $dockerfileRelative,
            'runtime' => $runtime,
            'version' => $version,
            'support_files' => $supportFiles,
        ];
    }

    protected function buildSteps(string $runtime, RuntimeTemplate $template, array $config, string $pm, array $detected): ?string
    {
        $explicit = isset($config['build_command']) && is_string($config['build_command']) && trim($config['build_command']) !== ''
            ? trim($config['build_command']) : null;

        if ($runtime === 'node') {
            if ($explicit !== null) {
                return $this->sanitizeCommand($explicit);
            }

            return ($detected['has_build_script'] ?? false) ? "{$pm} run build" : null;
        }
        if (in_array($runtime, ['next', 'react'], true)) {
            if ($explicit !== null) {
                return $this->sanitizeCommand($explicit);
            }

            return "{$pm} run build";
        }
        if ($explicit !== null) {
            return $this->sanitizeCommand($explicit);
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

    protected function nginxAppConfig(bool $publicRoot): string
    {
        $root = $publicRoot ? '/var/www/html/public' : '/var/www/html';
        $tryFiles = $publicRoot ? '$uri $uri/ /index.php?$query_string' : '$uri $uri/ =404';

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

    server {
        listen 8080;
        server_name _;
        root {$root};
        index index.php index.html index.htm;

        location / {
            try_files {$tryFiles};
        }

        location ~ \.php$ {
            fastcgi_pass 127.0.0.1:9000;
            fastcgi_index index.php;
            include fastcgi_params;
            fastcgi_param SCRIPT_FILENAME \$document_root\$fastcgi_script_name;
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

    protected function nginxStaticConfig(bool $spa): string
    {
        $tryFiles = $spa ? '$uri $uri/ /index.html' : '$uri $uri.html $uri/ =404';

        return <<<NGINX
server {
    listen 8080;
    listen [::]:8080;
    server_name _;
    root /usr/share/nginx/html;
    index index.html;
    server_tokens off;
    client_max_body_size 64m;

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

if [ -f artisan ]; then
  if [ "${RUN_MIGRATIONS:-false}" = "true" ]; then
    php artisan migrate --force || echo "WARN: database migration failed; continuing with existing schema" >&2
  fi
  if [ "${RUN_QUEUE_WORKER:-false}" = "true" ]; then
    php artisan queue:work --sleep=3 --tries=3 --max-time=3600 &
  fi
  if [ "${RUN_SCHEDULER:-false}" = "true" ]; then
    php artisan schedule:work &
  fi
fi

php-fpm -D
exec nginx -g 'daemon off;'
SH;
    }
}
