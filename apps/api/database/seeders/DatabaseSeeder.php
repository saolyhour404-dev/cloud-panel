<?php

namespace Database\Seeders;

use App\Models\User;
use Illuminate\Database\Seeder;
use Illuminate\Support\Str;

class DatabaseSeeder extends Seeder
{
    public function run(): void
    {
        $this->call([RuntimeTemplateSeeder::class, GameTemplateSeeder::class]);

        $email = strtolower((string) (env('ADMIN_EMAIL') ?: 'admin@example.com'));
        if (! User::where('email', $email)->exists()) {
            $password = (string) env('ADMIN_PASSWORD');
            $generated = false;
            if ($password === '') {
                $password = Str::password(20, symbols: true);
                $generated = true;
            }
            User::create([
                'name' => (string) (env('ADMIN_NAME') ?: 'Administrator'),
                'email' => $email,
                'password' => $password,
                'is_admin' => true,
            ]);
            $this->command?->info("Admin account created: {$email}");
            if ($generated) {
                $this->command?->warn("Generated admin password (store it now, it will not be shown again): {$password}");
            }
        }
    }
}
