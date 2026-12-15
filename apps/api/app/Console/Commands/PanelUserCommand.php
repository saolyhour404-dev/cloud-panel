<?php

namespace App\Console\Commands;

use App\Models\User;
use Illuminate\Console\Command;
use Illuminate\Support\Facades\Hash;
use Illuminate\Support\Str;
use Illuminate\Validation\Rules\Password;
use Illuminate\Support\Facades\Validator;

class PanelUserCommand extends Command
{
    protected $signature = 'cloud:user
        {email : Administrator email address}
        {--name= : Display name}
        {--password= : New password (omit to generate a strong random password)}
        {--reset : Reset the password of an existing administrator}';

    protected $description = 'Create the private administrator account or reset its password';

    public function handle(): int
    {
        $email = strtolower(trim((string) $this->argument('email')));
        if (! filter_var($email, FILTER_VALIDATE_EMAIL)) {
            $this->error('Enter a valid email address.');

            return self::FAILURE;
        }
        $existing = User::where('email', $email)->first();
        if ($existing && ! $this->option('reset')) {
            $this->error('An account with this email already exists. Use --reset to change its password.');

            return self::FAILURE;
        }
        $password = (string) ($this->option('password') ?: Str::password(24, symbols: true));
        $validator = Validator::make(['password' => $password], ['password' => [Password::min(12)->letters()->mixedCase()->numbers()->symbols()]]);
        if ($validator->fails()) {
            foreach ($validator->errors()->all() as $message) {
                $this->error($message);
            }

            return self::FAILURE;
        }

        if ($existing) {
            $existing->forceFill(['password' => Hash::make($password), 'is_admin' => true])->save();
            $existing->tokens()->delete();
            $this->info("Password reset for {$email}. All API tokens were revoked.");
        } else {
            User::create([
                'name' => (string) ($this->option('name') ?: 'Administrator'),
                'email' => $email,
                'password' => Hash::make($password),
                'is_admin' => true,
            ]);
            $this->info("Administrator {$email} created.");
        }
        if (! $this->option('password')) {
            $this->warn("Generated password (store it now): {$password}");
        }

        return self::SUCCESS;
    }
}
