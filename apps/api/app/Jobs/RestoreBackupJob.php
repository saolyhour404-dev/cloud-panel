<?php

namespace App\Jobs;

use App\Models\Backup;
use App\Services\BackupService;
use Illuminate\Bus\Queueable;
use Illuminate\Contracts\Queue\ShouldQueue;
use Illuminate\Foundation\Bus\Dispatchable;
use Illuminate\Queue\InteractsWithQueue;
use Illuminate\Queue\SerializesModels;
use Throwable;

class RestoreBackupJob implements ShouldQueue
{
    use Dispatchable, InteractsWithQueue, Queueable, SerializesModels;

    public int $timeout = 2400;

    public int $tries = 1;

    public function __construct(public readonly string $backupId) {}

    public function handle(BackupService $service): void
    {
        $backup = Backup::find($this->backupId);
        if ($backup) {
            $service->restore($backup);
        }
    }

    public function failed(Throwable $exception): void
    {
        Backup::whereKey($this->backupId)->where('status', 'restoring')->update([
            'status' => 'completed',
            'error_message' => 'Restore failed: '.mb_substr($exception->getMessage(), 0, 1000),
        ]);
    }
}
