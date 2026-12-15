<?php

namespace App\Console\Commands;

use App\Models\Node;
use App\Services\NodeService;
use Illuminate\Console\Command;

class EnsureLocalNodeCommand extends Command
{
    protected $signature = 'cloud:ensure-local-node {--url= : Override agent URL} {--token= : Override agent token} {--name=local-node}';

    protected $description = 'Create or update the bundled local agent as a node and wait for its first heartbeat';

    public function handle(NodeService $nodes): int
    {
        $url = rtrim((string) ($this->option('url') ?: env('LOCAL_AGENT_URL', 'http://agent:9090')), '/');
        $token = (string) ($this->option('token') ?: env('LOCAL_AGENT_TOKEN', ''));
        if ($token === '') {
            $this->warn('LOCAL_AGENT_TOKEN is empty; skipping local node bootstrap.');

            return self::SUCCESS;
        }
        $name = (string) $this->option('name');
        $node = Node::updateOrCreate(
            ['name' => $name],
            [
                'agent_url' => $url,
                'agent_token' => $token,
                'roles' => ['web', 'game', 'database', 'general'],
                'labels' => array_filter(['public_ip' => env('PANEL_PUBLIC_IP')]),
                'location' => env('PANEL_NODE_LOCATION', 'Local Docker host'),
                'is_local' => true,
                'status' => 'pending',
            ],
        );

        $reached = false;
        for ($attempt = 1; $attempt <= 15; $attempt++) {
            if ($nodes->heartbeat($node->fresh(), true)) {
                $reached = true;
                break;
            }
            sleep(2);
        }
        $this->info($reached ? "Local node [{$name}] is online at {$url}." : "Local node [{$name}] saved, but the agent at {$url} is not reachable yet.");

        return self::SUCCESS;
    }
}
