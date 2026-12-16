<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\CloudflareAccount;
use App\Models\Domain;
use App\Models\Project;
use App\Services\ActivityLogger;
use App\Services\CloudflareService;
use App\Services\DeploymentService;
use App\Services\DomainService;
use App\Services\TraefikService;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Str;
use Illuminate\Validation\Rule;
use Illuminate\Validation\ValidationException;

class DomainController extends Controller
{
    public function __construct(
        private readonly DomainService $domains,
        private readonly TraefikService $traefik,
        private readonly CloudflareService $cloudflare,
        private readonly DeploymentService $deployments,
    ) {}

    public function index(Request $request): JsonResponse
    {
        $query = Domain::with(['project:id,name,slug,status,node_id,port,health_path', 'certificate', 'cloudflareAccount:id,name,status', 'dnsRecords'])->withCount('dnsRecords');
        if ($request->query('project_id')) {
            $query->where('project_id', $request->query('project_id'));
        }
        if ($request->query('status')) {
            $query->where('status', $request->query('status'));
        }
        if ($search = trim((string) $request->query('search', ''))) {
            $query->where('host', 'like', "%{$search}%");
        }
        $domains = $query->orderByDesc('created_at')->get()->map(function (Domain $domain) {
            $domain->setAttribute('dns_target_resolved', $this->domains->dnsTargetFor($domain));
            $domain->setAttribute('is_internal', $this->traefik->isInternalHost($domain->host));

            return $domain;
        });

        return response()->json(['data' => $domains]);
    }

    public function store(Request $request): JsonResponse
    {
        $data = $this->validateDomain($request, true);
        $project = Project::with('node')->findOrFail($data['project_id']);
        $host = strtolower(rtrim(trim($data['host']), '.'));
        if (Domain::where('host', $host)->exists()) {
            throw ValidationException::withMessages(['host' => ['This domain is already configured on the panel.']]);
        }
        $isInternal = $this->traefik->isInternalHost($host);
        $dnsMode = $isInternal ? 'manual' : ($data['dns_mode'] ?? 'manual');

        $account = null;
        $zoneName = null;
        if ($dnsMode === 'cloudflare') {
            $account = CloudflareAccount::find($data['cloudflare_account_id'] ?? null);
            if (! $account || $account->status !== 'active') {
                throw ValidationException::withMessages(['cloudflare_account_id' => ['Select a connected and verified Cloudflare account.']]);
            }
            if ($isInternal = $this->traefik->isInternalHost($host)) {
                throw ValidationException::withMessages(['host' => ['Internal development domains use manual DNS and never request public certificates.']]);
            }
            $zone = $this->cloudflare->findZone($account, (string) $data['cloudflare_zone_id']);
            $zoneName = $zone['name'];
            if (! str_ends_with($host, '.'.$zoneName) && $host !== $zoneName) {
                throw ValidationException::withMessages(['host' => ["{$host} is not inside the selected Cloudflare zone {$zoneName}."]]);
            }
        }

        $target = $data['dns_target'] ?? null;
        if (! $target) {
            $nodePublic = $project->node?->labels['public_ip'] ?? null;
            $target = $nodePublic ?: app(\App\Services\SettingsService::class)->get('default_dns_target');
        }
        if ($target) {
            $this->assertDnsTarget($target);
        }
        if ($dnsMode === 'cloudflare' && ! $target) {
            throw ValidationException::withMessages(['dns_target' => ['A DNS target (origin IP or hostname) is required for Cloudflare DNS records.']]);
        }

        $sslEnabled = $isInternal ? false : (bool) ($data['ssl_enabled'] ?? true);
        $redirectHttps = $sslEnabled ? (bool) ($data['redirect_https'] ?? true) : false;

        $domain = Domain::create([
            'project_id' => $project->id,
            'host' => $host,
            'aliases' => $data['aliases'] ?? [],
            'type' => $data['type'] ?? (str_starts_with($host, '*.') ? 'wildcard' : 'custom'),
            'target_port' => $data['target_port'] ?? $project->port,
            'protocol' => $data['protocol'] ?? 'http',
            'redirect_to' => $data['redirect_to'] ?? null,
            'redirect_https' => $redirectHttps,
            'ssl_enabled' => $sslEnabled,
            'path_prefix' => $data['path_prefix'] ?? null,
            'proxy_routes' => $data['proxy_routes'] ?? [],
            'custom_headers' => $data['custom_headers'] ?? [],
            'websocket' => $data['websocket'] ?? true,
            'health_path' => array_key_exists('health_path', $data) ? ($data['health_path'] ?: null) : $project->health_path,
            'verification_token' => Str::random(40),
            'status' => 'pending',
            'dns_mode' => $dnsMode,
            'cloudflare_account_id' => $account?->id,
            'cloudflare_zone_id' => $account ? $data['cloudflare_zone_id'] : null,
            'cloudflare_zone_name' => $zoneName,
            'proxied' => (bool) ($data['proxied'] ?? false),
            'dns_target' => $target,
        ]);

        $message = 'Domain added. Point its DNS record at this server to activate routing and HTTPS.';
        $domain->refresh();
        if ($isInternal) {
            $domain = $this->domains->verify($domain);
            $message = 'Internal development domain is active over HTTP. No public certificate is requested for internal hosts.';
        } elseif ($dnsMode === 'cloudflare') {
            $ok = $this->domains->syncCloudflare($domain);
            $domain->refresh();
            if ($ok) {
                try {
                    $domain = $this->domains->verify($domain->fresh());
                    $message = $domain->ssl_enabled
                        ? 'Domain added, Cloudflare DNS records created and routing activated. Your HTTPS certificate is being issued automatically.'
                        : 'Domain added, Cloudflare DNS records created and routing activated over HTTP.';
                } catch (ValidationException $e) {
                    $domain->refresh();
                    $message = 'Domain added, but verification is pending: '.$domain->error_message;
                }
            } else {
                $message = 'Domain added, but Cloudflare DNS sync failed: '.$domain->error_message;
            }
        } else {
            // If the A/AAAA/CNAME record already points here, activate immediately.
            $propagation = $this->domains->checkPropagation($domain);
            if ($this->domains->routingMatchesTarget($propagation)) {
                try {
                    $domain = $this->domains->verify($domain);
                    $message = $domain->ssl_enabled
                        ? 'Domain added and verified. Routing is active and your HTTPS certificate is being issued automatically.'
                        : 'Domain added and verified. Routing is active over HTTP.';
                } catch (ValidationException $e) {
                    $domain->refresh();
                }
            } elseif ($target) {
                $message = "Domain added. Point {$host} to {$target} (A/AAAA/CNAME record), then click Verify domain to activate routing and request HTTPS.";
            }
        }

        ActivityLogger::log('domain.created', "Domain {$domain->host} added to {$project->name}", $domain, ['project_id' => $project->id, 'dns_mode' => $dnsMode, 'internal' => $isInternal]);

        return response()->json(['data' => $this->detail($domain), 'message' => $message], 201);
    }

