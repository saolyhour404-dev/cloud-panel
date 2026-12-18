<?php

namespace Tests\Feature;

use App\Models\User;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;

class AppCatalogTest extends TestCase
{
    use RefreshDatabase;

    public function test_catalog_exposes_expanded_app_list(): void
    {
        Sanctum::actingAs(User::factory()->create(['is_admin' => true]));

        $response = $this->getJson('/api/catalog')->assertOk();
        $ids = array_column($response->json('data'), 'id');

        foreach (['n8n', 'vaultwarden', 'uptime-kuma', 'minio', 'grafana', 'it-tools', 'syncthing', 'memos', 'excalidraw'] as $expected) {
            $this->assertContains($expected, $ids);
        }
        foreach ($response->json('data') as $app) {
            $this->assertNotEmpty($app['image']);
            $this->assertGreaterThan(0, $app['port']);
            $this->assertArrayHasKey('health_path', $app);
        }
    }
}
