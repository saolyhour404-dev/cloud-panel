<?php

namespace App\Services;

use App\Models\CloudflareAccount;
use App\Models\Domain;
use App\Models\DnsRecord;
use App\Models\Node;
use App\Models\Project;
use App\Models\SslCertificate;
use App\Services\Agent\AgentClient;
use App\Services\Agent\AgentException;
use App\Services\Cloudflare\CloudflareException;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Str;
use Illuminate\Validation\ValidationException;

class DomainService
{
    public function __construct(
        private readonly TraefikService $traefik,
        private readonly SettingsService $settings,
        private readonly CloudflareService $cloudflare,
        private readonly AlertService $alerts,
    ) {}

    public function dnsTargetFor(Domain $domain): ?string
    {
        if ($domain->dns_target) {
            return $domain->dns_target;
        }
        $project = $domain->project;
        $node = $project?->node;
        if ($node && is_array($node->labels) && ! empty($node->labels['public_ip'])) {
            return (string) $node->labels['public_ip'];
        }
        $default = $this->settings->get('default_dns_target');

        return is_string($default) && $default !== '' ? $default : null;
    }

    public function verificationHost(Domain $domain): string
    {
        return '_cloud-panel-verify.'.ltrim($domain->host, '*.');
    }

    public function verificationValue(Domain $domain): string
    {
        return 'cloud-panel-verify='.$domain->verification_token;
    }

    public function routingRecordType(string $target): string
    {
        if (filter_var($target, FILTER_VALIDATE_IP, FILTER_FLAG_IPV4)) {
            return 'A';
        }
        if (filter_var($target, FILTER_VALIDATE_IP, FILTER_FLAG_IPV6)) {
            return 'AAAA';
        }

        return 'CNAME';
    }

    /**
     * Create or update Cloudflare DNS records for a domain (routing + TXT verification).
     * Errors are stored on the domain and returned as false rather than thrown.
     */
    public function syncCloudflare(Domain $domain): bool
    {
        if ($domain->dns_mode !== 'cloudflare') {
            return true;
        }
        try {
            $account = $domain->cloudflareAccount;
            if (! $account || ! $domain->cloudflare_zone_id || ! $domain->cloudflare_zone_name) {
                throw new \App\Exceptions\OperationException('Cloudflare account or zone is not configured for this domain.');
            }
            $target = $this->dnsTargetFor($domain);
            if (! $target) {
                throw new \App\Exceptions\OperationException('No DNS target is configured. Set dns_target on the domain, add a public_ip label to the node, or set a default DNS target in Settings.');
            }
            $routingType = $this->routingRecordType($target);

            $records = [
                [
                    'type' => $routingType,
                    'name' => $domain->host,
                    'content' => $target,
                    'ttl' => 1,
                    'proxied' => (bool) $domain->proxied,
                ],
                [
                    'type' => 'TXT',
                    'name' => $this->verificationHost($domain),
                    'content' => $this->verificationValue($domain),
                    'ttl' => 1,
                    'proxied' => false,
                ],
            ];

            foreach ($records as $payload) {
                $record = DnsRecord::firstOrNew([
                    'domain_id' => $domain->id,
                    'type' => $payload['type'],
                    'name' => strtolower($payload['name']),
                ]);
                $record->fill([
                    'cloudflare_account_id' => $account->id,
                    'zone_id' => $domain->cloudflare_zone_id,
                    'content' => $payload['content'],
                    'ttl' => $payload['ttl'],
                    'proxied' => $payload['type'] !== 'TXT' && $payload['proxied'],
                ]);
                $record->save();
                $this->cloudflare->pushRecord($record, $account, $domain->cloudflare_zone_name);
            }
            $domain->update(['error_message' => null]);

            return true;
        } catch (\Throwable $e) {
            $domain->update(['error_message' => Str::limit($e->getMessage(), 500)]);

            return false;
        }
    }

