<?php

namespace Tests\Feature;

use App\Models\Project;
use App\Models\RuntimeTemplate;
use App\Services\RuntimeService;
use Database\Seeders\RuntimeTemplateSeeder;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Tests\TestCase;

class RuntimeTemplateTest extends TestCase
{
    use RefreshDatabase;

    public function test_builtin_runtime_templates_expose_complete_version_matrix(): void
    {
        $this->seed(RuntimeTemplateSeeder::class);

        $expected = [
            'laravel' => ['8.6', '8.5', '8.4', '8.3', '8.2'],
            'php' => ['8.6', '8.5', '8.4', '8.3', '8.2', '8.1'],
            'node' => ['26', '24', '22', '20', '18'],
            'next' => ['26', '24', '22', '20', '18'],
            'react' => ['26', '24', '22', '20', '18'],
            'vue' => ['26', '24', '22', '20', '18'],
            'python' => ['3.15', '3.14', '3.13', '3.12', '3.11', '3.10'],
            'django' => ['3.15', '3.14', '3.13', '3.12', '3.11', '3.10'],
            'fastapi' => ['3.15', '3.14', '3.13', '3.12', '3.11', '3.10'],
            'flask' => ['3.15', '3.14', '3.13', '3.12', '3.11', '3.10'],
            'go' => ['1.27', '1.26', '1.25', '1.24', '1.23', '1.22'],
            'telegram_bot_node' => ['26', '24', '22', '20', '18'],
            'discord_bot_node' => ['26', '24', '22', '20', '18'],
            'telegram_bot_python' => ['3.15', '3.14', '3.13', '3.12', '3.11', '3.10'],
            'discord_bot_python' => ['3.15', '3.14', '3.13', '3.12', '3.11', '3.10'],
        ];

        foreach ($expected as $slug => $versions) {
            $template = RuntimeTemplate::where('slug', $slug)->firstOrFail();
            $this->assertSame($versions, $template->version_options, "Version list mismatch for {$slug}");
            $this->assertContains($template->default_version, $versions, "Default version for {$slug} must be selectable");
            $this->assertNotEmpty($template->dockerfile);
        }

        // PHP and Laravel built-ins must ship the mbstring extension required by Laravel.
        foreach (['laravel', 'php'] as $slug) {
            $dockerfile = RuntimeTemplate::where('slug', $slug)->firstOrFail()->dockerfile;
            $this->assertStringContainsString('mbstring', $dockerfile);
            $this->assertStringContainsString('--ignore-platform-reqs', $dockerfile);
        }
    }

