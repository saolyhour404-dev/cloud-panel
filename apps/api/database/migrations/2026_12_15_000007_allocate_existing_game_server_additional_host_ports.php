<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Support\Facades\DB;

return new class extends Migration
{
    /**
     * Additional ports (e.g. Minecraft RCON 25575) previously reused the container
     * port on the host for every server on a node. Give each existing server a
     * unique host port so several game servers can run side by side.
     */
    public function up(): void
    {
        $servers = DB::table('game_servers')->orderBy('created_at')->get();
        $usedByNode = [];

        foreach ($servers as $server) {
            $node = (string) $server->node_id;
            $usedByNode[$node] ??= [];
            $primary = (int) ($server->host_port ?: $server->port);
            if ($primary > 0) {
                $usedByNode[$node][$primary] = true;
            }
            if ($server->sftp_port) {
                $usedByNode[$node][(int) $server->sftp_port] = true;
            }
        }

        foreach (DB::table('projects')->whereNotNull('node_id')->get(['node_id', 'host_port', 'sftp_port']) as $project) {
            $node = (string) $project->node_id;
            $usedByNode[$node] ??= [];
            if ($project->host_port) {
                $usedByNode[$node][(int) $project->host_port] = true;
            }
            if ($project->sftp_port) {
                $usedByNode[$node][(int) $project->sftp_port] = true;
            }
        }

        foreach (DB::table('database_instances')->whereNotNull('public_port')->get(['node_id', 'public_port']) as $database) {
            $node = (string) $database->node_id;
            $usedByNode[$node] ??= [];
            $usedByNode[$node][(int) $database->public_port] = true;
        }

        foreach ($servers as $server) {
            $extras = json_decode((string) $server->additional_ports, true);
            if (! is_array($extras) || $extras === []) {
                continue;
            }
            $node = (string) $server->node_id;
            $usedByNode[$node] ??= [];
            $changed = false;

            foreach ($extras as $index => $extra) {
                if (! is_array($extra) || empty($extra['port'])) {
                    continue;
                }
                $containerPort = (int) $extra['port'];
                $current = isset($extra['host_port']) && $extra['host_port'] ? (int) $extra['host_port'] : null;

                if ($current !== null && ! isset($usedByNode[$node][$current])) {
                    $usedByNode[$node][$current] = true;
                    continue;
                }

                $candidate = $containerPort;
                if (isset($usedByNode[$node][$candidate])) {
                    $candidate = null;
                    foreach ([[30000, 39999], [25000, 29999], [40000, 50000]] as [$min, $max]) {
                        for ($i = 0; $i < 800; $i++) {
                            $try = random_int($min, $max);
                            if (! isset($usedByNode[$node][$try])) {
                                $candidate = $try;
                                break 2;
                            }
                        }
                    }
                }
                if ($candidate === null) {
                    continue;
                }
                $extras[$index]['host_port'] = $candidate;
                $usedByNode[$node][$candidate] = true;
                $changed = true;
            }

            if ($changed) {
                DB::table('game_servers')->where('id', $server->id)->update([
                    'additional_ports' => json_encode($extras),
                    'updated_at' => now(),
                ]);
            }
        }
    }

    public function down(): void
    {
        // Forward-only data upgrade.
    }
};
