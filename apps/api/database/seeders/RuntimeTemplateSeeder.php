<?php

namespace Database\Seeders;

use App\Models\RuntimeTemplate;
use Illuminate\Database\Seeder;

class RuntimeTemplateSeeder extends Seeder
{
    /** @var list<string> */
    public const PHP_VERSIONS = ['8.6', '8.5', '8.4', '8.3', '8.2', '8.1'];

    /** @var list<string> */
    public const PHP_FRAMEWORK_VERSIONS = ['8.6', '8.5', '8.4', '8.3', '8.2'];

    /** @var list<string> */
    public const NODE_VERSIONS = ['26', '24', '22', '20', '18'];

    /** @var list<string> */
    public const PYTHON_VERSIONS = ['3.15', '3.14', '3.13', '3.12', '3.11', '3.10'];

    /** @var list<string> */
    public const GO_VERSIONS = ['1.27', '1.26', '1.25', '1.24', '1.23', '1.22'];

    public static function phpDockerfile(): string
    {
        return <<<'DOCKER'
ARG PHP_VERSION={{PHP_VERSION}}
FROM composer:2 AS vendor
WORKDIR /app
{{COMPOSER_COPY}}
RUN if [ -f composer.json ]; then \
      if [ -f composer.lock ]; then \
        composer install --no-dev --no-interaction --prefer-dist --optimize-autoloader --no-scripts --ignore-platform-reqs; \
      else \
        composer update --no-dev --no-interaction --prefer-dist --optimize-autoloader --no-scripts --ignore-platform-reqs; \
      fi; \
    else \
      mkdir -p /app/vendor; \
    fi

FROM php:{{PHP_VERSION}}-fpm-alpine
RUN apk add --no-cache nginx icu-libs libpng libjpeg-turbo libzip libpq postgresql-libs oniguruma curl \
    && apk add --no-cache --virtual .build-deps $PHPIZE_DEPS icu-dev libpng-dev libjpeg-turbo-dev libzip-dev postgresql-dev oniguruma-dev \
    && docker-php-ext-configure gd --with-jpeg \
    && docker-php-ext-install -j$(nproc) pdo_mysql pdo_pgsql bcmath gd zip intl pcntl \
    && (php -m | grep -qi '^mbstring$' || docker-php-ext-install mbstring) \
    && (php -m | grep -qi 'opcache' || docker-php-ext-install opcache) \
    && apk del .build-deps
WORKDIR /var/www/html
COPY . .
COPY --from=vendor /app/vendor ./vendor
{{BUILD_STEPS}}
COPY .cloud-panel/nginx-app.conf /etc/nginx/nginx.conf
COPY .cloud-panel/start-app.sh /usr/local/bin/start-app.sh
RUN chmod +x /usr/local/bin/start-app.sh \
    && mkdir -p storage/framework/cache storage/framework/sessions storage/framework/views storage/logs bootstrap/cache \
    && chown -R www-data:www-data storage bootstrap/cache
EXPOSE 8080
CMD ["/usr/local/bin/start-app.sh"]
DOCKER;
    }

    public static function nodeDockerfile(): string
    {
        return <<<'DOCKER'
ARG NODE_VERSION={{NODE_VERSION}}
FROM node:{{NODE_VERSION}}-alpine AS build
WORKDIR /app
RUN apk add --no-cache libc6-compat
COPY package*.json pnpm-lock.yaml* yarn.lock* .npmrc* ./
RUN if [ -f pnpm-lock.yaml ]; then npm install -g pnpm && (pnpm install --frozen-lockfile || pnpm install); elif [ -f yarn.lock ]; then npm install -g yarn && (yarn install --frozen-lockfile || yarn install); elif [ -f package-lock.json ]; then (npm ci || npm install); else npm install; fi
COPY . .
{{BUILD_STEPS}}

FROM node:{{NODE_VERSION}}-alpine AS runtime
RUN apk add --no-cache curl tini
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app ./
EXPOSE {{PORT}}
CMD ["node","server.js"]
DOCKER;
    }

