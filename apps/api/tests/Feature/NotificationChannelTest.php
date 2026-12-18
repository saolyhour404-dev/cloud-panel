<?php

namespace Tests\Feature;

use App\Models\User;
use App\Services\AlertService;
use App\Services\SettingsService;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Mail;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;

class NotificationChannelTest extends TestCase
{
    use RefreshDatabase;

    private function admin(): User
    {
        return User::factory()->create(['is_admin' => true]);
    }

    public function test_settings_save_smtp_and_channel_filters_without_leaking_password(): void
    {
        Sanctum::actingAs($this->admin());
        $response = $this->putJson('/api/settings', [
            'smtp_host' => 'smtp.example.com',
            'smtp_port' => 587,
            'smtp_username' => 'alerts@example.com',
            'smtp_password' => 'super-smtp-secret',
            'smtp_encryption' => 'tls',
            'mail_from_address' => 'alerts@example.com',
            'alert_email_to' => 'admin@example.com',
            'notify_email_enabled' => true,
            'notify_email_min_severity' => 'warning',
            'notify_discord_enabled' => false,
            'notify_discord_min_severity' => 'critical',
        ])->assertOk();

        $settings = $response->json('data.settings');
        $this->assertSame('smtp.example.com', $settings['smtp_host']);
        $this->assertTrue($settings['smtp_password_set']);
        $this->assertTrue($settings['email_configured']);
        $this->assertArrayNotHasKey('smtp_password', $settings);
        $this->assertStringNotContainsString('super-smtp-secret', $response->getContent());
        $this->assertSame('warning', $settings['notify_email_min_severity']);
        $this->assertFalse($settings['notify_discord_enabled']);

        $this->putJson('/api/settings', ['smtp_encryption' => 'bogus'])->assertStatus(422);
        $this->putJson('/api/settings', ['alert_email_to' => 'not-an-email'])->assertStatus(422);
    }

    public function test_channel_enable_and_min_severity_filter_dispatch(): void
    {
        $settings = app(SettingsService::class);
        $settings->set('notify_discord_enabled', false);
        $settings->set('notify_email_enabled', true);
        $settings->set('notify_email_min_severity', 'warning');
        $settings->set('notify_telegram_enabled', true);
        $settings->set('notify_telegram_min_severity', 'info');

        $alerts = app(AlertService::class);
        $method = new \ReflectionMethod($alerts, 'channelAllows');
        $method->setAccessible(true);

        $this->assertFalse($method->invoke($alerts, 'discord', 'critical'));
        $this->assertFalse($method->invoke($alerts, 'email', 'info'));
        $this->assertTrue($method->invoke($alerts, 'email', 'warning'));
        $this->assertTrue($method->invoke($alerts, 'email', 'critical'));
        $this->assertTrue($method->invoke($alerts, 'telegram', 'info'));
    }

    public function test_email_test_notification_sends_via_configured_smtp(): void
    {
        Sanctum::actingAs($this->admin());
        Mail::fake();
        $settings = app(SettingsService::class);
        $settings->setMany([
            'smtp_host' => 'smtp.example.com',
            'smtp_port' => 587,
            'smtp_encryption' => 'tls',
            'alert_email_to' => 'admin@example.com',
        ]);

        $this->postJson('/api/settings/test-notification', ['channel' => 'email'])
            ->assertOk()
            ->assertJsonPath('data.channel', 'email');
    }
}