    public function verify(Domain $domain): Domain
    {
        $domain->loadMissing(['project.node', 'cloudflareAccount']);
        $domain->update(['status' => 'verifying', 'last_checked_at' => now(), 'error_message' => null]);

        if ($this->traefik->isInternalHost($domain->host)) {
            $domain->update(['verified_at' => now(), 'status' => 'active', 'error_message' => null]);
            $this->ensureCertificateRecord($domain);
            $this->alerts->resolve('domain_verification_failed', $domain);
            app(DeploymentService::class)->queueRoutingSync($domain->project);

            return $domain->fresh(['certificate', 'dnsRecords', 'project']);
        }

        if ($domain->dns_mode === 'cloudflare') {
            if (! $domain->cloudflareAccount || $domain->cloudflareAccount->status !== 'active') {
                $this->fail($domain, 'Connect and verify a Cloudflare account before verifying this domain.');

                throw ValidationException::withMessages(['domain' => [$domain->error_message]]);
            }
            if (! $this->syncCloudflare($domain)) {
                $message = $domain->fresh()->error_message ?: 'Cloudflare DNS records could not be created.';
                $this->fail($domain, $message);

                throw ValidationException::withMessages(['domain' => [$message]]);
            }
            $failed = $domain->dnsRecords()->where('status', '!=', 'active')->exists();
            if ($failed) {
                $this->fail($domain, 'Some Cloudflare DNS records failed to sync. Check the record errors and retry.');

                throw ValidationException::withMessages(['domain' => [$domain->error_message]]);
            }
            $domain->update(['verified_at' => now(), 'status' => 'active', 'error_message' => null]);
            $this->ensureCertificateRecord($domain);
            $this->alerts->resolve('domain_verification_failed', $domain);
            app(DeploymentService::class)->queueRoutingSync($domain->project);

            return $domain->fresh(['certificate', 'dnsRecords', 'project']);
        }

        // Manual DNS mode. The easiest path: the hostname already resolves to this
        // server (A/AAAA/CNAME record) — that proves routing and activates HTTPS in
        // one click. The TXT ownership challenge remains supported as a fallback.
        $propagation = $this->checkPropagation($domain);
        $routingVerified = $this->routingMatchesTarget($propagation);
        if (! $routingVerified) {
            if (! $propagation['txt_verified']) {
                $expected = $propagation['expected'];
                $targetHint = $expected && $expected !== '' ? "to {$expected}" : 'to your server public IP';
                $message = "DNS is not pointing here yet. Create an A/AAAA/CNAME record for {$domain->host} {$targetHint}, then click Verify domain again. Alternatively add the TXT record {$propagation['txt_name']} = \"{$propagation['txt_value']}\".";
            } else {
                $observed = $propagation['observed'] ? implode(', ', $propagation['observed']) : 'nothing';
                $message = "TXT verified, but {$domain->host} currently resolves to {$observed}".($propagation['expected'] ? " instead of {$propagation['expected']}" : '').'. Update the A/AAAA/CNAME record and try again.';
            }
            $this->fail($domain, $message);

            throw ValidationException::withMessages(['domain' => [$message]]);
        }

        $domain->update(['verified_at' => now(), 'status' => 'active', 'error_message' => null]);
        $this->ensureCertificateRecord($domain);
        $this->alerts->resolve('domain_verification_failed', $domain);
        app(DeploymentService::class)->queueRoutingSync($domain->project);

        return $domain->fresh(['certificate', 'dnsRecords', 'project']);
    }

    protected function fail(Domain $domain, string $message): void
    {
        $domain->update(['status' => $domain->verified_at ? 'active' : 'error', 'error_message' => Str::limit($message, 500), 'last_checked_at' => now()]);
        $this->alerts->raise('domain_verification_failed', 'warning', "Domain verification failed: {$domain->host}", Str::limit($message, 300), $domain);
    }

    /**
     * True when a non-wildcard hostname resolves to the configured routing target.
     * This is enough to activate routing without a separate TXT ownership record.
     *
     * @param  array{expected?: string|null, observed?: list<string>, routing_ok?: bool, wildcard?: bool}  $propagation
     */
    public function routingMatchesTarget(array $propagation): bool
    {
        return empty($propagation['wildcard'])
            && ! empty($propagation['expected'])
            && ! empty($propagation['routing_ok']);
    }

    /** Create or refresh the certificate status row after SSL settings change. */
    public function refreshCertificate(Domain $domain): ?SslCertificate
    {
        $domain->loadMissing('project.node');

        return $this->ensureCertificateRecord($domain);
    }

