<?php

namespace App\Console\Commands;

use App\Services\DomainService;
use Illuminate\Console\Command;

class SyncCertificatesCommand extends Command
{
    protected $signature = 'cloud:sync-certificates';

    protected $description = 'Read issued Traefik certificates from online nodes and update certificate and expiry alerts';

    public function handle(DomainService $domains): int
    {
        $summary = $domains->syncCertificates();
        $this->info("Checked {$summary['checked']} domain(s): {$summary['active']} certificate(s) active, {$summary['pending']} pending.");
        foreach ($summary['errors'] as $error) {
            $this->warn($error);
        }

        return self::SUCCESS;
    }
}
