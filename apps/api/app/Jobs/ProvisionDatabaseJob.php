<?php

namespace App\Jobs;

use App\Models\DatabaseInstance;
use App\Services\DatabaseService;
use Illuminate\Bus\Queueable;
use Illuminate\Contracts\Queue\ShouldQueue;
use Illuminate\Foundation\Bus\Dispatchable;
use Illuminate\Queue\InteractsWithQueue;
use Illuminate\Queue\SerializesModels;
use Throwable;

class ProvisionDatabaseJob implements ShouldQueue
{
    use Dispatchable, InteractsWithQueue, Queueable, SerializesModels;

    public int $timeout = 900;

    public int $tries = 1;

    public function __construct(public readonly string $databaseId) {}

    public function handle(DatabaseService $service): void
    {
        $database = DatabaseInstance::find($this->databaseId);
        if ($database) {
            $service->provision($database);
        }
    }

    public function failed(Throwable $exception): void
    {
        DatabaseInstance::whereKey($this->databaseId)->update([
            'status' => 'error',
            'health_status' => 'unhealthy',
            'last_error' => mb_substr($exception->getMessage(), 0, 1000),
        ]);
    }
}