    protected function ensureCertificateRecord(Domain $domain): ?SslCertificate
    {
        if (! $domain->ssl_enabled) {
            $domain->certificate()->delete();

            return null;
        }
        $internal = $this->traefik->isInternalHost($domain->host);
        $cert = SslCertificate::firstOrNew(['domain_id' => $domain->id]);
        $cert->fill([
            'project_id' => $domain->project_id,
            'primary_domain' => $domain->host,
            'domains' => [$domain->host],
            'issuer' => $internal ? 'Internal development domain' : ($cert->issuer ?: null),
            'status' => $internal ? 'internal' : ($cert->exists && $cert->expires_at ? $cert->status : 'pending'),
            'last_checked_at' => now(),
        ]);
        if ($internal) {
            $cert->renewal_status = 'idle';
            $cert->error_message = null;
        }
        $cert->save();

        return $cert;
    }

    /**
     * Query public DNS and return propagation information for the UI and verify().
     *
     * @return array{txt_name: string, txt_value: string, txt_verified: bool, txt_found: list<string>, expected: string|null, observed: list<string>, routing_ok: bool, wildcard: bool, checked_at: string}
     */
    public function checkPropagation(Domain $domain): array
    {
        $txtName = $this->verificationHost($domain);
        $txtValue = $this->verificationValue($domain);
        $txtFound = [];
        foreach (@dns_get_record($txtName, DNS_TXT) ?: [] as $record) {
            $txt = (string) ($record['txt'] ?? '');
            if ($txt !== '') {
                $txtFound[] = $txt;
            }
        }
        $txtVerified = in_array($txtValue, $txtFound, true);

        $expected = $this->dnsTargetFor($domain);
        $bare = strtolower($domain->host);
        $isWildcard = str_starts_with($bare, '*.');
        $observed = [];
        $routingOk = true;
        if ($isWildcard) {
            // Wildcard hosts cannot be queried directly; verification relies on the TXT challenge.
            $routingOk = false;
        } else {
            $wanted = $expected ? strtolower(rtrim($expected, '.')) : null;
            foreach (@dns_get_record($bare, DNS_A | DNS_AAAA | DNS_CNAME) ?: [] as $record) {
                if (! empty($record['ip'])) {
                    $observed[] = $record['ip'];
                }
                if (! empty($record['ipv6'])) {
                    $observed[] = $record['ipv6'];
                }
                if (! empty($record['target'])) {
                    $observed[] = rtrim(strtolower($record['target']), '.');
                }
            }
            $observed = array_values(array_unique($observed));
            if ($wanted !== null) {
                $routingOk = in_array($wanted, $observed, true);
            } elseif ($expected === null) {
                // No routing target configured; TXT alone verifies ownership.
                $routingOk = true;
            }
        }

        return [
            'txt_name' => $txtName,
            'txt_value' => $txtValue,
            'txt_verified' => $txtVerified,
            'txt_found' => $txtFound,
            'expected' => $expected,
            'observed' => $observed,
            'routing_ok' => $routingOk,
            'routing_matches_target' => ! $isWildcard && $wanted !== null && in_array($wanted, $observed, true),
            'wildcard' => $isWildcard,
            'checked_at' => now()->toIso8601String(),
        ];
    }

    public function removeCloudflareRecords(Domain $domain): void
    {
        foreach ($domain->dnsRecords()->whereNotNull('cloudflare_record_id')->get() as $record) {
            try {
                $this->cloudflare->deleteRemoteRecord($record);
            } catch (\Throwable $e) {
                Log::warning('Unable to delete Cloudflare record', ['record' => $record->id, 'error' => $e->getMessage()]);
            }
        }
        $domain->dnsRecords()->delete();
    }