    public function test_every_runtime_version_renders_a_valid_unresolved_placeholder_free_dockerfile(): void
    {
        $this->seed(RuntimeTemplateSeeder::class);
        $service = app(RuntimeService::class);
        $root = sys_get_temp_dir().DIRECTORY_SEPARATOR.'cp-runtime-render-'.bin2hex(random_bytes(4));
        mkdir($root, 0775, true);

        $matrix = [
            'laravel' => [['8.6', 'FROM php:8.6-fpm-alpine'], ['8.5', 'FROM php:8.5-fpm-alpine'], ['8.4', 'FROM php:8.4-fpm-alpine'], ['8.3', 'FROM php:8.3-fpm-alpine'], ['8.2', 'FROM php:8.2-fpm-alpine']],
            'php' => [['8.6', 'FROM php:8.6-fpm-alpine'], ['8.5', 'FROM php:8.5-fpm-alpine'], ['8.4', 'FROM php:8.4-fpm-alpine'], ['8.3', 'FROM php:8.3-fpm-alpine'], ['8.2', 'FROM php:8.2-fpm-alpine'], ['8.1', 'FROM php:8.1-fpm-alpine']],
            'node' => [['26', 'FROM node:26-alpine AS build'], ['24', 'FROM node:24-alpine AS build'], ['22', 'FROM node:22-alpine AS build'], ['20', 'FROM node:20-alpine AS build'], ['18', 'FROM node:18-alpine AS build']],
            'next' => [['26', 'FROM node:26-alpine AS build'], ['24', 'FROM node:24-alpine AS build'], ['22', 'FROM node:22-alpine AS build'], ['20', 'FROM node:20-alpine AS build'], ['18', 'FROM node:18-alpine AS build']],
            'react' => [['26', 'FROM node:26-alpine AS build'], ['24', 'FROM node:24-alpine AS build'], ['22', 'FROM node:22-alpine AS build'], ['20', 'FROM node:20-alpine AS build'], ['18', 'FROM node:18-alpine AS build']],
            'vue' => [['26', 'FROM node:26-alpine AS build'], ['24', 'FROM node:24-alpine AS build'], ['22', 'FROM node:22-alpine AS build'], ['20', 'FROM node:20-alpine AS build'], ['18', 'FROM node:18-alpine AS build']],
            'python' => [['3.15', 'FROM python:3.15-slim'], ['3.14', 'FROM python:3.14-slim'], ['3.13', 'FROM python:3.13-slim'], ['3.12', 'FROM python:3.12-slim'], ['3.11', 'FROM python:3.11-slim'], ['3.10', 'FROM python:3.10-slim']],
            'django' => [['3.15', 'FROM python:3.15-slim'], ['3.13', 'FROM python:3.13-slim'], ['3.10', 'FROM python:3.10-slim']],
            'fastapi' => [['3.15', 'FROM python:3.15-slim'], ['3.13', 'FROM python:3.13-slim'], ['3.10', 'FROM python:3.10-slim']],
            'flask' => [['3.15', 'FROM python:3.15-slim'], ['3.13', 'FROM python:3.13-slim'], ['3.10', 'FROM python:3.10-slim']],
            'go' => [['1.27', 'FROM golang:1.27-alpine AS build'], ['1.26', 'FROM golang:1.26-alpine AS build'], ['1.25', 'FROM golang:1.25-alpine AS build'], ['1.24', 'FROM golang:1.24-alpine AS build'], ['1.23', 'FROM golang:1.23-alpine AS build'], ['1.22', 'FROM golang:1.22-alpine AS build']],
        ];

        foreach ($matrix as $runtime => $cases) {
            foreach ($cases as [$version, $expectedFrom]) {
                $project = new Project([
                    'name' => "{$runtime} {$version}",
                    'slug' => "render-{$runtime}-".str_replace('.', '-', $version),
                    'runtime' => $runtime,
                    'runtime_version' => $version,
                    'port' => in_array($runtime, ['laravel', 'php', 'react', 'vue', 'go'], true) ? 8080 : (in_array($runtime, ['python', 'django', 'fastapi', 'flask'], true) ? 8000 : 3000),
                    'build_config' => [],
                ]);
                $workspace = $root.DIRECTORY_SEPARATOR."{$runtime}-".str_replace('.', '-', $version);
                mkdir($workspace, 0775, true);
                $rendered = $service->render($project, $runtime, $workspace, []);
                $this->assertStringContainsString($expectedFrom, $rendered['dockerfile'], "{$runtime} {$version} should use {$expectedFrom}");
                $this->assertStringNotContainsString('{{', $rendered['dockerfile'], "{$runtime} {$version} has unresolved placeholders");
                $this->assertFileExists($workspace.'/'.$rendered['dockerfile_relative']);

                if (in_array($runtime, ['django', 'flask'], true)) {
                    $this->assertStringContainsString('pip install --no-cache-dir gunicorn', $rendered['dockerfile']);
                }
                if ($runtime === 'fastapi') {
                    $this->assertStringContainsString('uvicorn[standard]', $rendered['dockerfile']);
                }
                if (in_array($runtime, ['node', 'next', 'react', 'vue'], true)) {
                    $this->assertStringNotContainsString('corepack', $rendered['dockerfile']);
                    $this->assertStringContainsString('npm install -g pnpm', $rendered['dockerfile']);
                }
            }
        }
    }
}
