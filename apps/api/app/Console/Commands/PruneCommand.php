<?php

namespace App\Console\Commands;

use App\Services\BackupService;
use App\Services\MonitoringService;
use Illuminate\Console\Command;
use Illuminate\Support\Facades\File;

class PruneCommand extends Command
{
    protected $signature = 'cloud:prune {--metrics-days=30}';

    protected $description = 'Prune old metrics, expired backups and abandoned build workspaces';

    public function handle(MonitoringService $monitoring, BackupService $backups): int
    {
        $metrics = $monitoring->pruneMetrics(max(1, (int) $this->option('metrics-days')));
        $backupCount = $backups->prune();

        $workspaceRoot = rtrim((string) config('panel.build_workspace_root'), '/\\');
        $removedDirs = 0;
        if (is_dir($workspaceRoot)) {
            foreach (glob($workspaceRoot.DIRECTORY_SEPARATOR.'*', GLOB_ONLYDIR) ?: [] as $projectDir) {
                $newest = 0;
                foreach (glob($projectDir.DIRECTORY_SEPARATOR.'*') ?: [] as $file) {
                    $newest = max($newest, @filemtime($file) ?: 0);
                }
                if ($newest > 0 && $newest < now()->subHours(24)->getTimestamp()) {
                    File::deleteDirectory($projectDir);
                    $removedDirs++;
                }
            }
        }

        // Abandoned Modrinth download temp files / modpack working directories.
        $removedModrinth = 0;
        $modrinthRoot = storage_path('app/modrinth');
        if (is_dir($modrinthRoot)) {
            $cutoff = now()->subHours(24)->getTimestamp();
            foreach (scandir($modrinthRoot) ?: [] as $entry) {
                if ($entry === '.' || $entry === '..') {
                    continue;
                }
                $full = $modrinthRoot.DIRECTORY_SEPARATOR.$entry;
                $mtime = @filemtime($full) ?: 0;
                if ($mtime > 0 && $mtime < $cutoff) {
                    is_dir($full) ? File::deleteDirectory($full) : @unlink($full);
                    $removedModrinth++;
                }
            }
        }

        $this->info("Pruned {$metrics} metric rows, {$backupCount} expired backups, {$removedDirs} workspace(s), {$removedModrinth} Modrinth temp file(s).");

        return self::SUCCESS;
    }
}