    /**
     * Read issued certificates from Traefik ACME storage on every online node and
     * reconcile SSL certificate rows. Never marks a certificate active before it exists.
     *
     * @return array{checked: int, active: int, pending: int, errors: list<string>}
     */
    public function syncCertificates(): array
    {
        $summary = ['checked' => 0, 'active' => 0, 'pending' => 0, 'errors' => []];
        $warningDays = (int) $this->settings->get('ssl_expiry_warning_days', 14);

        $certificates = [];
        foreach (Node::where('status', 'online')->get() as $node) {
            try {
                $result = AgentClient::for($node)->traefikCertificates();
                if (! empty($result['warning'])) {
                    $summary['errors'][] = "{$node->name}: {$result['warning']}";
                }
                foreach (($result['certificates'] ?? []) as $cert) {
                    $certificates[] = $cert;
                }
            } catch (AgentException $e) {
                $summary['errors'][] = "{$node->name}: ".$e->getMessage();
            }
        }

        foreach (Domain::with(['project.node', 'certificate'])->whereNotNull('verified_at')->whereNotIn('status', ['disabled', 'error'])->get() as $domain) {
            $summary['checked']++;
            if ($this->traefik->isInternalHost($domain->host)) {
                if ($domain->ssl_enabled) {
                    $this->ensureCertificateRecord($domain);
                }
                continue;
            }
            if (! $domain->ssl_enabled) {
                continue;
            }
            $cert = $this->ensureCertificateRecord($domain);
            if (! $cert) {
                continue;
            }

            $match = null;
            foreach ($certificates as $candidate) {
                if (! empty($candidate['error']) || empty($candidate['valid_to'])) {
                    continue;
                }
                foreach (($candidate['domains'] ?? []) as $covered) {
                    if ($this->hostMatchesCertificate($domain->host, (string) $covered)) {
                        $match = $candidate;
                        break 2;
                    }
                }
            }

            if ($match) {
                $expires = Carbon::parse($match['valid_to']);
                $days = (int) now()->diffInDays($expires, false);
                $status = $expires->isPast() ? 'expired' : ($days <= $warningDays ? 'expiring' : 'active');
                $cert->update([
                    'domains' => array_values(array_unique(array_merge([$domain->host], $match['domains'] ?? []))),
                    'issuer' => $this->friendlyIssuer((string) ($match['issuer'] ?? '')),
                    'status' => $status,
                    'issued_at' => Carbon::parse($match['valid_from']),
                    'expires_at' => $expires,
                    'renewal_status' => $expires->isPast() ? 'failed' : ($days <= 30 ? 'scheduled' : 'idle'),
                    'last_checked_at' => now(),
                    'error_message' => null,
                ]);
                $summary['active']++;
                if ($status === 'expired') {
                    $this->alerts->raise('ssl_expired', 'critical', "SSL certificate expired: {$domain->host}", "The certificate for {$domain->host} expired on {$expires->toDateTimeString()}.", $domain, ['expires_at' => $expires->toIso8601String()]);
                } elseif ($status === 'expiring') {
                    $this->alerts->raise('ssl_expiring', 'warning', "SSL certificate expiring: {$domain->host}", "The certificate for {$domain->host} expires in {$days} days ({$expires->toDateString()}). Traefik will attempt automatic renewal.", $domain, ['expires_at' => $expires->toIso8601String(), 'days_remaining' => $days]);
                } else {
                    $this->alerts->resolve('ssl_expiring', $domain);
                    $this->alerts->resolve('ssl_expired', $domain);
                }
                $this->alerts->resolve('ssl_pending', $domain);
            } else {
                $summary['pending']++;
                $cert->update(['status' => 'pending', 'renewal_status' => 'idle', 'last_checked_at' => now()]);
                if ($cert->created_at && $cert->created_at->lt(now()->subMinutes(15))) {
                    $this->alerts->raise('ssl_pending', 'warning', "SSL certificate pending: {$domain->host}", 'Traefik has not issued a certificate yet. Check that DNS points to this server, ports 80/443 are reachable, and the acme.json / Cloudflare DNS challenge is configured correctly.', $domain);
                }
            }
        }

        return $summary;
    }

    public function hostMatchesCertificate(string $host, string $certDomain): bool
    {
        $host = strtolower(rtrim($host, '.'));
        $certDomain = strtolower(rtrim($certDomain, '.'));
        if ($host === $certDomain) {
            return true;
        }
        if (str_starts_with($certDomain, '*.')) {
            $suffix = substr($certDomain, 1); // ".example.com"
            if (str_ends_with($host, $suffix)) {
                $label = substr($host, 0, -strlen($suffix));

                return $label !== '' && ! str_contains($label, '.');
            }
        }

        return false;
    }

    protected function friendlyIssuer(string $issuer): string
    {
        foreach (["Let's Encrypt", 'Google Trust Services', 'ZeroSSL', 'Buypass', 'Sectigo', 'DigiCert'] as $name) {
            if (stripos($issuer, $name) !== false) {
                return $name;
            }
        }
        if (preg_match('/CN=([^,\/]+)/', $issuer, $m)) {
            return trim($m[1]);
        }

        return $issuer !== '' ? Str::limit($issuer, 120) : 'Unknown issuer';
    }
}
