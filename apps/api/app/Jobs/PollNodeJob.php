<?php

namespace App\Jobs;

use App\Models\Node;
use App\Services\NodeService;
use Illuminate\Bus\Queueable;
use Illuminate\Contracts\Queue\ShouldQueue;
use Illuminate\Foundation\Bus\Dispatchable;
use Illuminate\Queue\InteractsWithQueue;
use Illuminate\Queue\SerializesModels;

class PollNodeJob implements ShouldQueue
{
    use Dispatchable, InteractsWithQueue, Queueable, SerializesModels;

    public int $timeout = 60;

    public int $tries = 1;

    public function __construct(public readonly string $nodeId, public readonly bool $syncContainers = false) {}

    public function handle(NodeService $service): void
    {
        $node = Node::find($this->nodeId);
        if ($node) {
            $service->heartbeat($node, $this->syncContainers);
        }
    }
}
