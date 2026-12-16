<?php

$origins = array_values(array_filter(array_map('trim', explode(',', (string) env('CORS_ALLOWED_ORIGINS', env('FRONTEND_URL', 'http://localhost:3000'))))));
$isLocal = in_array(strtolower((string) env('APP_ENV', 'production')), ['local', 'testing'], true);
if ($isLocal) {
    $origins = array_values(array_unique(array_merge($origins, ['http://localhost:3000', 'http://127.0.0.1:3000'])));
}

return [
    'paths' => ['api/*', 'sanctum/csrf-cookie'],
    'allowed_methods' => ['*'],
    'allowed_origins' => $origins,
    'allowed_origins_patterns' => [],
    'allowed_headers' => ['*'],
    'exposed_headers' => ['Content-Disposition', 'X-Backup-Filename'],
    'max_age' => 600,
    'supports_credentials' => true,
];