    public function show(Domain $domain): JsonResponse
    {
        return response()->json(['data' => $this->detail($domain)]);
    }

    public function update(Request $request, Domain $domain): JsonResponse
    {
        $data = $this->validateDomain($request, false);
        unset($data['host'], $data['project_id']);
        if (array_key_exists('aliases', $data) && is_array($data['aliases'])) {
            $primary = strtolower(rtrim(trim((string) $domain->host), '.'));
            $data['aliases'] = array_values(array_filter($data['aliases'], fn ($a) => $a !== $primary));
        }
        $previous = $domain->only(['dns_mode', 'cloudflare_account_id', 'cloudflare_zone_id', 'dns_target', 'proxied', 'ssl_enabled']);
        $sslBefore = (bool) $domain->ssl_enabled;

        if (array_key_exists('health_path', $data) && $data['health_path'] === '') {
            $data['health_path'] = null;
        }
        $usernameProvided = array_key_exists('basic_auth_username', $data);
        $passwordProvided = array_key_exists('basic_auth_password', $data);
        if ($usernameProvided || $passwordProvided) {
            $user = trim((string) ($data['basic_auth_username'] ?? ''));
            $password = (string) ($data['basic_auth_password'] ?? '');
            if ($user === '' || $password === '') {
                throw ValidationException::withMessages(['basic_auth_password' => ['Enter both a username and a password to set Basic Auth credentials.']]);
            }
            if (! preg_match('/^[A-Za-z0-9._-]{1,64}$/', $user)) {
                throw ValidationException::withMessages(['basic_auth_username' => ['Enter a valid Basic Auth username (letters, digits, dots, hyphens, underscores).']]);
            }
            $hash = password_hash($password, PASSWORD_BCRYPT);
            $data['basic_auth_users'] = "{$user}:{$hash}";
        }
        unset($data['basic_auth_username'], $data['basic_auth_password']);
        $willEnableBasicAuth = array_key_exists('basic_auth_enabled', $data)
            ? (bool) $data['basic_auth_enabled']
            : (bool) $domain->basic_auth_enabled;
        $willHaveBasicAuthUsers = ! empty($data['basic_auth_users'] ?? $domain->basic_auth_users);
        if ($willEnableBasicAuth && ! $willHaveBasicAuthUsers) {
            throw ValidationException::withMessages(['basic_auth_password' => ['Set a Basic Auth username and password before enabling Basic Auth.']]);
        }
        if (array_key_exists('ssl_enabled', $data) && ! $data['ssl_enabled']) {
            $data['redirect_https'] = false;
        }
        $domain->update($data);
        if ((bool) $domain->ssl_enabled !== $sslBefore) {
            if (! $domain->ssl_enabled) {
                $domain->certificate()->delete();
            } elseif ($domain->verified_at) {
                $this->domains->refreshCertificate($domain);
            }
        }

        $dnsChanged = false;
        foreach (['dns_mode', 'cloudflare_account_id', 'cloudflare_zone_id', 'dns_target', 'proxied'] as $key) {
            if ((string) ($previous[$key] ?? '') !== (string) ($domain->{$key} ?? '')) {
                $dnsChanged = true;
            }
        }
        $message = 'Domain updated.';
        if ($dnsChanged && ! $this->traefik->isInternalHost($domain->host)) {
            $domain->update(['verified_at' => null, 'status' => 'pending', 'verification_token' => Str::random(40)]);
            $domain->certificate()->delete();
            $this->domains->removeCloudflareRecords($domain);
            if ($domain->dns_mode === 'cloudflare') {
                $domain->load('cloudflareAccount');
                if (! $domain->cloudflareAccount || $domain->cloudflareAccount->status !== 'active') {
                    throw ValidationException::withMessages(['cloudflare_account_id' => ['Select a connected and verified Cloudflare account.']]);
                }
                $zone = $this->cloudflare->findZone($domain->cloudflareAccount, (string) $domain->cloudflare_zone_id);
                $domain->update(['cloudflare_zone_name' => $zone['name']]);
                $ok = $this->domains->syncCloudflare($domain->fresh());
                $message = $ok ? 'Domain updated and Cloudflare DNS records recreated. Verify the domain again.' : 'Domain updated, but Cloudflare sync failed: '.$domain->fresh()->error_message;
            } else {
                $message = 'Domain updated. Verify the domain again with the new TXT record.';
            }
        } elseif ($domain->status === 'active') {
            $syncResult = $this->domains->syncDynamicConfig($domain->fresh(['project.node']));
            $this->deployments->queueRoutingSync($domain->project);
            $message = 'Domain updated. VHost routing changes are being applied without downtime.';
            if ((bool) $domain->ssl_enabled !== $sslBefore) {
                $message = $domain->ssl_enabled
                    ? 'HTTPS enabled. Routing is being updated and a certificate is being requested.'
                    : 'HTTPS disabled. Routing is being updated to serve this domain over HTTP.';
            }
            if (! empty($syncResult['warning']) && ($domain->has_custom_ssl || ! empty($domain->proxy_routes))) {
                $message .= ' Note: '.$syncResult['warning'];
            }
        }
        ActivityLogger::log('domain.updated', "Domain {$domain->host} updated", $domain, ['dns_changed' => $dnsChanged]);
        $domain->refresh();

        return response()->json(['data' => $this->detail($domain), 'message' => $message]);
    }

