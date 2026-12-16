<?php

namespace App\Services;

use App\Exceptions\OperationException;
use Symfony\Component\Process\Process;

class TarService
{
    /**
     * Create a gzip-compressed tar archive of a workspace directory using the
     * system tar binary (no shell interpolation, argument array only).
     *
     * @param  list<string>  $extraExcludes
     */
    public function archiveDirectory(string $sourceDir, string $archivePath, array $extraExcludes = []): void
    {
        $dir = dirname($archivePath);
        if (! is_dir($dir) && ! mkdir($dir, 0775, true) && ! is_dir($dir)) {
            throw new OperationException('Unable to create archive directory.');
        }
        @unlink($archivePath);

        $excludes = array_merge([
            './.git', './node_modules', './.next/cache', './.nuxt', './.output', './.svelte-kit',
            './.cache', './coverage', './__pycache__', './.pytest_cache', './.mypy_cache',
            './.turbo', './.idea', './.vscode', './.DS_Store', './.cloud-panel-tmp',
        ], $extraExcludes);
        // Dependencies are reinstalled inside the isolated build, so exclude local copies
        // from the upload to keep the build context small and fast.
        if (is_file($sourceDir.'/composer.json')) {
            $excludes[] = './vendor';
            $excludes[] = './storage/logs';
            $excludes[] = './storage/framework/cache';
            $excludes[] = './storage/framework/views';
        }
        if (is_file($sourceDir.'/requirements.txt') || is_file($sourceDir.'/pyproject.toml') || is_file($sourceDir.'/Pipfile')) {
            $excludes[] = './.venv';
            $excludes[] = './venv';
        }

        $args = ['tar', '-czf', $archivePath, '-C', $sourceDir];
        foreach ($excludes as $exclude) {
            $args[] = '--exclude='.$exclude;
        }
        $args[] = '.';

        // Use fast gzip level (-1) to drastically cut CPU time when packaging large build contexts.
        $process = new Process($args, null, ['GZIP' => '-1'], null, 900);
        $process->run();
        if (! $process->isSuccessful() || ! is_file($archivePath)) {
            throw new OperationException('Unable to archive build context: '.trim($process->getErrorOutput()));
        }
    }

    public function archiveSize(string $archivePath): int
    {
        return is_file($archivePath) ? (int) filesize($archivePath) : 0;
    }
}
