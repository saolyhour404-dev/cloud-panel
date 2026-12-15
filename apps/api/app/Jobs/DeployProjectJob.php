<?php

namespace App\Jobs;

use App\Services\DeploymentService;
use Illuminate\Bus\Queueable;
use Illuminate\Contracts\Queue\ShouldQueue;
use Illuminate\Foundation\Bus\Dispatchable;
use Illuminate\Queue\InteractsWithQueue;
use Illuminate\Queue\SerializesModels;
use Throwable;

class DeployProjectJob implements ShouldQueue
{
    use Dispatchable, InteractsWithQueue, Queueable, SerializesModels;

    public int $timeout = 3600;

    public int $tries = 1;

    public bool $failOnTimeout = true;

    public function __construct(public readonly string $jobId) {}

    public function handle(DeploymentService $service): void
    {
        $service->executeJob($this->jobId);
    }

    public function failed(Throwable $exception): void
    {
        app(DeploymentService::class)->failJob($this->jobId, $exception);
    }
}