    public function destroy(Domain $domain): JsonResponse
    {
        $project = $domain->project;
        $host = $domain->host;
        $this->domains->removeDynamicConfig($domain);
        $this->domains->removeCloudflareRecords($domain);
        $domain->delete();
        if ($project) {
            $this->deployments->queueRoutingSync($project);
        }
        ActivityLogger::log('domain.deleted', "Domain {$host} removed", $project, ['host' => $host]);

        return response()->json(['data' => ['deleted' => true]]);
    }

    public function verify(Domain $domain): JsonResponse
    {
        $domain = $this->domains->verify($domain);
        $message = $this->traefik->isInternalHost($domain->host)
            ? 'Internal domain verified and active over HTTP.'
            : ($domain->ssl_enabled ? 'Domain verified. Routing is being applied and a TLS certificate was requested. Certificate status will update once issued.' : 'Domain verified. Routing is being applied over HTTP.');

        return response()->json(['data' => $this->detail($domain), 'message' => $message]);
    }

    public function ssl(Domain $domain): JsonResponse
    {
        if (! $domain->ssl_enabled) {
            return response()->json(['data' => ['certificate' => null], 'message' => 'HTTPS is disabled for this domain.'], 422);
        }
        if (! $domain->verified_at) {
            throw ValidationException::withMessages(['domain' => ['Verify the domain before checking its certificate status.']]);
        }
        $summary = $this->domains->syncCertificates();
        $domain->refresh()->load('certificate');
        $cert = $domain->certificate;
        $message = match ($cert?->status) {
            'active' => 'Certificate is issued and active.',
            'expiring' => 'Certificate is issued and due for automatic renewal.',
            'expired' => 'Certificate has expired. Check Traefik logs and DNS challenge configuration.',
            'internal' => 'Internal development domains are served over HTTP without a publicly trusted certificate.',
            'pending' => 'Certificate has not been issued yet. Traefik will keep trying; this page updates when ACME succeeds.',
            default => 'Certificate status is unknown.',
        };
        if ($summary['errors'] !== [] && $cert?->status === 'pending') {
            $message .= ' '.implode(' ', array_slice($summary['errors'], 0, 2));
        }

        return response()->json(['data' => ['certificate' => $cert, 'domain' => $domain], 'message' => $message]);
    }

