<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Support\Facades\DB;

return new class extends Migration
{
    /**
     * Existing Minecraft Java servers created before the Java 25 template upgrade
     * still point at the Java 21/17 images. Minecraft 26.x / LATEST needs Java 25,
     * so upgrade those server records; world data in the named volume is untouched.
     */
    public function up(): void
    {
        $java25 = 'itzg/minecraft-server:java25';

        $rows = DB::table('game_servers')
            ->join('game_templates', 'game_templates.id', '=', 'game_servers.game_template_id')
            ->where('game_templates.game', 'minecraft-java')
            ->whereIn('game_servers.image', ['itzg/minecraft-server:java21', 'itzg/minecraft-server:java17'])
            ->get(['game_servers.id', 'game_servers.version']);

        foreach ($rows as $row) {
            $version = strtoupper(trim((string) $row->version));
            if ($version === '' || $version === 'LATEST' || $version === 'SNAPSHOT' || str_starts_with($version, '26.')) {
                DB::table('game_servers')->where('id', $row->id)->update([
                    'image' => $java25,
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
