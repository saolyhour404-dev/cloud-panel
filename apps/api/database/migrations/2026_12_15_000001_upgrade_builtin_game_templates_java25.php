<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Support\Facades\DB;

return new class extends Migration
{
    /**
     * Upgrade built-in Minecraft Java templates to the Java 25 runtime image.
     *
     * Minecraft 26.x server jars are compiled for Java 25 (class file version 69)
     * and fail on the previous java21 image with UnsupportedClassVersionError.
     * Custom templates are never touched; older Java images stay available.
     */
    public function up(): void
    {
        $now = now();
        $images = [
            'java25' => 'itzg/minecraft-server:java25',
            'java21' => 'itzg/minecraft-server:java21',
            'java17' => 'itzg/minecraft-server:java17',
        ];

        $templates = DB::table('game_templates')
            ->where('is_builtin', true)
            ->whereIn('slug', [
                'minecraft-java', 'minecraft-paper', 'minecraft-purpur', 'minecraft-fabric',
                'minecraft-forge', 'minecraft-neoforge', 'minecraft-velocity', 'minecraft-waterfall',
            ])
            ->get();

        foreach ($templates as $template) {
            $current = json_decode((string) $template->docker_images, true);
            $current = is_array($current) ? $current : [];
            $default = (string) $template->default_image;
            if ($default === '' || str_starts_with($default, 'itzg/minecraft-server')) {
                $default = $images['java25'];
            }
            DB::table('game_templates')->where('id', $template->id)->update([
                'docker_images' => json_encode(array_merge($current, $images)),
                'default_image' => $default,
                'updated_at' => $now,
            ]);
        }
    }

    public function down(): void
    {
        // Forward-only data upgrade; Java 25 templates stay available.
    }
};
