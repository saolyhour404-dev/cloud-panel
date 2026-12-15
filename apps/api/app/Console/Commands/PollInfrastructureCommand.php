<?php

namespace App\Console\Commands;

use App\Models\DatabaseInstance;
use App\Models\GameServer;
use App\Models\Node;
use App\Services\DatabaseService;
use App\Services\GameServerService;
use App\Services\MonitoringService;
use App\Services\NodeService;
use Illuminate\Console\Command;

class PollInfrastructureCommand extends Command
{
    protected $signature = 'cloud:poll';

    protected $description = 'Poll node agents for heartbeats/metrics and refresh workload health';

    public function handle(NodeService $nodes, MonitoringService $monitoring, DatabaseService $databases, GameServerService $games): int
    {
        $online = 0;
        foreach (Node::all() as $node) {
            if ($nodes->heartbeat($node, true)) {
                $online++;
            }
        }
        $nodes->markStaleNodesOffline();
        $monitoring->refreshApplications();

        foreach (DatabaseInstance::with('node')->whereNotIn('status', ['provisioning'])->get() as $database) {
            $databases->refreshHealth($database);
        }
        foreach (GameServer::with(['node', 'template'])->whereNotIn('status', ['installing', 'starting', 'stopping'])->get() as $server) {
            $games->refreshStatus($server);
        }

        $this->info("Polled ".Node::count()." node(s); {$online} reachable.");

        return self::SUCCESS;
    }
}