    public function issueSsl(Request $request, Domain $domain): JsonResponse
    {
        $useLetsEncrypt = $request->boolean('use_letsencrypt', false);
        $result = $this->domains->issueCertificate($domain, $useLetsEncrypt);
        $cert = $result['certificate'];
        $live = $result['live_ssl'];

        $message = match (true) {
            $cert?->status === 'active' || ($live['valid'] ?? false) => 'SSL certificate is issued and active.',
            $cert?->status === 'internal' => 'Internal domains are served over HTTP without a public certificate.',
            $useLetsEncrypt => 'Switched to automatic Let\'s Encrypt SSL. Traefik is completing the ACME challenge — verify again in a few moments.',
            default => 'SSL certificate issuance requested. Traefik is completing the ACME challenge — verify again in a few moments.',
        };

        ActivityLogger::log('domain.ssl_issued', "SSL certificate requested for {$domain->host}", $domain, [
            'status' => $cert?->status,
            'live_valid' => (bool) ($live['valid'] ?? false),
            'use_letsencrypt' => $useLetsEncrypt,
        ]);

        return response()->json([
            'data' => [
                'certificate' => $cert,
                'live_ssl' => $live,
                'domain' => $this->detail($domain->fresh()),
            ],
            'message' => $message,
        ]);
    }

    public function verifySsl(Domain $domain): JsonResponse
    {
        if (! $domain->ssl_enabled) {
            return response()->json(['data' => ['certificate' => null, 'live_ssl' => null], 'message' => 'HTTPS is disabled for this domain.'], 422);
        }

        $sync = $this->domains->syncCertificates();
        $live = $this->domains->verifyLiveSsl($domain->fresh(['certificate', 'project.node']));
        $domain->refresh()->load('certificate');
        $cert = $domain->certificate;

        if ($live['valid'] ?? false) {
            $message = "SSL verified! Valid certificate from ".($live['issuer'] ?: 'CA')." (".($live['days_remaining'] ?? '?')." days remaining).";
        } elseif ($cert?->status === 'active') {
            $message = 'Certificate is present in Traefik ACME storage, but live port 443 check reported: '.($live['error'] ?: 'unreachable');
        } else {
            $message = $live['error'] ?: 'SSL certificate is not active yet. Ensure DNS points here and ports 80/443 are open.';
        }

        return response()->json([
            'data' => [
                'certificate' => $cert,
                'live_ssl' => $live,
                'sync' => $sync,
                'domain' => $this->detail($domain),
            ],
            'message' => $message,
        ]);
    }

    public function toggle(Request $request, Domain $domain): JsonResponse
    {
        $data = $request->validate(['enabled' => ['required', 'boolean']]);
        $domain = $this->domains->toggleStatus($domain, (bool) $data['enabled']);
        $state = $data['enabled'] ? 'enabled' : 'paused';
        ActivityLogger::log('domain.toggled', "Domain {$domain->host} {$state}", $domain, ['status' => $domain->status]);

        return response()->json([
            'data' => $this->detail($domain),
            'message' => $data['enabled']
                ? "Domain {$domain->host} enabled. Traefik routing is being applied."
                : "Domain {$domain->host} paused. Traffic is no longer routed to this hostname.",
        ]);
    }

