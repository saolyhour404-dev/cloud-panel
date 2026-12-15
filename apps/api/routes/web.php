<?php

use Illuminate\Support\Facades\Route;

// The API has no public web UI. The dashboard is served separately (Next.js) and
// talks to /api/*. Keep the root minimal and free of framework fingerprinting.
Route::get('/', fn () => response()->json([
    'service' => 'cloud-panel-api',
    'version' => '1.0.0',
    'health' => '/api/health',
    'authentication' => 'Private, admin-only. See docs/api.md.',
]));
