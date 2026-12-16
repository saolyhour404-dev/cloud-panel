<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        Schema::table('projects', function (Blueprint $table) {
            if (! Schema::hasColumn('projects', 'host_port')) {
                $table->unsignedInteger('host_port')->nullable()->after('port');
                $table->index('host_port');
            }
        });

        // Give every existing project a default direct-access port so deployed apps
        // are immediately reachable on http://<node-ip>:<host_port>.
        $used = [];
        foreach (DB::table('projects')->whereNotNull('host_port')->pluck('host_port') as $port) {
            $used[(int) $port] = true;
        }
        foreach (DB::table('projects')->whereNotNull('sftp_port')->pluck('sftp_port') as $port) {
            $used[(int) $port] = true;
        }
        foreach (DB::table('game_servers')->get(['port', 'host_port', 'sftp_port']) as $game) {
            foreach ([$game->port, $game->host_port, $game->sftp_port] as $port) {
                if ($port) {
                    $used[(int) $port] = true;
                }
            }
        }
        foreach (DB::table('database_instances')->whereNotNull('public_port')->pluck('public_port') as $port) {
            $used[(int) $port] = true;
        }

        $candidate = 10000;
        foreach (DB::table('projects')->whereNull('host_port')->orderBy('created_at')->pluck('id') as $id) {
            while (isset($used[$candidate])) {
                $candidate++;
                if ($candidate > 60000) {
                    break 2;
                }
            }
            $used[$candidate] = true;
            DB::table('projects')->where('id', $id)->update(['host_port' => $candidate]);
        }
    }

    public function down(): void
    {
        Schema::table('projects', function (Blueprint $table) {
            if (Schema::hasColumn('projects', 'host_port')) {
                $table->dropIndex(['host_port']);
                $table->dropColumn('host_port');
            }
        });
    }
};
