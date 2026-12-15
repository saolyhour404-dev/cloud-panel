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

class RunBackupJob implements ShouldQueue
{
    use Dispatchable, InteractsWithQueue, Queueable, SerializesModels;

    public int $timeout = 2400;

    public int $tries = 1;

    public function __construct(public readonly string $backupId) {}

    public function handle(BackupService $service): void
    {
        $backup = Backup::find($this->backupId);
        if ($backup) {
            $service->perform($backup);
        }
    }

    public function failed(Throwable $exception): void
    {
        Backup::whereKey($this->backupId)->whereIn('status', ['pending', 'running'])->update([
            'status' => 'failed',
            'error_message' => mb_substr($exception->getMessage(), 0, 1500),
            'completed_at' => now(),
        ]);
    }
}