    public static function frontendDockerfile(): string
    {
        return <<<'DOCKER'
ARG NODE_VERSION={{NODE_VERSION}}
FROM node:{{NODE_VERSION}}-alpine AS build
WORKDIR /app
RUN apk add --no-cache libc6-compat
COPY package*.json pnpm-lock.yaml* yarn.lock* .npmrc* ./
RUN if [ -f pnpm-lock.yaml ]; then npm install -g pnpm && (pnpm install --frozen-lockfile || pnpm install); elif [ -f yarn.lock ]; then npm install -g yarn && (yarn install --frozen-lockfile || yarn install); elif [ -f package-lock.json ]; then (npm ci || npm install); else npm install; fi
COPY . .
RUN {{BUILD_COMMAND}}

FROM nginx:1.27-alpine AS runtime
COPY --from=build /app/{{OUTPUT_DIR}} /usr/share/nginx/html
COPY .cloud-panel/nginx-static.conf /etc/nginx/conf.d/default.conf
EXPOSE 8080
CMD ["nginx", "-g", "daemon off;"]
DOCKER;
    }

    public static function staticDockerfile(): string
    {
        return <<<'DOCKER'
FROM nginx:1.27-alpine AS runtime
RUN rm -f /etc/nginx/conf.d/default.conf
COPY . /usr/share/nginx/html
COPY .cloud-panel/nginx-static.conf /etc/nginx/conf.d/default.conf
EXPOSE 8080
CMD ["nginx", "-g", "daemon off;"]
DOCKER;
    }

