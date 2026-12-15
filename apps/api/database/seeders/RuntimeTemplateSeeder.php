<?php

namespace Database\Seeders;

use App\Models\RuntimeTemplate;
use Illuminate\Database\Seeder;

class RuntimeTemplateSeeder extends Seeder
{
    public static function phpDockerfile(): string
    {
        return <<<'DOCKER'
ARG PHP_VERSION={{PHP_VERSION}}
FROM composer:2 AS vendor
WORKDIR /app
COPY . .
RUN if [ -f composer.json ]; then composer install --no-dev --no-interaction --prefer-dist --optimize-autoloader --no-scripts; fi

FROM php:{{PHP_VERSION}}-fpm-alpine
RUN apk add --no-cache nginx icu-libs libpng libjpeg-turbo libzip libpq postgresql-libs oniguruma curl \
    && apk add --no-cache --virtual .build-deps $PHPIZE_DEPS icu-dev libpng-dev libjpeg-turbo-dev libzip-dev postgresql-dev oniguruma-dev \
    && docker-php-ext-configure gd --with-jpeg \
    && docker-php-ext-install -j$(nproc) pdo_mysql pdo_pgsql bcmath gd zip intl opcache pcntl \
    && apk del .build-deps
WORKDIR /var/www/html
COPY --from=vendor /app /var/www/html
COPY .cloud-panel/nginx-app.conf /etc/nginx/nginx.conf
COPY .cloud-panel/start-app.sh /usr/local/bin/start-app.sh
RUN chmod +x /usr/local/bin/start-app.sh \
    && mkdir -p storage/framework/cache storage/framework/sessions storage/framework/views storage/logs bootstrap/cache \
    && chown -R www-data:www-data storage bootstrap/cache
{{BUILD_STEPS}}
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
RUN if [ -f pnpm-lock.yaml ]; then corepack enable && pnpm install --frozen-lockfile; elif [ -f yarn.lock ]; then corepack enable && yarn install --frozen-lockfile; elif [ -f package-lock.json ]; then npm ci; else npm install; fi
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
RUN if [ -f pnpm-lock.yaml ]; then corepack enable && pnpm install --frozen-lockfile; elif [ -f yarn.lock ]; then corepack enable && yarn install --frozen-lockfile; elif [ -f package-lock.json ]; then npm ci; else npm install; fi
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
COPY . .
RUN if [ -f requirements.txt ]; then pip install -r requirements.txt; elif [ -f pyproject.toml ]; then pip install .; fi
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

    public function run(): void
    {
        $templates = [
            [
                'slug' => 'laravel', 'name' => 'Laravel', 'category' => 'application', 'icon' => 'Laravel',
                'description' => 'Laravel with PHP-FPM, Nginx, Composer, optional queue worker, scheduler and migrations.',
                'dockerfile' => self::phpDockerfile(), 'build_command' => null, 'start_command' => null,
                'default_port' => 8080, 'health_path' => '/up', 'default_version' => '8.4',
                'version_options' => ['8.4', '8.3', '8.2'],
                'config' => ['default_install' => 'composer install --no-dev --optimize-autoloader', 'supports_queue' => true, 'supports_scheduler' => true, 'supports_migrations' => true],
            ],
            [
                'slug' => 'php', 'name' => 'PHP', 'category' => 'application', 'icon' => 'Php',
                'description' => 'Plain PHP 8.x with Composer, Nginx and PHP-FPM. Public directory is served when present.',
                'dockerfile' => self::phpDockerfile(), 'build_command' => null, 'start_command' => null,
                'default_port' => 8080, 'health_path' => '/', 'default_version' => '8.4',
                'version_options' => ['8.4', '8.3', '8.2'],
                'config' => ['public_directory' => 'public'],
            ],
            [
                'slug' => 'node', 'name' => 'Node.js', 'category' => 'application', 'icon' => 'Node',
                'description' => 'Node.js with automatic npm, pnpm or yarn detection, build step and configurable start command.',
                'dockerfile' => self::nodeDockerfile(), 'build_command' => null, 'start_command' => 'npm run start',
                'default_port' => 3000, 'health_path' => '/', 'default_version' => '22',
                'version_options' => ['22', '20', '18'],
                'config' => ['package_managers' => ['npm', 'pnpm', 'yarn']],
            ],
            [
                'slug' => 'next', 'name' => 'Next.js', 'category' => 'application', 'icon' => 'Next',
                'description' => 'Next.js production build with SSR support. For static export deploy the out/ directory with the React/static runtime.',
                'dockerfile' => self::nodeDockerfile(), 'build_command' => 'build', 'start_command' => 'start',
                'default_port' => 3000, 'health_path' => '/', 'default_version' => '22',
                'version_options' => ['22', '20'],
                'config' => ['ssr' => true, 'static_export_hint' => 'Use runtime react with build output out/ for next export'],
            ],
            [
                'slug' => 'react', 'name' => 'React / Vite', 'category' => 'application', 'icon' => 'React',
                'description' => 'Vite or Create React App production build served by Nginx with SPA fallback.',
                'dockerfile' => self::frontendDockerfile(), 'build_command' => 'npm run build', 'start_command' => null,
                'default_port' => 8080, 'health_path' => '/', 'default_version' => '22',
                'version_options' => ['22', '20'],
                'config' => ['output_directory' => 'dist', 'spa_fallback' => true],
            ],
            [
                'slug' => 'python', 'name' => 'Python', 'category' => 'application', 'icon' => 'Python',
                'description' => 'Python 3.x with pip, requirements.txt and pyproject.toml support. Customise the start command for your app.',
                'dockerfile' => self::pythonDockerfile(), 'build_command' => null, 'start_command' => 'python app.py',
                'default_port' => 8000, 'health_path' => '/', 'default_version' => '3.13',
                'version_options' => ['3.13', '3.12', '3.11'],
                'config' => ['install' => 'pip install -r requirements.txt (or pyproject.toml)'],
            ],
            [
                'slug' => 'django', 'name' => 'Django', 'category' => 'application', 'icon' => 'Django',
                'description' => 'Django on Gunicorn. Override the start command if your project module is not named config.',
                'dockerfile' => self::pythonDockerfile(), 'build_command' => 'python manage.py collectstatic --noinput || true', 'start_command' => 'gunicorn config.wsgi:application --bind 0.0.0.0:{{PORT}} --workers 2 --timeout 120',
                'default_port' => 8000, 'health_path' => '/', 'default_version' => '3.13',
                'version_options' => ['3.13', '3.12', '3.11'],
                'config' => ['install' => 'pip install -r requirements.txt', 'requires' => ['gunicorn']],
            ],
            [
                'slug' => 'fastapi', 'name' => 'FastAPI', 'category' => 'application', 'icon' => 'Fastapi',
                'description' => 'FastAPI served by Uvicorn. The default entrypoint is main:app.',
                'dockerfile' => self::pythonDockerfile(), 'build_command' => null, 'start_command' => 'uvicorn main:app --host 0.0.0.0 --port {{PORT}}',
                'default_port' => 8000, 'health_path' => '/docs', 'default_version' => '3.13',
                'version_options' => ['3.13', '3.12', '3.11'],
                'config' => ['install' => 'pip install -r requirements.txt'],
            ],
            [
                'slug' => 'flask', 'name' => 'Flask', 'category' => 'application', 'icon' => 'Flask',
                'description' => 'Flask served by Gunicorn. The default entrypoint is app:app.',
                'dockerfile' => self::pythonDockerfile(), 'build_command' => null, 'start_command' => 'gunicorn app:app --bind 0.0.0.0:{{PORT}} --workers 2',
                'default_port' => 8000, 'health_path' => '/', 'default_version' => '3.13',
                'version_options' => ['3.13', '3.12', '3.11'],
                'config' => ['install' => 'pip install -r requirements.txt'],
            ],
            [
                'slug' => 'go', 'name' => 'Go', 'category' => 'application', 'icon' => 'Go',
                'description' => 'Static Go binary built with the Go toolchain and copied into a minimal Alpine image.',
                'dockerfile' => self::goDockerfile(), 'build_command' => null, 'start_command' => null,
                'default_port' => 8080, 'health_path' => '/', 'default_version' => '1.24',
                'version_options' => ['1.24', '1.23', '1.22'],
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

        foreach ($templates as $template) {
            RuntimeTemplate::firstOrCreate(['slug' => $template['slug']], array_merge($template, ['is_builtin' => true]));
        }
    }
}
