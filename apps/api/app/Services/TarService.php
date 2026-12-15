<?php

namespace App\Services;

use App\Exceptions\OperationException;
use Symfony\Component\Process\Process;

class TarService
{
    /**
     * Create a gzip-compressed tar archive of a workspace directory using the
     * system tar binary (no shell interpolation, argument array only).
     */
    public function archiveDirectory(string $sourceDir, string $archivePath): void
    {
        $dir = dirname($archivePath);
        if (! is_dir($dir) && ! mkdir($dir, 0775, true) && ! is_dir($dir)) {
            throw new OperationException('Unable to create archive directory.');
        }
        @unlink($archivePath);

        $process = new Process(
            ['tar', '-czf', $archivePath, '-C', $sourceDir, '--exclude=./.git', '--exclude=./node_modules', '--exclude=./.next/cache', '.'],
            null,
            null,
            null,
            900,
        );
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
