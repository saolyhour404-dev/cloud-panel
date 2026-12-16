<?php

namespace App\Services;

use App\Exceptions\OperationException;
use App\Models\RuntimeTemplate;

/**
 * Optional system packages ("add-ons") installed into Cloud Panel generated
 * runtime images at build time. Add-ons are limited to built-in package names
 * so project input can never inject arbitrary shell commands into a Dockerfile.
 */
class AddonService
{
    /** Base language runtimes that render a generated Dockerfile which supports add-ons. */
    public const SUPPORTED_BASE_RUNTIMES = ['laravel', 'php', 'node', 'next', 'python', 'django', 'fastapi', 'flask', 'go'];

    /**
     * Catalog in display order. Package lists are internal and only exposed to
     * the Dockerfile renderer; catalog() returns metadata for the dashboard/API.
     *
     * @var array<string, array<string, mixed>>
     */
    private const CATALOG = [
        'ffmpeg' => [
            'id' => 'ffmpeg',
            'name' => 'FFmpeg',
            'category' => 'media',
            'icon' => 'Film',
            'summary' => 'Audio & video toolkit',
            'description' => 'Convert, transcode, stream and generate thumbnails. Installs ffmpeg and ffprobe for bots that handle voice notes, videos or media pipelines.',
            'binaries' => ['ffmpeg', 'ffprobe'],
            'env_variables' => [],
            'approx_size_mb' => 120,
            'recommended_memory_mb' => null,
            'packages' => [
                'apk' => ['ffmpeg'],
                'apt' => ['ffmpeg'],
            ],
        ],
        'aria2' => [
            'id' => 'aria2',
            'name' => 'aria2',
            'category' => 'download',
            'icon' => 'Download',
            'summary' => 'Fast multi-protocol downloader',
            'description' => 'Download files over HTTP, HTTPS, FTP, BitTorrent and Metalink with RPC support using the aria2c command-line client.',
            'binaries' => ['aria2c'],
            'env_variables' => [],
            'approx_size_mb' => 8,
            'recommended_memory_mb' => null,
            'packages' => [
                'apk' => ['aria2'],
                'apt' => ['aria2'],
            ],
        ],
        'imagemagick' => [
            'id' => 'imagemagick',
            'name' => 'ImageMagick',
            'category' => 'media',
            'icon' => 'Image',
            'summary' => 'Image processing suite',
            'description' => 'Resize, crop, convert and composite images from your bot or web app with the magick/convert command-line tools.',
            'binaries' => ['magick', 'convert'],
            'env_variables' => [],
            'approx_size_mb' => 45,
            'recommended_memory_mb' => null,
            'packages' => [
                'apk' => ['imagemagick'],
                'apt' => ['imagemagick'],
            ],
        ],
        'chromium' => [
            'id' => 'chromium',
            'name' => 'Chromium (headless Chrome)',
            'category' => 'browser',
            'icon' => 'Globe',
            'summary' => 'Chrome-compatible headless browser',
            'description' => 'Installs Chromium with a Docker-safe launcher and sets CHROME_BIN / PUPPETEER_EXECUTABLE_PATH. Works with Puppeteer, whatsapp-web.js and Playwright (pass executablePath).',
            'binaries' => ['chromium'],
            'env_variables' => ['CHROME_BIN', 'PUPPETEER_EXECUTABLE_PATH'],
            'approx_size_mb' => 420,
            'recommended_memory_mb' => 1024,
            'packages' => [
                'apk' => ['chromium', 'nss', 'freetype', 'harfbuzz', 'ca-certificates', 'font-dejavu'],
                'apt' => ['chromium', 'fonts-liberation', 'ca-certificates'],
            ],
        ],
        'firefox' => [
            'id' => 'firefox',
            'name' => 'Firefox (headless)',
            'category' => 'browser',
            'icon' => 'Flame',
            'summary' => 'Headless Firefox browser',
            'description' => 'Installs Firefox in headless mode and sets FIREFOX_BIN plus MOZ_HEADLESS=1 for browser automation and scraping.',
            'binaries' => ['firefox'],
            'env_variables' => ['FIREFOX_BIN', 'MOZ_HEADLESS'],
            'approx_size_mb' => 350,
            'recommended_memory_mb' => 1024,
            'packages' => [
                'apk' => ['firefox', 'font-dejavu', 'ca-certificates'],
                'apt' => ['firefox-esr', 'fonts-liberation', 'ca-certificates'],
            ],
        ],
    ];