    public function saveCustomSsl(Request $request, Domain $domain): JsonResponse
    {
        if ($request->boolean('clear')) {
            $domain->update(['custom_ssl_cert' => null, 'custom_ssl_key' => null]);
            $fresh = $domain->fresh(['project.node']);
            $this->domains->syncDynamicConfig($fresh);
            $this->domains->refreshCertificate($fresh);
            if ($fresh->project && $fresh->status === 'active') {
                $this->deployments->queueRoutingSync($fresh->project);
            }
            ActivityLogger::log('domain.custom_ssl_cleared', "Custom SSL certificate removed for {$domain->host}", $domain);

            return response()->json([
                'data' => $this->detail($domain->fresh()),
                'message' => 'Custom certificate removed. Domain reverted to automatic Let\'s Encrypt SSL.',
            ]);
        }

        $data = $request->validate([
            'certificate' => ['required', 'string', 'max:65536'],
            'private_key' => ['required', 'string', 'max:65536'],
            'ca_bundle' => ['sometimes', 'nullable', 'string', 'max:65536'],
        ]);

        $certPem = trim($data['certificate']);
        $keyPem = trim($data['private_key']);
        $caBundle = trim((string) ($data['ca_bundle'] ?? ''));

        $parsed = @openssl_x509_parse($certPem);
        if (! is_array($parsed)) {
            throw ValidationException::withMessages(['certificate' => ['Invalid PEM X.509 certificate. Paste or upload the full -----BEGIN CERTIFICATE----- block.']]);
        }
        if (! @openssl_x509_check_private_key($certPem, $keyPem)) {
            throw ValidationException::withMessages(['private_key' => ['The private key does not match the provided certificate or is invalid PEM.']]);
        }
        if ($caBundle !== '') {
            if (@openssl_x509_parse($caBundle) === false) {
                throw ValidationException::withMessages(['ca_bundle' => ['Invalid CA bundle PEM. Paste or upload valid -----BEGIN CERTIFICATE----- block(s).']]);
            }
            $certPem = $certPem."\n".$caBundle;
        }

        $validFrom = isset($parsed['validFrom_time_t']) ? \Illuminate\Support\Carbon::createFromTimestamp((int) $parsed['validFrom_time_t']) : now();
        $validTo = isset($parsed['validTo_time_t']) ? \Illuminate\Support\Carbon::createFromTimestamp((int) $parsed['validTo_time_t']) : null;
        $issuerCn = (string) ($parsed['issuer']['O'] ?? $parsed['issuer']['CN'] ?? 'Custom Certificate');

        $certDomains = [];
        $sanRaw = (string) ($parsed['extensions']['subjectAltName'] ?? '');
        foreach (explode(',', $sanRaw) as $part) {
            $part = trim($part);
            if (stripos($part, 'DNS:') === 0) {
                $certDomains[] = strtolower(trim(substr($part, 4)));
            }
        }
        $subjectCn = strtolower(trim((string) ($parsed['subject']['CN'] ?? '')));
        if ($subjectCn !== '' && str_contains($subjectCn, '.')) {
            $certDomains[] = $subjectCn;
        }
        $certDomains = array_values(array_unique(array_filter($certDomains)));
        $coversDomain = false;
        foreach ($certDomains as $certDomain) {
            if ($this->domains->hostMatchesCertificate($domain->host, $certDomain)) {
                $coversDomain = true;
                break;
            }
        }
        if (! $coversDomain) {
            throw ValidationException::withMessages([
                'certificate' => ['The certificate does not cover '.$domain->host.'. Its SANs are: '.($certDomains !== [] ? implode(', ', $certDomains) : 'none').'.'],
            ]);
        }
        $sans = $certDomains;

        $domain->update([
            'custom_ssl_cert' => $certPem,
            'custom_ssl_key' => $keyPem,
            'ssl_enabled' => true,
        ]);

        $status = $validTo && $validTo->isPast() ? 'expired' : 'active';
        \App\Models\SslCertificate::updateOrCreate(
            ['domain_id' => $domain->id],
            [
                'project_id' => $domain->project_id,
                'primary_domain' => $domain->host,
                'domains' => $sans,
                'issuer' => "{$issuerCn} (Custom)",
                'status' => $status,
                'issued_at' => $validFrom,
                'expires_at' => $validTo,
                'renewal_status' => 'idle',
                'last_checked_at' => now(),
                'error_message' => null,
            ],
        );

        $fresh = $domain->fresh(['project.node']);
        $syncResult = $this->domains->syncDynamicConfig($fresh);
        if ($fresh->project && $fresh->status === 'active') {
            $this->deployments->queueRoutingSync($fresh->project);
        }

        ActivityLogger::log('domain.custom_ssl_saved', "Custom SSL certificate installed for {$domain->host}", $domain, [
            'issuer' => $issuerCn,
            'expires_at' => $validTo?->toIso8601String(),
            'traefik_synced' => $syncResult['synced'],
        ]);

        $message = $syncResult['synced']
            ? "Custom SSL certificate installed and synced to Traefik (Issuer: {$issuerCn})."
            : "Custom SSL certificate validated and saved (Issuer: {$issuerCn}). ".($syncResult['warning'] ?? '');

        return response()->json([
            'data' => $this->detail($domain->fresh()),
            'message' => trim($message),
        ]);
    }

