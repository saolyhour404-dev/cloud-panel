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
            $this->syncDynamicConfig($domain->fresh(['project.node']));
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
            $this->syncDynamicConfig($domain->fresh(['project.node']));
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
        $this->syncDynamicConfig($domain->fresh(['project.node']));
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
            'status' => $internal
                ? 'internal'
                : ($cert->exists && ($cert->expires_at || $cert->status === 'issuing') ? $cert->status : 'pending'),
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
     * Automatically verify pending manual-DNS domains as soon as their A/AAAA/CNAME
     * record resolves to this server, activating Traefik routing and auto-SSL.
     */
    public function autoVerifyPendingDomains(int $limit = 10): int
    {
        $verified = 0;
        $pending = Domain::with(['project.node'])
            ->whereNull('verified_at')
            ->where('status', 'pending')
            ->where('dns_mode', 'manual')
            ->where(function ($q) {
                $q->whereNull('last_checked_at')
                    ->orWhere('last_checked_at', '<', now()->subSeconds(55));
            })
            ->limit($limit)
            ->get();

        foreach ($pending as $domain) {
            if ($this->traefik->isInternalHost($domain->host)) {
                continue;
            }
            $propagation = $this->checkPropagation($domain);
            if ($this->routingMatchesTarget($propagation)) {
                $domain->update([
                    'verified_at' => now(),
                    'status' => 'active',
                    'error_message' => null,
                    'last_checked_at' => now(),
                ]);
                $this->ensureCertificateRecord($domain);
                $this->syncDynamicConfig($domain->fresh(['project.node']));
                $this->alerts->resolve('domain_verification_failed', $domain);
                if ($domain->project) {
                    app(DeploymentService::class)->queueRoutingSync($domain->project);
                }
                $verified++;
            } else {
                $domain->update(['last_checked_at' => now()]);
            }
        }

        return $verified;
    }

    /**
     * Read issued certificates from Traefik ACME storage on every online node and
     * reconcile SSL certificate rows. Never marks a certificate active before it exists.
     *
     * @return array{checked: int, active: int, pending: int, errors: list<string>}
     */
    public function syncCertificates(): array
    {
        if (! app()->runningUnitTests()) {
            $this->autoVerifyPendingDomains();
        }

        $summary = ['checked' => 0, 'active' => 0, 'pending' => 0, 'errors' => []];
        $warningDays = (int) $this->settings->get('ssl_expiry_warning_days', 14);

        $certificates = [];
        $cleanNodeIds = [];
        foreach (Node::where('status', 'online')->get() as $node) {
            try {
                $result = AgentClient::for($node)->traefikCertificates();
                $nodeHasErrors = ! empty($result['warning']);
                if (! empty($result['warning'])) {
                    $summary['errors'][] = "{$node->name}: {$result['warning']}";
                }
                foreach (($result['certificates'] ?? []) as $cert) {
                    if (is_array($cert)) {
                        if (! empty($cert['error'])) {
                            $nodeHasErrors = true;
                            $summary['errors'][] = "{$node->name}: ".(string) $cert['error'];
                        }
                        $cert['_node_id'] = $node->id;
                        $certificates[] = $cert;
                    }
                }
                if (! $nodeHasErrors) {
                    $cleanNodeIds[] = $node->id;
                }
            } catch (AgentException $e) {
                $summary['errors'][] = "{$node->name}: ".$e->getMessage();
            }
        }

        $liveProbesRemaining = 5;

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
                // Only treat "no certificate" as authoritative when the node that runs
                // the project answered cleanly. A missing/stopped Traefik container,
                // an unreachable agent or an offline node must not downgrade an
                // already issued certificate back to pending.
                $nodeId = $domain->project?->node_id;
                $lookupAuthoritative = $nodeId
                    ? in_array($nodeId, $cleanNodeIds, true)
                    : $cleanNodeIds !== [];
                $hasUsableCertificate = in_array($cert->status, ['active', 'expiring'], true)
                    && $cert->expires_at
                    && $cert->expires_at->isFuture();
                $error = $summary['errors'] !== [] ? Str::limit(implode(' ', array_unique($summary['errors'])), 500) : null;

                if (! empty($domain->custom_ssl_cert) && ! empty($domain->custom_ssl_key)) {
                    // Custom uploaded SSL certificates are not tracked in Traefik's ACME store;
                    // preserve their active/expiring status instead of downgrading to pending.
                    $summary['active']++;
                    $cert->update(['last_checked_at' => now()]);
                    continue;
                }

                if (! $lookupAuthoritative && $hasUsableCertificate) {
                    $summary['active']++;
                    $cert->update(['last_checked_at' => now(), 'error_message' => $error]);
                    continue;
                }

                // Nudge Traefik's on-demand ACME issuance via a live SNI handshake and
                // reconcile immediately if a valid public certificate is already served
                // (e.g., freshly issued by Traefik or terminated at Cloudflare).
                if (
                    ! app()->runningUnitTests()
                    && $liveProbesRemaining > 0
                    && ! str_starts_with(strtolower($domain->host), '*.')
                ) {
                    $liveProbesRemaining--;
                    $live = $this->verifyLiveSsl($domain);
                    if (! empty($live['valid'])) {
                        $summary['active']++;
                        continue;
                    }
                }

                $stillIssuing = $cert->status === 'issuing'
                    && $cert->updated_at
                    && $cert->updated_at->gt(now()->subMinutes(5));

                $summary['pending']++;
                $cert->update([
                    'status' => $stillIssuing ? 'issuing' : 'pending',
                    'renewal_status' => $stillIssuing ? 'renewing' : 'idle',
                    'last_checked_at' => now(),
                    'error_message' => $error,
                ]);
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
        foreach (["Let's Encrypt", 'Google Trust Services', 'ZeroSSL', 'Buypass', 'Sectigo', 'DigiCert', 'Cloudflare'] as $name) {
            if (stripos($issuer, $name) !== false) {
                return $name;
            }
        }
        if (preg_match('/CN=([^,\/]+)/', $issuer, $m)) {
            return trim($m[1]);
        }

        return $issuer !== '' ? Str::limit($issuer, 120) : 'Unknown issuer';
    }

    /**
     * Request or re-issue an SSL certificate for a domain via Traefik ACME.
     * Ensures HTTPS is enabled, syncs Traefik routing labels, nudges ACME
     * issuance, and checks both Traefik storage and live TLS.
     *
     * @return array{certificate: SslCertificate|null, live_ssl: array<string, mixed>, sync: array<string, mixed>}
     */
    public function issueCertificate(Domain $domain, bool $useLetsEncrypt = false): array
    {
        $domain->loadMissing(['project.node', 'certificate']);

        if ($this->traefik->isInternalHost($domain->host)) {
            $cert = $this->ensureCertificateRecord($domain);

            return [
                'certificate' => $cert,
                'live_ssl' => [
                    'reachable' => false,
                    'valid' => false,
                    'self_signed' => false,
                    'issuer' => 'Internal development domain',
                    'subject' => $domain->host,
                    'sans' => [$domain->host],
                    'valid_from' => null,
                    'valid_to' => null,
                    'days_remaining' => null,
                    'hostname_matches' => false,
                    'http_redirects_to_https' => null,
                    'error' => 'Internal domains are served over HTTP without a public Let\'s Encrypt certificate.',
                    'checked_at' => now()->toIso8601String(),
                ],
                'sync' => ['checked' => 0, 'active' => 0, 'pending' => 0, 'errors' => []],
            ];
        }

        if (! $domain->verified_at) {
            // Attempt automatic verification if DNS already points here.
            $domain = $this->verify($domain);
        }

        $routingChanged = false;
        if ($useLetsEncrypt && $domain->has_custom_ssl) {
            $domain->update(['custom_ssl_cert' => null, 'custom_ssl_key' => null]);
            $domain->certificate()->delete();
            $routingChanged = true;
        }
        if (! $domain->ssl_enabled) {
            $domain->update(['ssl_enabled' => true]);
            $routingChanged = true;
        }
        if ($domain->status === 'disabled') {
            $domain->update(['status' => 'active']);
            $routingChanged = true;
        }

        $this->syncDynamicConfig($domain->fresh(['project.node']));

        $cert = $this->ensureCertificateRecord($domain->fresh());
        if ($cert && ! in_array($cert->status, ['active', 'expiring'], true)) {
            $cert->update([
                'status' => 'issuing',
                'renewal_status' => 'renewing',
                'error_message' => null,
                'last_checked_at' => now(),
            ]);
        }

        if ($domain->project) {
            app(DeploymentService::class)->queueRoutingSync($domain->project);
        }

        $sync = $this->syncCertificates();
        $live = $this->verifyLiveSsl($domain->fresh(['certificate', 'project.node']));

        return [
            'certificate' => $domain->fresh()->certificate,
            'live_ssl' => $live,
            'sync' => $sync,
            'routing_updated' => $routingChanged,
        ];
    }

    /**
     * Perform a live TLS handshake against port 443 for the domain to verify the
     * actually served certificate, SAN coverage, validity window, and HTTP→HTTPS redirect.
     *
     * @return array<string, mixed>
     */
    public function verifyLiveSsl(Domain $domain): array
    {
        $checkedAt = now()->toIso8601String();
        $host = strtolower(rtrim(trim($domain->host), '.'));
        $probeHost = str_starts_with($host, '*.') ? 'www.'.substr($host, 2) : $host;

        $result = [
            'host' => $probeHost,
            'reachable' => false,
            'valid' => false,
            'trusted' => false,
            'self_signed' => false,
            'issuer' => null,
            'subject' => null,
            'sans' => [],
            'valid_from' => null,
            'valid_to' => null,
            'days_remaining' => null,
            'hostname_matches' => false,
            'http_redirects_to_https' => null,
            'protocol' => null,
            'error' => null,
            'checked_at' => $checkedAt,
        ];

        if ($this->traefik->isInternalHost($host)) {
            $result['error'] = 'Internal domains do not use public TLS certificates.';

            return $result;
        }

        // Prevent the live probe from being abused as an SSRF primitive against
        // loopback, private, reserved or unresolvable hosts.
        if (\App\Services\Security\SsrfGuard::isPrivateHost($probeHost)) {
            $result['error'] = "Refusing to probe {$probeHost}: it resolves to a private, loopback, reserved or unresolvable address.";

            return $result;
        }

        $context = stream_context_create([
            'ssl' => [
                'capture_peer_cert' => true,
                'verify_peer' => false,
                'verify_peer_name' => false,
                'allow_self_signed' => true,
                'SNI_enabled' => true,
                'peer_name' => $probeHost,
            ],
        ]);

        $errno = 0;
        $errstr = '';
        $socket = @stream_socket_client(
            "ssl://{$probeHost}:443",
            $errno,
            $errstr,
            5,
            STREAM_CLIENT_CONNECT,
            $context,
        );

        if (! is_resource($socket)) {
            $result['error'] = $errstr !== ''
                ? "Unable to establish TLS connection to {$probeHost}:443 ({$errstr})."
                : "Port 443 on {$probeHost} is not reachable yet.";

            return $result;
        }

        $result['reachable'] = true;
        $meta = stream_context_get_params($socket);
        $cryptoMeta = stream_get_meta_data($socket);
        if (! empty($cryptoMeta['crypto']['protocol'])) {
            $result['protocol'] = (string) $cryptoMeta['crypto']['protocol'];
        }
        $peerCert = $meta['options']['ssl']['peer_certificate'] ?? null;
        @fclose($socket);

        if (! $peerCert) {
            $result['error'] = 'TLS connection succeeded but no certificate was presented by the server.';

            return $result;
        }

        $parsed = @openssl_x509_parse($peerCert);
        if (! is_array($parsed)) {
            $result['error'] = 'Unable to parse the presented X.509 certificate.';

            return $result;
        }

        $subjectCn = (string) ($parsed['subject']['CN'] ?? '');
        $issuerOrg = (string) ($parsed['issuer']['O'] ?? '');
        $issuerCn = (string) ($parsed['issuer']['CN'] ?? '');
        $issuerRaw = trim(($issuerCn ? "CN={$issuerCn}" : '').($issuerOrg ? ", O={$issuerOrg}" : ''), ', ');
        $friendlyIssuer = $this->friendlyIssuer($issuerRaw ?: $issuerCn);

        $sans = [];
        $sanRaw = (string) ($parsed['extensions']['subjectAltName'] ?? '');
        foreach (explode(',', $sanRaw) as $part) {
            $part = trim($part);
            if (stripos($part, 'DNS:') === 0) {
                $sans[] = strtolower(trim(substr($part, 4)));
            }
        }
        if ($subjectCn !== '' && ! in_array(strtolower($subjectCn), $sans, true) && str_contains($subjectCn, '.')) {
            $sans[] = strtolower($subjectCn);
        }
        $sans = array_values(array_unique($sans));

        $validFrom = isset($parsed['validFrom_time_t']) ? Carbon::createFromTimestamp((int) $parsed['validFrom_time_t']) : null;
        $validTo = isset($parsed['validTo_time_t']) ? Carbon::createFromTimestamp((int) $parsed['validTo_time_t']) : null;
        $daysRemaining = $validTo ? (int) now()->diffInDays($validTo, false) : null;

        $isTraefikDefault = str_contains(strtoupper($subjectCn), 'TRAEFIK DEFAULT CERT')
            || str_contains(strtoupper($issuerCn), 'TRAEFIK DEFAULT CERT');
        $selfSigned = $isTraefikDefault || ($subjectCn !== '' && $subjectCn === $issuerCn && $issuerOrg === '');

        $hostnameMatches = false;
        foreach ($sans as $san) {
            if ($this->hostMatchesCertificate($probeHost, $san)) {
                $hostnameMatches = true;
                break;
            }
        }

        $notExpired = $validTo !== null && $validTo->isFuture();
        $notBeforeOk = $validFrom === null || $validFrom->isPast();

        // Check if peer certificate is also trusted by system CA bundle.
        $trusted = false;
        if (! $selfSigned && $hostnameMatches && $notExpired && $notBeforeOk) {
            $strictContext = stream_context_create([
                'ssl' => [
                    'verify_peer' => true,
                    'verify_peer_name' => true,
                    'allow_self_signed' => false,
                    'SNI_enabled' => true,
                    'peer_name' => $probeHost,
                ],
            ]);
            $strictSocket = @stream_socket_client("ssl://{$probeHost}:443", $e2, $s2, 4, STREAM_CLIENT_CONNECT, $strictContext);
            if (is_resource($strictSocket)) {
                $trusted = true;
                @fclose($strictSocket);
            }
        }

        // Quick HTTP → HTTPS redirect probe.
        $result['http_redirects_to_https'] = $this->probeHttpToHttpsRedirect($probeHost);

        $valid = ! $selfSigned && $hostnameMatches && $notExpired && $notBeforeOk;
        $result['valid'] = $valid;
        $result['trusted'] = $trusted;
        $result['self_signed'] = $selfSigned;
        $result['issuer'] = $friendlyIssuer;
        $result['subject'] = $subjectCn ?: ($sans[0] ?? null);
        $result['sans'] = $sans;
        $result['valid_from'] = $validFrom?->toIso8601String();
        $result['valid_to'] = $validTo?->toIso8601String();
        $result['days_remaining'] = $daysRemaining;
        $result['hostname_matches'] = $hostnameMatches;

        if ($isTraefikDefault) {
            $result['error'] = 'Traefik is still serving its temporary default certificate. ACME certificate issuance is in progress or port 80/DNS challenge is not reachable yet.';
        } elseif ($selfSigned) {
            $result['error'] = 'A self-signed certificate is being served instead of a publicly trusted CA certificate.';
        } elseif (! $hostnameMatches) {
            $result['error'] = "Certificate SANs (".implode(', ', $sans).") do not match {$probeHost}.";
        } elseif (! $notExpired) {
            $result['error'] = 'The served SSL certificate has expired.';
        }

        // Reconcile the DB certificate record if live TLS proves a valid public cert is active.
        if ($domain->ssl_enabled && $valid && $validTo) {
            $warningDays = (int) $this->settings->get('ssl_expiry_warning_days', 14);
            $cert = $this->ensureCertificateRecord($domain);
            if ($cert) {
                $status = $validTo->isPast() ? 'expired' : ($daysRemaining <= $warningDays ? 'expiring' : 'active');
                $cert->update([
                    'domains' => array_values(array_unique(array_merge([$domain->host], $sans))),
                    'issuer' => $friendlyIssuer,
                    'status' => $status,
                    'issued_at' => $validFrom,
                    'expires_at' => $validTo,
                    'renewal_status' => $validTo->isPast() ? 'failed' : ($daysRemaining <= 30 ? 'scheduled' : 'idle'),
                    'last_checked_at' => now(),
                    'error_message' => null,
                ]);
                $this->alerts->resolve('ssl_pending', $domain);
                if ($status === 'active') {
                    $this->alerts->resolve('ssl_expiring', $domain);
                    $this->alerts->resolve('ssl_expired', $domain);
                }
            }
        }

        return $result;
    }

    protected function probeHttpToHttpsRedirect(string $host): ?bool
    {
        $sock = @stream_socket_client("tcp://{$host}:80", $errno, $errstr, 3);
        if (! is_resource($sock)) {
            return null;
        }
        stream_set_timeout($sock, 3);
        fwrite($sock, "HEAD / HTTP/1.1\r\nHost: {$host}\r\nUser-Agent: CloudPanel-SSLCheck/1.0\r\nConnection: close\r\n\r\n");
        $response = (string) fread($sock, 2048);
        @fclose($sock);
        if ($response === '') {
            return null;
        }
        if (preg_match('/^HTTP\/\d(?:\.\d)?\s+(30[1278])\b/i', $response) && preg_match('/^Location:\s*https:\/\//im', $response)) {
            return true;
        }

        return false;
    }

    /**
     * Compute the automatic subdomain candidate for a project using either the
     * panel's configured default_domain (e.g. <slug>.apps.example.com) or, when
     * fallback is enabled, <slug>.<ip-dashed>.sslip.io for public IPv4 nodes.
     *
     * @return array{host: string, source: 'default_domain'|'sslip', target: string|null}|null
     */
    public function previewAutoHost(Project $project, ?Node $node = null, ?bool $allowSslipFallback = null): ?array
    {
        $project->loadMissing('node');
        $node ??= $project->node;

        $rawSlug = strtolower((string) preg_replace('/[^a-z0-9-]+/', '-', (string) $project->slug));
        $slug = trim($rawSlug, '-');
        if ($slug === '') {
            $slug = 'app';
        }
        $slug = substr($slug, 0, 48);

        $nodeIp = ($node && is_array($node->labels) && ! empty($node->labels['public_ip']))
            ? trim((string) $node->labels['public_ip'])
            : null;
        $defaultTarget = $this->settings->get('default_dns_target');
        $target = $nodeIp ?: (is_string($defaultTarget) && trim($defaultTarget) !== '' ? trim($defaultTarget) : null);

        $defaultDomain = $this->settings->get('default_domain');
        if (is_string($defaultDomain)) {
            $base = strtolower(ltrim(rtrim(trim($defaultDomain), '.'), '*.'));
            if ($base !== '' && preg_match('/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/', $base)) {
                $host = $this->uniqueAutoHost($slug, $base, $project);

                return ['host' => $host, 'source' => 'default_domain', 'target' => $target];
            }
        }

        $sslipEnabled = $allowSslipFallback ?? (bool) $this->settings->get('auto_domain_sslip_fallback', true);
        if (! $sslipEnabled) {
            return null;
        }

        $ipCandidate = null;
        foreach (array_filter([$nodeIp, is_string($defaultTarget) ? trim($defaultTarget) : null]) as $candidate) {
            if (filter_var($candidate, FILTER_VALIDATE_IP, FILTER_FLAG_IPV4 | FILTER_FLAG_NO_PRIV_RANGE | FILTER_FLAG_NO_RES_RANGE)) {
                $ipCandidate = $candidate;
                break;
            }
        }
        if ($ipCandidate === null) {
            return null;
        }

        $dashedIp = str_replace('.', '-', $ipCandidate);
        $host = $this->uniqueAutoHost($slug, "{$dashedIp}.sslip.io", $project);

        return ['host' => $host, 'source' => 'sslip', 'target' => $ipCandidate];
    }

    /**
     * Automatically provision a subdomain for a project on deployment (or on demand).
     *
     * @param  'https'|'http'  $protocolMode
     */
    public function provisionAutoDomain(
        Project $project,
        ?Node $node = null,
        bool $force = false,
        string $protocolMode = 'https',
        bool $queueRoutingSync = false,
    ): ?Domain {
        if ($project->type === 'game') {
            return null;
        }
        if (! $force) {
            if ($project->auto_domain === false) {
                return null;
            }
            if (! (bool) $this->settings->get('auto_domain_enabled', true)) {
                return null;
            }
            if ($project->domains()->exists()) {
                return null;
            }
        }

        $plan = $this->previewAutoHost($project, $node);
        if ($plan === null) {
            return null;
        }

        $host = $plan['host'];
        $isInternal = $this->traefik->isInternalHost($host);
        $useHttps = $protocolMode === 'https' && ! $isInternal;

        $domain = Domain::create([
            'project_id' => $project->id,
            'host' => $host,
            'type' => 'subdomain',
            'target_port' => (int) ($project->port ?: 80),
            'protocol' => 'http',
            'redirect_to' => null,
            'redirect_https' => $useHttps,
            'ssl_enabled' => $useHttps,
            'path_prefix' => null,
            'custom_headers' => [],
            'websocket' => true,
            'health_path' => $project->health_path,
            'verification_token' => Str::random(40),
            'verified_at' => now(),
            'status' => 'active',
            'dns_mode' => 'manual',
            'proxied' => false,
            'dns_target' => $plan['target'],
            'last_checked_at' => now(),
        ]);

        if ($useHttps) {
            $this->ensureCertificateRecord($domain);
        }

        if ($queueRoutingSync && $project->status === 'running') {
            app(DeploymentService::class)->queueRoutingSync($project);
        }

        ActivityLogger::log(
            'domain.auto_provisioned',
            "Auto-provisioned ".($useHttps ? 'HTTPS' : 'HTTP')." domain {$domain->host} for {$project->name}",
            $domain,
            ['project_id' => $project->id, 'source' => $plan['source'], 'protocol' => $useHttps ? 'https' : 'http'],
        );

        return $domain->fresh(['certificate', 'dnsRecords', 'project']);
    }

    protected function uniqueAutoHost(string $slug, string $suffix, Project $project): string
    {
        $candidate = "{$slug}.{$suffix}";
        if (! Domain::where('host', $candidate)->exists()) {
            return $candidate;
        }

        $shortId = strtolower(substr(str_replace('-', '', (string) $project->id), 0, 4)) ?: '1';
        $withId = substr($slug, 0, 42)."-{$shortId}.{$suffix}";
        if (! Domain::where('host', $withId)->exists()) {
            return $withId;
        }

        for ($i = 2; $i <= 50; $i++) {
            $numbered = substr($slug, 0, 42)."-{$shortId}-{$i}.{$suffix}";
            if (! Domain::where('host', $numbered)->exists()) {
                return $numbered;
            }
        }

        return substr($slug, 0, 36).'-'.strtolower(Str::random(6)).".{$suffix}";
    }

    /**
     * Push or remove this domain's Traefik dynamic file-provider config
     * (custom imported SSL cert/key and/or path-based reverse proxy locations)
     * on the project's node agent.
     *
     * @return array{synced: bool, warning: string|null}
     */
    public function syncDynamicConfig(Domain $domain): array
    {
        $domain->loadMissing('project.node');
        $node = $domain->project?->node;
        if (! $node) {
            $node = Node::where('status', 'online')->orderByDesc('is_local')->first();
        }
        if (! $node || $node->status !== 'online') {
            return ['synced' => false, 'warning' => 'No online node agent is available yet; dynamic Traefik config will be synced when the project deploys.'];
        }

        $key = $this->traefik->dynamicConfigKey($domain);
        $yaml = $this->traefik->dynamicConfigForDomain($domain);
        $hasCustomSsl = ! empty($domain->custom_ssl_cert) && ! empty($domain->custom_ssl_key)
            && $domain->ssl_enabled
            && ! in_array($domain->status, ['disabled', 'error'], true);

        try {
            if ($yaml === null && ! $hasCustomSsl) {
                AgentClient::for($node)->removeTraefikDynamic($key);
            } else {
                AgentClient::for($node)->syncTraefikDynamic(
                    $key,
                    $yaml,
                    $hasCustomSsl ? (string) $domain->custom_ssl_cert : null,
                    $hasCustomSsl ? (string) $domain->custom_ssl_key : null,
                );
            }

            return ['synced' => true, 'warning' => null];
        } catch (AgentException $e) {
            Log::warning('Unable to sync Traefik dynamic config for domain', [
                'domain' => $domain->host,
                'node' => $node->name,
                'error' => $e->getMessage(),
            ]);

            return ['synced' => false, 'warning' => $e->getMessage()];
        }
    }

    public function removeDynamicConfig(Domain $domain): void
    {
        $domain->loadMissing('project.node');
        $node = $domain->project?->node ?: Node::where('status', 'online')->orderByDesc('is_local')->first();
        if (! $node || $node->status !== 'online') {
            return;
        }
        try {
            AgentClient::for($node)->removeTraefikDynamic($this->traefik->dynamicConfigKey($domain));
        } catch (AgentException $e) {
            Log::warning('Unable to remove Traefik dynamic config for domain', [
                'domain' => $domain->host,
                'node' => $node->name,
                'error' => $e->getMessage(),
            ]);
        }
    }

    /**
     * Pause or resume routing for a domain without deleting its configuration.
     */
    public function toggleStatus(Domain $domain, bool $enabled): Domain
    {
        $nextStatus = $enabled
            ? ($domain->verified_at ? 'active' : 'pending')
            : 'disabled';

        $domain->update(['status' => $nextStatus]);
        $this->syncDynamicConfig($domain->fresh(['project.node']));
        if ($domain->project) {
            app(DeploymentService::class)->queueRoutingSync($domain->project);
        }

        return $domain->fresh(['certificate', 'dnsRecords', 'project']);
    }
}
