<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Support\Facades\DB;

return new class extends Migration
{
    /**
     * Let every built-in game template accept ANY version, not just a fixed
     * shortlist. VERSION becomes a free-text field with suggestions (datalist)
     * instead of a closed dropdown. Custom templates are never touched.
     */
    public function up(): void
    {
        $now = now();
        $rows = DB::table('game_templates')->where('is_builtin', true)->get();

        foreach ($rows as $row) {
            $variables = json_decode((string) $row->variables, true);
            if (! is_array($variables)) {
                continue;
            }
            $changed = false;
            foreach ($variables as &$variable) {
                if (! is_array($variable) || ($variable['key'] ?? null) !== 'VERSION') {
                    continue;
                }
                $variable['type'] = 'text';
                if (in_array($row->game, ['minecraft-java', 'minecraft-bedrock'], true)) {
                    $variable['description'] = $row->game === 'minecraft-bedrock'
                        ? 'Any Bedrock Dedicated Server version: LATEST or a specific version such as 1.21.60. Type any value.'
                        : 'Any version supported by the image: LATEST, 26.4, 1.21.4, 1.20.1, 1.16.5, 1.12.2, a snapshot, or a Paper/Forge build. Type any value.';
                }
                $changed = true;
            }
            unset($variable);

            if (! $changed) {
                continue;
            }
            $update = [
                'variables' => json_encode($variables),
                'updated_at' => $now,
            ];
            if ($row->game === 'minecraft-java') {
                $update['version_options'] = json_encode(['LATEST', '26.4', '1.21.4', '1.21.1', '1.20.6', '1.20.4', '1.20.1', '1.19.4', '1.18.2', '1.16.5', '1.12.2']);
                $update['default_version'] = 'LATEST';
            }
            DB::table('game_templates')->where('id', $row->id)->update($update);
        }
    }

    public function down(): void
    {
        // Forward-only data upgrade.
    }
};