    public function autoProvision(Request $request, Project $project): JsonResponse
    {
        $data = $request->validate([
            'protocol' => ['sometimes', Rule::in(['https', 'http'])],
        ]);
        $protocol = (string) ($data['protocol'] ?? 'https');
        $domain = $this->domains->provisionAutoDomain($project->load('node'), $project->node, true, $protocol, true);
        if (! $domain) {
            throw ValidationException::withMessages([
                'domain' => ['Cannot generate an automatic domain yet. Set a Public default domain in Settings, or configure a public IPv4 on the node / default DNS target for sslip.io fallback.'],
            ]);
        }

        $scheme = $domain->ssl_enabled ? 'https' : 'http';
        $message = $domain->ssl_enabled
            ? "Auto HTTPS domain {$scheme}://{$domain->host} created. Routing is being applied and Let's Encrypt SSL will issue automatically."
            : "Auto HTTP domain {$scheme}://{$domain->host} created for direct HTTP / Cloudflare origin routing.";

        return response()->json([
            'data' => $this->detail($domain),
            'message' => $message,
        ], 201);
    }

    public function createWwwRedirect(Domain $domain): JsonResponse
    {
        if (str_starts_with($domain->host, '*.')) {
            throw ValidationException::withMessages(['host' => ['Cannot create a www redirect for a wildcard domain.']]);
        }

        $isWww = str_starts_with($domain->host, 'www.');
        $companionHost = $isWww ? substr($domain->host, 4) : 'www.'.$domain->host;
        if (Domain::where('host', $companionHost)->exists()) {
            throw ValidationException::withMessages(['host' => ["Domain {$companionHost} already exists on the panel."]]);
        }

        $scheme = ($domain->ssl_enabled && ! $this->traefik->isInternalHost($domain->host)) ? 'https' : 'http';
        $redirectDomain = Domain::create([
            'project_id' => $domain->project_id,
            'host' => $companionHost,
            'type' => 'alias',
            'target_port' => $domain->target_port,
            'protocol' => 'http',
            'redirect_to' => "{$scheme}://{$domain->host}",
            'redirect_https' => $domain->redirect_https,
            'ssl_enabled' => $domain->ssl_enabled,
            'websocket' => false,
            'verification_token' => Str::random(40),
            'status' => $this->traefik->isInternalHost($companionHost) ? 'active' : 'pending',
            'verified_at' => $this->traefik->isInternalHost($companionHost) ? now() : null,
            'dns_mode' => $domain->dns_mode,
            'cloudflare_account_id' => $domain->cloudflare_account_id,
            'cloudflare_zone_id' => $domain->cloudflare_zone_id,
            'cloudflare_zone_name' => $domain->cloudflare_zone_name,
            'proxied' => $domain->proxied,
            'dns_target' => $domain->dns_target,
        ]);

        if ($redirectDomain->dns_mode === 'cloudflare') {
            $this->domains->syncCloudflare($redirectDomain);
        }
        if ($redirectDomain->verified_at && $domain->project) {
            $this->deployments->queueRoutingSync($domain->project);
        }

        ActivityLogger::log('domain.www_redirect_created', "Redirect {$companionHost} → {$scheme}://{$domain->host} created", $redirectDomain);

        return response()->json([
            'data' => $this->detail($redirectDomain->fresh()),
            'message' => "Created redirect domain {$companionHost} → {$scheme}://{$domain->host}.",
        ], 201);
    }

    protected function detail(Domain $domain): array
    {
        $domain->load(['project:id,name,slug,status,node_id,port,health_path', 'project.node:id,name,labels', 'certificate', 'cloudflareAccount:id,name,status', 'dnsRecords', 'cloudflareAccount']);
        $domain->setAttribute('dns_target_resolved', $this->domains->dnsTargetFor($domain));
        $domain->setAttribute('is_internal', $this->traefik->isInternalHost($domain->host));
        $domain->setAttribute('propagation', $this->domains->checkPropagation($domain));
        $domain->setAttribute('dns_instructions', $this->instructions($domain));
        $domain->makeHidden(['cloudflareAccount']);

        return $domain->toArray();
    }

