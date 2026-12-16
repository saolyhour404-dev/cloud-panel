<?php

namespace App\Jobs;

use App\Models\GameServerModpackInstall;
use App\Services\Modrinth\MinecraftModrinthService;
use Illuminate\Bus\Queueable;
use Illuminate\Contracts\Queue\ShouldQueue;
use Illuminate\Foundation\Bus\Dispatchable;
use Illuminate\Queue\InteractsWithQueue;
use Illuminate\Queue\SerializesModels;
use Throwable;

class InstallModpackJob implements ShouldQueue
{
    use Dispatchable, InteractsWithQueue, Queueable, SerializesModels;

    public int $timeout = 3600;

    public int $tries = 1;

    public function __construct(public readonly string $installId) {}

    public function handle(MinecraftModrinthService $service): void
    {
        $service->runModpackInstall($this->installId);
    }

    public function failed(Throwable $exception): void
    {
        GameServerModpackInstall::whereKey($this->installId)
            ->whereIn('status', ['queued', 'installing'])
            ->update([
                'status' => 'failed',
                'error' => mb_substr($exception->getMessage(), 0, 1500),
                'current_step' => 'Failed',
                'finished_at' => now(),
            ]);
    }
}