    /** @return list<string> */
    public static function ids(): array
    {
        return array_keys(self::CATALOG);
    }

    /** @return list<array<string, mixed>> */
    public static function catalog(): array
    {
        return array_values(array_map(static function (array $addon): array {
            unset($addon['packages']);

            return $addon;
        }, self::CATALOG));
    }

    /** @return list<string> */
    public static function normalize(array $ids): array
    {
        $selected = [];
        foreach ($ids as $id) {
            if (is_string($id)) {
                $selected[strtolower(trim($id))] = true;
            }
        }

        return array_values(array_filter(self::ids(), static fn (string $id): bool => isset($selected[$id])));
    }

    /** @return list<string> */
    public static function labels(array $ids): array
    {
        return array_map(static fn (string $id): string => (string) self::CATALOG[$id]['name'], self::normalize($ids));
    }

    public static function addon(string $id): ?array
    {
        $addon = self::CATALOG[$id] ?? null;
        if ($addon === null) {
            return null;
        }
        unset($addon['packages']);

        return $addon;
    }

    /**
     * Whether a runtime renders a Cloud Panel Dockerfile we can extend with add-ons.
     */
    public static function supportsRuntime(string $runtime, ?RuntimeTemplate $template = null): bool
    {
        if ($runtime === 'auto') {
            return true;
        }
        if (in_array($runtime, ['dockerfile', 'docker_compose', 'image', 'static', 'react', 'vue'], true)) {
            return false;
        }
        $base = RuntimeService::baseRuntime($runtime, $template);

        return in_array($base, self::SUPPORTED_BASE_RUNTIMES, true);
    }

    /**
     * Insert add-on installation steps into the final runtime stage of a
     * rendered Dockerfile. Returns the Dockerfile unchanged when no add-ons
     * are selected.
     */
    public function injectIntoDockerfile(string $dockerfile, array $addonIds): string
    {
        $addons = self::normalize($addonIds);
        if ($addons === []) {
            return $dockerfile;
        }

        $lines = preg_split('/\r\n|\n|\r/', $dockerfile) ?: [];
        $lastFromIndex = null;
        $finalImage = '';
        foreach ($lines as $index => $line) {
            if (preg_match('/^\s*FROM\s+(?:--[A-Za-z0-9_-]+=\S+\s+)*(\S+)(?:\s+AS\s+\S+)?\s*$/i', $line, $match)) {
                $lastFromIndex = $index;
                $finalImage = $match[1];
            }
        }
        if ($lastFromIndex === null || $finalImage === '') {
            throw new OperationException('Add-ons could not be installed because the runtime template has no FROM instruction.');
        }

        $distro = $this->detectDistro($finalImage, $dockerfile);
        $block = array_merge(
            ['# Cloud Panel add-ons: '.implode(', ', self::labels($addons))],
            $this->installCommands($addons, $distro),
            $this->envLines($addons),
            [''],
        );
        array_splice($lines, $lastFromIndex + 1, 0, $block);

        return implode("\n", $lines);
    }

    protected function detectDistro(string $image, string $dockerfile): string
    {
        $lower = strtolower($image);
        if (preg_match('/(^|\/)alpine(:|@|$)/', $lower) || str_contains($lower, 'alpine')) {
            return 'apk';
        }
        if (preg_match('/(slim|debian|ubuntu|bookworm|bullseye|trixie|jammy|noble|focal)/', $lower)) {
            return 'apt';
        }
        if (preg_match('/^(node|python|php|composer|nginx|httpd|ruby|maven|openjdk|eclipse-temurin)(:|@)/', $lower)) {
            return 'apt';
        }

        $hasApk = str_contains($dockerfile, 'apk add');
        $hasApt = str_contains($dockerfile, 'apt-get');
        if ($hasApk && ! $hasApt) {
            return 'apk';
        }
        if ($hasApt && ! $hasApk) {
            return 'apt';
        }

        throw new OperationException("Add-ons cannot be installed automatically into the custom base image [{$image}]. Use an Alpine, Debian or Ubuntu based image.");
    }