    protected function instructions(Domain $domain): array
    {
        $steps = [];
        $propagation = $this->domains->checkPropagation($domain);
        $target = $propagation['expected'];
        if ($this->traefik->isInternalHost($domain->host)) {
            $steps[] = "Internal domain: add {$domain->host} to your local DNS, hosts file, or split-horizon resolver pointing at this server.";
            $steps[] = 'Traefik serves internal domains over HTTP only; no Let\'s Encrypt certificate is requested.';

            return $steps;
        }
        if ($domain->dns_mode === 'cloudflare') {
            $steps[] = 'Cloudflare mode: routing and TXT verification records are managed through the Cloudflare API.';
            $steps[] = 'Click Verify to activate routing. Traefik requests the certificate automatically after DNS resolves.';
            if ($domain->proxied) {
                $steps[] = 'The record is proxied through Cloudflare (orange cloud). Set SSL/TLS mode to Full (strict) once the origin certificate is issued.';
            }

            return $steps;
        }
        $type = $target ? $this->domains->routingRecordType($target) : 'A';
        $steps[] = 'Create a '.$type.' record: '.$domain->host.' → '.($target ?: 'your server public IP').($domain->host && str_starts_with($domain->host, '*.') ? ' (wildcard host)'.' ' : '');
        if (str_starts_with($domain->host, '*.') || $domain->dns_mode === 'cloudflare') {
            $steps[] = 'Create a TXT record: '.$propagation['txt_name'].' → '.$propagation['txt_value'];
        } else {
            $steps[] = 'Optional TXT ownership record: '.$propagation['txt_name'].' → '.$propagation['txt_value'].' (not needed when the hostname already points at this server).';
        }
        $steps[] = 'Wait for DNS propagation, then click Verify domain. If the hostname resolves here, routing activates immediately.';
        if ($domain->ssl_enabled) {
            $steps[] = 'After verification, Traefik requests a Let\'s Encrypt certificate automatically. HTTPS becomes active once the certificate is issued.';
        }
        if (str_starts_with($domain->host, '*.') && $domain->ssl_enabled) {
            $steps[] = 'Wildcard certificates use the DNS-01 challenge. Configure CF_DNS_API_TOKEN for Traefik with a Cloudflare token that can edit DNS for this zone.';
        }

        return $steps;
    }

