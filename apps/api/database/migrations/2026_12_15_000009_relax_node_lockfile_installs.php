<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Support\Facades\DB;

return new class extends Migration
{
    /**
     * Upgraded built-in Node.js / Next.js / React templates fall back to a normal
     * install when a committed lockfile is out of sync with package.json (a very
     * common cause of failed frontend builds across pnpm/yarn/npm major versions).
     * Customized templates are left untouched.
     */
    public function up(): void
    {
        $now = now();
        $strict = 'RUN if [ -f pnpm-lock.yaml ]; then npm install -g pnpm && pnpm install --frozen-lockfile; elif [ -f yarn.lock ]; then npm install -g yarn && yarn install --frozen-lockfile; elif [ -f package-lock.json ]; then npm ci; else npm install; fi';
        $relaxed = 'RUN if [ -f pnpm-lock.yaml ]; then npm install -g pnpm && (pnpm install --frozen-lockfile || pnpm install); elif [ -f yarn.lock ]; then npm install -g yarn && (yarn install --frozen-lockfile || yarn install); elif [ -f package-lock.json ]; then (npm ci || npm install); else npm install; fi';

        foreach (['node', 'next', 'react'] as $slug) {
            $row = DB::table('runtime_templates')->where('slug', $slug)->where('is_builtin', true)->first();
            if (! $row) {
                continue;
            }
            $dockerfile = (string) ($row->dockerfile ?? '');
            if (! str_contains($dockerfile, $strict)) {
                continue;
            }
            DB::table('runtime_templates')->where('id', $row->id)->update([
                'dockerfile' => str_replace($strict, $relaxed, $dockerfile),
                'updated_at' => $now,
            ]);
        }
    }

    public function down(): void
    {
        // Forward-only data upgrade.
    }
};