    /**
     * @param  list<string>  $addons
     * @return list<string>
     */
    protected function installCommands(array $addons, string $distro): array
    {
        $packages = [];
        foreach ($addons as $id) {
            foreach (self::CATALOG[$id]['packages'][$distro] ?? [] as $package) {
                $packages[$package] = true;
            }
        }
        $packageList = implode(' ', array_keys($packages));

        $commands = [];
        if ($distro === 'apk') {
            $commands[] = 'RUN apk add --no-cache '.$packageList;
        } else {
            $commands[] = "RUN apt-get update \\\n    && apt-get install -y --no-install-recommends {$packageList} \\\n    && rm -rf /var/lib/apt/lists/*";
        }

        if (in_array('chromium', $addons, true)) {
            $binary = $distro === 'apk' ? '/usr/bin/chromium-browser' : '/usr/bin/chromium';
            $commands[] = "RUN printf '%s\\n' '#!/bin/sh' 'exec {$binary} --no-sandbox --disable-dev-shm-usage \"\$@\"' > /usr/local/bin/cloud-panel-chrome \\\n"
                ."    && chmod 0755 /usr/local/bin/cloud-panel-chrome \\\n"
                ."    && ln -sf /usr/local/bin/cloud-panel-chrome /usr/local/bin/chromium \\\n"
                ."    && ln -sf /usr/local/bin/cloud-panel-chrome /usr/local/bin/chromium-browser \\\n"
                ."    && ln -sf /usr/local/bin/cloud-panel-chrome /usr/local/bin/chrome \\\n"
                ."    && ln -sf /usr/local/bin/cloud-panel-chrome /usr/local/bin/google-chrome \\\n"
                ."    && ln -sf /usr/local/bin/cloud-panel-chrome /usr/local/bin/google-chrome-stable";
        }
        if (in_array('firefox', $addons, true)) {
            $binary = $distro === 'apk' ? '/usr/bin/firefox' : '/usr/bin/firefox-esr';
            $commands[] = "RUN ln -sf {$binary} /usr/local/bin/cloud-panel-firefox \\\n"
                ."    && ln -sf /usr/local/bin/cloud-panel-firefox /usr/local/bin/firefox \\\n"
                ."    && ln -sf /usr/local/bin/cloud-panel-firefox /usr/local/bin/firefox-esr";
        }

        return $commands;
    }

    /**
     * @param  list<string>  $addons
     * @return list<string>
     */
    protected function envLines(array $addons): array
    {
        $env = [];
        if (in_array('chromium', $addons, true)) {
            $env[] = ['CHROME_BIN', '/usr/local/bin/cloud-panel-chrome'];
            $env[] = ['CHROMIUM_BIN', '/usr/local/bin/cloud-panel-chrome'];
            $env[] = ['PUPPETEER_EXECUTABLE_PATH', '/usr/local/bin/cloud-panel-chrome'];
            $env[] = ['PUPPETEER_SKIP_CHROMIUM_DOWNLOAD', 'true'];
        }
        if (in_array('firefox', $addons, true)) {
            $env[] = ['FIREFOX_BIN', '/usr/local/bin/cloud-panel-firefox'];
            $env[] = ['MOZ_HEADLESS', '1'];
        }
        if ($env === []) {
            return [];
        }

        $lines = [];
        $last = count($env) - 1;
        foreach ($env as $index => [$key, $value]) {
            $lines[] = ($index === 0 ? 'ENV ' : '    ')."{$key}={$value}".($index < $last ? ' \\' : '');
        }

        return $lines;
    }
}