    protected function validateDomain(Request $request, bool $creating): array
    {
        $rules = [
            'project_id' => [$creating ? 'required' : 'sometimes', 'uuid', 'exists:projects,id'],
            'host' => [$creating ? 'required' : 'sometimes', 'string', 'max:253'],
            'aliases' => ['sometimes', 'nullable', 'array', 'max:20'],
            'aliases.*' => ['string', 'max:253'],
            'type' => ['sometimes', Rule::in(['custom', 'subdomain', 'alias', 'wildcard'])],
            'target_port' => ['sometimes', 'integer', 'min:1', 'max:65535'],
            'protocol' => ['sometimes', Rule::in(['http', 'https', 'ws', 'wss'])],
            'redirect_to' => ['sometimes', 'nullable', 'url:http,https', 'max:500'],
            'redirect_https' => ['sometimes', 'boolean'],
            'ssl_enabled' => ['sometimes', 'boolean'],
            'path_prefix' => ['sometimes', 'nullable', 'string', 'max:200', 'regex:/^\/[a-zA-Z0-9._~\/-]*$/'],
            'proxy_routes' => ['sometimes', 'nullable', 'array', 'max:50'],
            'proxy_routes.*.path' => ['required', 'string', 'max:200', 'regex:/^\/[a-zA-Z0-9._~\/-]*$/'],
            'proxy_routes.*.target' => ['required', 'string', 'max:500', 'url:http,https'],
            'proxy_routes.*.read_timeout' => ['sometimes', 'nullable', 'integer', 'min:1', 'max:3600'],
            'proxy_routes.*.strip_prefix' => ['sometimes', 'boolean'],
            'proxy_routes.*.pass_host_header' => ['sometimes', 'boolean'],
            'proxy_routes.*.websocket' => ['sometimes', 'boolean'],
            'custom_headers' => ['sometimes', 'array', 'max:30'],
            'websocket' => ['sometimes', 'boolean'],
            'basic_auth_enabled' => ['sometimes', 'boolean'],
            'basic_auth_username' => ['sometimes', 'nullable', 'string', 'max:64'],
            'basic_auth_password' => ['sometimes', 'nullable', 'string', 'max:256'],
            'rate_limit_avg' => ['sometimes', 'nullable', 'integer', 'min:1', 'max:100000'],
            'rate_limit_burst' => ['sometimes', 'nullable', 'integer', 'min:1', 'max:200000'],
            'ip_allowlist' => ['sometimes', 'nullable', 'array', 'max:50'],
            'ip_allowlist.*' => ['string', 'max:64', 'regex:/^[0-9a-fA-F:.\/]+$/'],
            'compression_enabled' => ['sometimes', 'boolean'],
            'health_path' => ['sometimes', 'nullable', 'string', 'max:255', 'regex:/^(\/[a-zA-Z0-9._~\/+?=-]*)?$/'],
            'dns_mode' => ['sometimes', Rule::in(['manual', 'cloudflare'])],
            'cloudflare_account_id' => ['sometimes', 'nullable', 'uuid', 'exists:cloudflare_accounts,id'],
            'cloudflare_zone_id' => ['sometimes', 'nullable', 'string', 'max:64'],
            'proxied' => ['sometimes', 'boolean'],
            'dns_target' => ['sometimes', 'nullable', 'string', 'max:253'],
        ];
        $data = $request->validate($rules);
        if (isset($data['host'])) {
            $host = strtolower(rtrim(trim($data['host']), '.'));
            $valid = preg_match('/^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/', $host);
            if (! $valid) {
                throw ValidationException::withMessages(['host' => ['Enter a valid hostname such as app.example.com or *.example.com (no scheme, port or path).']]);
            }
            $data['host'] = $host;
        }
        if (array_key_exists('aliases', $data)) {
            $cleanAliases = [];
            $primaryHost = $data['host'] ?? null;
            foreach (is_array($data['aliases']) ? $data['aliases'] : [] as $rawAlias) {
                $alias = strtolower(rtrim(trim((string) $rawAlias), '.'));
                if ($alias === '' || $alias === $primaryHost) {
                    continue;
                }
                if (! preg_match('/^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/', $alias)) {
                    throw ValidationException::withMessages(['aliases' => ["Invalid alias hostname \"{$alias}\". Enter hostnames like www.example.com without scheme or path."]]);
                }
                if (! in_array($alias, $cleanAliases, true)) {
                    $cleanAliases[] = $alias;
                }
            }
            $data['aliases'] = $cleanAliases;
        }
        if (array_key_exists('proxy_routes', $data)) {
            $cleanRoutes = [];
            $seenPaths = [];
            foreach (is_array($data['proxy_routes']) ? $data['proxy_routes'] : [] as $index => $route) {
                if (! is_array($route)) {
                    continue;
                }
                $path = trim((string) ($route['path'] ?? ''));
                $target = trim((string) ($route['target'] ?? ''));
                if ($path === '' || $target === '') {
                    continue;
                }
                if (preg_match('/[\r\n\x00]/', $path) || preg_match('/[\r\n\x00]/', $target)) {
                    throw ValidationException::withMessages(["proxy_routes.{$index}.target" => ['Proxy routes must not contain newlines or control characters.']]);
                }
                if (in_array($path, $seenPaths, true)) {
                    throw ValidationException::withMessages(["proxy_routes.{$index}.path" => ["Duplicate proxy path \"{$path}\"."]]);
                }
                $seenPaths[] = $path;
                $cleanRoutes[] = [
                    'path' => $path,
                    'target' => rtrim($target, '/'),
                    'read_timeout' => max(1, min(3600, (int) ($route['read_timeout'] ?? 120))),
                    'strip_prefix' => (bool) ($route['strip_prefix'] ?? false),
                    'pass_host_header' => array_key_exists('pass_host_header', $route) ? (bool) $route['pass_host_header'] : true,
                    'websocket' => array_key_exists('websocket', $route) ? (bool) $route['websocket'] : true,
                ];
            }
            $data['proxy_routes'] = $cleanRoutes;
        }
        if (! empty($data['custom_headers'])) {
            $headers = [];
            foreach ($data['custom_headers'] as $name => $value) {
                if (! is_string($name) || ! preg_match('/^[A-Za-z0-9-]{1,64}$/', $name) || ! is_scalar($value)) {
                    throw ValidationException::withMessages(['custom_headers' => ['Header names may contain letters, digits and hyphens only, with scalar values.']]);
                }
                $headers[$name] = str_replace(["\r", "\n"], '', (string) $value);
            }
            $data['custom_headers'] = $headers;
        }
        if (($data['dns_mode'] ?? null) === 'cloudflare' && $creating && (empty($data['cloudflare_account_id']) || empty($data['cloudflare_zone_id']))) {
            throw ValidationException::withMessages(['cloudflare_zone_id' => ['Select a Cloudflare account and zone, or use manual DNS mode.']]);
        }

        return $data;
    }

    protected function assertDnsTarget(string $target): void
    {
        $target = trim($target);
        if (filter_var($target, FILTER_VALIDATE_IP)) {
            return;
        }
        if (! preg_match('/^([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$/', rtrim($target, '.'))) {
            throw ValidationException::withMessages(['dns_target' => ['DNS target must be an IPv4/IPv6 address or a hostname.']]);
        }
    }
}