    public static function pythonDockerfile(): string
    {
        return <<<'DOCKER'
FROM python:{{PYTHON_VERSION}}-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends build-essential libpq-dev curl && rm -rf /var/lib/apt/lists/*
{{INSTALL_STEPS}}
COPY . .
{{INSTALL_AFTER_COPY}}
{{EXTRA_INSTALL}}
{{BUILD_STEPS}}
EXPOSE {{PORT}}
CMD ["python","app.py"]
DOCKER;
    }

    public static function goDockerfile(): string
    {
        return <<<'DOCKER'
ARG GO_VERSION={{GO_VERSION}}
FROM golang:{{GO_VERSION}}-alpine AS build
WORKDIR /src
RUN apk add --no-cache git ca-certificates
COPY go.mod go.sum* ./
RUN go mod download || true
COPY . .
{{BUILD_STEPS}}

FROM alpine:3.20 AS runtime
RUN apk add --no-cache ca-certificates tzdata wget
WORKDIR /app
COPY --from=build /out/app /usr/local/bin/app
EXPOSE {{PORT}}
CMD ["/usr/local/bin/app"]
DOCKER;
    }

    /**
     * Dedicated presets for long-running chat bots. They reuse the Node.js and
     * Python Dockerfiles, force process-stability health checks (no HTTP probe)
     * and resolve their base language runtime via config.base_runtime.
     *
     * @return list<array<string, mixed>>
     */
    public static function botRuntimeTemplates(): array
    {
        return [
            [
                'slug' => 'telegram_bot_node', 'name' => 'Telegram bot (Node.js)', 'category' => 'bot', 'icon' => 'Bot',
                'description' => 'Telegram bot on Node.js with grammY, Telegraf or node-telegram-bot-api. Installs npm/pnpm/yarn dependencies, starts your bot entrypoint automatically and verifies process stability instead of an HTTP health endpoint. Add BOT_TOKEN under Environment variables and leave the health path empty.',
                'dockerfile' => self::nodeDockerfile(), 'build_command' => null, 'start_command' => 'node bot.js',
                'default_port' => 3000, 'health_path' => '', 'default_version' => '24',
                'version_options' => self::NODE_VERSIONS,
                'config' => ['base_runtime' => 'node', 'process_only' => true, 'bot' => 'telegram', 'package_managers' => ['npm', 'pnpm', 'yarn']],
            ],
            [
                'slug' => 'discord_bot_node', 'name' => 'Discord bot (Node.js)', 'category' => 'bot', 'icon' => 'Bot',
                'description' => 'Discord bot on Node.js with discord.js. Installs dependencies, runs a TypeScript/build step when present, starts your bot entrypoint automatically and verifies process stability instead of an HTTP health endpoint. Add DISCORD_TOKEN under Environment variables and leave the health path empty.',
                'dockerfile' => self::nodeDockerfile(), 'build_command' => null, 'start_command' => 'node bot.js',
                'default_port' => 3000, 'health_path' => '', 'default_version' => '24',
                'version_options' => self::NODE_VERSIONS,
                'config' => ['base_runtime' => 'node', 'process_only' => true, 'bot' => 'discord', 'package_managers' => ['npm', 'pnpm', 'yarn']],
            ],
            [
                'slug' => 'telegram_bot_python', 'name' => 'Telegram bot (Python)', 'category' => 'bot', 'icon' => 'Bot',
                'description' => 'Telegram bot on Python with aiogram, python-telegram-bot or pyTelegramBotAPI. Installs requirements.txt, runs bot.py/main.py automatically and verifies process stability instead of an HTTP health endpoint. Add BOT_TOKEN under Environment variables and leave the health path empty.',
                'dockerfile' => self::pythonDockerfile(), 'build_command' => null, 'start_command' => 'python bot.py',
                'default_port' => 8000, 'health_path' => '', 'default_version' => '3.13',
                'version_options' => self::PYTHON_VERSIONS,
                'config' => ['base_runtime' => 'python', 'process_only' => true, 'bot' => 'telegram', 'install' => 'pip install -r requirements.txt'],
            ],
            [
                'slug' => 'discord_bot_python', 'name' => 'Discord bot (Python)', 'category' => 'bot', 'icon' => 'Bot',
                'description' => 'Discord bot on Python with discord.py, nextcord or disnake. Installs requirements.txt, runs bot.py/main.py automatically and verifies process stability instead of an HTTP health endpoint. Add DISCORD_TOKEN under Environment variables and leave the health path empty.',
                'dockerfile' => self::pythonDockerfile(), 'build_command' => null, 'start_command' => 'python bot.py',
                'default_port' => 8000, 'health_path' => '', 'default_version' => '3.13',
                'version_options' => self::PYTHON_VERSIONS,
                'config' => ['base_runtime' => 'python', 'process_only' => true, 'bot' => 'discord', 'install' => 'pip install -r requirements.txt'],
            ],
        ];
    }

    public function run(): void
    {
        $templates = [
            [
                'slug' => 'laravel', 'name' => 'Laravel', 'category' => 'application', 'icon' => 'Laravel',
                'description' => 'Laravel with PHP-FPM, Nginx, Composer, optional queue worker, scheduler and migrations. Supports PHP 8.2 through 8.6 (Laravel 12 requires PHP 8.2+).',
                'dockerfile' => self::phpDockerfile(), 'build_command' => null, 'start_command' => null,
                'default_port' => 8080, 'health_path' => '/up', 'default_version' => '8.5',
                'version_options' => self::PHP_FRAMEWORK_VERSIONS,
                'config' => ['default_install' => 'composer install --no-dev --optimize-autoloader', 'supports_queue' => true, 'supports_scheduler' => true, 'supports_migrations' => true],
            ],
            [
                'slug' => 'php', 'name' => 'PHP', 'category' => 'application', 'icon' => 'Php',
                'description' => 'Plain PHP 8.x with Composer, Nginx and PHP-FPM. Supports PHP 8.1 through 8.6. Public directory is served when present.',
                'dockerfile' => self::phpDockerfile(), 'build_command' => null, 'start_command' => null,
                'default_port' => 8080, 'health_path' => '/', 'default_version' => '8.5',
                'version_options' => self::PHP_VERSIONS,
                'config' => ['public_directory' => 'public'],
            ],
            [
                'slug' => 'node', 'name' => 'Node.js', 'category' => 'application', 'icon' => 'Node',
                'description' => 'Node.js with automatic npm, pnpm or yarn detection, build step and configurable start command. Supports Node.js 18, 20, 22, 24 and 26.',
                'dockerfile' => self::nodeDockerfile(), 'build_command' => null, 'start_command' => 'npm run start',
                'default_port' => 3000, 'health_path' => '/', 'default_version' => '24',
                'version_options' => self::NODE_VERSIONS,
                'config' => ['package_managers' => ['npm', 'pnpm', 'yarn']],
            ],
            [
                'slug' => 'next', 'name' => 'Next.js', 'category' => 'application', 'icon' => 'Next',
                'description' => 'Next.js production build with SSR support. Pick the Node.js version (18, 20, 22, 24, 26) that matches your Next.js release (Next 16 needs Node 20.9+). For static export deploy the out/ directory with the Static website runtime.',
                'dockerfile' => self::nodeDockerfile(), 'build_command' => 'build', 'start_command' => 'start',
                'default_port' => 3000, 'health_path' => '/', 'default_version' => '24',
                'version_options' => self::NODE_VERSIONS,
                'config' => ['ssr' => true, 'static_export_hint' => 'Use runtime react with build output out/ for next export'],
            ],
            [
                'slug' => 'react', 'name' => 'React / Vite', 'category' => 'application', 'icon' => 'React',
                'description' => 'Vite or Create React App production build served by Nginx with SPA fallback. Supports Node.js 18, 20, 22, 24 and 26.',
                'dockerfile' => self::frontendDockerfile(), 'build_command' => 'npm run build', 'start_command' => null,
                'default_port' => 8080, 'health_path' => '/', 'default_version' => '24',
                'version_options' => self::NODE_VERSIONS,
                'config' => ['output_directory' => 'dist', 'spa_fallback' => true],
            ],
            [
                'slug' => 'vue', 'name' => 'Vue.js / Vite', 'category' => 'application', 'icon' => 'Vue',
                'description' => 'Vue 3 / Vite or Vue CLI production build served by Nginx with SPA fallback. Auto-detects npm, pnpm or yarn and builds into dist/. Supports Node.js 18, 20, 22, 24 and 26.',
                'dockerfile' => self::frontendDockerfile(), 'build_command' => 'npm run build', 'start_command' => null,
                'default_port' => 8080, 'health_path' => '/', 'default_version' => '24',
                'version_options' => self::NODE_VERSIONS,
                'config' => ['output_directory' => 'dist', 'spa_fallback' => true],
            ],
            [
                'slug' => 'python', 'name' => 'Python', 'category' => 'application', 'icon' => 'Python',
                'description' => 'Python 3.x with pip, requirements.txt and pyproject.toml support. Supports Python 3.10 through 3.15. Customise the start command for your app.',
                'dockerfile' => self::pythonDockerfile(), 'build_command' => null, 'start_command' => 'python app.py',
                'default_port' => 8000, 'health_path' => '/', 'default_version' => '3.13',
                'version_options' => self::PYTHON_VERSIONS,
                'config' => ['install' => 'pip install -r requirements.txt (or pyproject.toml)'],
            ],
            [
                'slug' => 'django', 'name' => 'Django', 'category' => 'application', 'icon' => 'Django',
                'description' => 'Django on Gunicorn (installed automatically). Supports Python 3.10 through 3.15. Override the start command if your project module is not named config.',
                'dockerfile' => self::pythonDockerfile(), 'build_command' => 'python manage.py collectstatic --noinput || true', 'start_command' => 'gunicorn config.wsgi:application --bind 0.0.0.0:{{PORT}} --workers 2 --timeout 120',
                'default_port' => 8000, 'health_path' => '/', 'default_version' => '3.13',
                'version_options' => self::PYTHON_VERSIONS,
                'config' => ['install' => 'pip install -r requirements.txt', 'requires' => ['gunicorn']],
            ],
            [
                'slug' => 'fastapi', 'name' => 'FastAPI', 'category' => 'application', 'icon' => 'Fastapi',
                'description' => 'FastAPI served by Uvicorn (installed automatically). Supports Python 3.10 through 3.15. The default entrypoint is main:app.',
                'dockerfile' => self::pythonDockerfile(), 'build_command' => null, 'start_command' => 'uvicorn main:app --host 0.0.0.0 --port {{PORT}}',
                'default_port' => 8000, 'health_path' => '/docs', 'default_version' => '3.13',
                'version_options' => self::PYTHON_VERSIONS,
                'config' => ['install' => 'pip install -r requirements.txt'],
            ],
            [
                'slug' => 'flask', 'name' => 'Flask', 'category' => 'application', 'icon' => 'Flask',
                'description' => 'Flask served by Gunicorn (installed automatically). Supports Python 3.10 through 3.15. The default entrypoint is app:app.',
                'dockerfile' => self::pythonDockerfile(), 'build_command' => null, 'start_command' => 'gunicorn app:app --bind 0.0.0.0:{{PORT}} --workers 2',
                'default_port' => 8000, 'health_path' => '/', 'default_version' => '3.13',
                'version_options' => self::PYTHON_VERSIONS,
                'config' => ['install' => 'pip install -r requirements.txt'],
            ],
            [
                'slug' => 'go', 'name' => 'Go', 'category' => 'application', 'icon' => 'Go',
                'description' => 'Static Go binary built with the Go toolchain and copied into a minimal Alpine image. Supports Go 1.22 through 1.27.',
                'dockerfile' => self::goDockerfile(), 'build_command' => null, 'start_command' => null,
                'default_port' => 8080, 'health_path' => '/', 'default_version' => '1.27',
                'version_options' => self::GO_VERSIONS,
                'config' => ['build_command' => 'CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/app .'],
            ],
            [
                'slug' => 'static', 'name' => 'Static website', 'category' => 'static', 'icon' => 'Globe',
                'description' => 'HTML, CSS and JavaScript served by Nginx. Deploy from Git, ZIP archive or the CLI.',
                'dockerfile' => self::staticDockerfile(), 'build_command' => null, 'start_command' => null,
                'default_port' => 8080, 'health_path' => '/', 'default_version' => null,
                'version_options' => [],
                'config' => ['output_directory' => '.'],
            ],
            [
                'slug' => 'dockerfile', 'name' => 'Dockerfile', 'category' => 'custom', 'icon' => 'Container',
                'description' => 'Build your own Dockerfile from a Git repository. Set the start command and port if the image exposes different defaults.',
                'dockerfile' => null, 'build_command' => null, 'start_command' => null,
                'default_port' => 3000, 'health_path' => '/', 'default_version' => null,
                'version_options' => [],
                'config' => ['dockerfile_path' => 'Dockerfile'],
            ],
            [
                'slug' => 'docker_compose', 'name' => 'Docker Compose', 'category' => 'custom', 'icon' => 'Boxes',
                'description' => 'Deploy a docker-compose.yml project. The chosen service is attached to the cloud-panel network and Traefik.',
                'dockerfile' => null, 'build_command' => null, 'start_command' => null,
                'default_port' => 3000, 'health_path' => '/', 'default_version' => null,
                'version_options' => [],
                'config' => ['compose_file' => 'docker-compose.yml'],
            ],
            [
                'slug' => 'image', 'name' => 'Prebuilt Docker image', 'category' => 'custom', 'icon' => 'Package',
                'description' => 'Run an existing image from Docker Hub or a private registry. Add credentials as registry_username / registry_password build config.',
                'dockerfile' => null, 'build_command' => null, 'start_command' => null,
                'default_port' => 80, 'health_path' => '/', 'default_version' => null,
                'version_options' => [],
                'config' => [],
            ],
        ];

        $templates = array_merge($templates, self::botRuntimeTemplates());

        foreach ($templates as $template) {
            RuntimeTemplate::firstOrCreate(['slug' => $template['slug']], array_merge($template, ['is_builtin' => true]));
        }
    }
}
