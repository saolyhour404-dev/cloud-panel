<?php

namespace App\Console\Commands;

use App\Services\BackupService;
use Illuminate\Console\Command;

class RunScheduledBackupsCommand extends Command
{
    protected $signature = 'cloud:backups:run';

    protected $description = 'Dispatch due scheduled backups';

    public function handle(BackupService $backups): int
    {
        $ids = $backups->runScheduled();
        $this->info(count($ids).' scheduled backup(s) dispatched.');

        return self::SUCCESS;
    }
}
