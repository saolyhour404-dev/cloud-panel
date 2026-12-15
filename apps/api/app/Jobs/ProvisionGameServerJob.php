<?php

namespace App\Jobs;

use App\Models\GameServer;
use App\Services\GameServerService;
use Illuminate\Bus\Queueable;
use Illuminate\Contracts\Queue\ShouldQueue;
use Illuminate\Foundation\Bus\Dispatchable;
use Illuminate\Queue\InteractsWithQueue;
use Illuminate\Queue\SerializesModels;
use Throwable;

class ProvisionGameServerJob implements ShouldQueue
{
    use Dispatchable, InteractsWithQueue, Queueable, SerializesModels;

    public int $timeout = 1200;

    public int $tries = 1;

    public function __construct(public readonly string $gameServerId) {}

    public function handle(GameServerService $service): void
    {
        $server = GameServer::find($this->gameServerId);
        if ($server) {
            $service->provision($server);
        }
    }

    public function failed(Throwable $exception): void
    {
        GameServer::whereKey($this->gameServerId)->update([
            'status' => 'error',
            'install_status' => 'failed',
            'last_error' => mb_substr($exception->getMessage(), 0, 1500),
        ]);
    }
}
